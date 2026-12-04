'use client';

import { useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { useActiveConnection } from '@/hooks/use-active-connection';
import { Contact, MessageTemplate } from '@/types';
import {
  resolveVariables,
  fetchCustomValueIndex,
  type VariableMapping,
} from '@/lib/broadcast/variables';
import { tagBroadcastRecipients } from '@/lib/broadcast/tag-recipients';

export type CustomFieldOperator = 'is' | 'is_not' | 'contains';

export interface CustomFieldFilter {
  fieldId: string;
  operator: CustomFieldOperator;
  value: string;
}

export interface AudienceConfig {
  type: 'all' | 'tags' | 'custom_field' | 'csv';
  tagIds?: string[];
  customField?: CustomFieldFilter;
  csvContacts?: { phone: string; name?: string; extras?: Record<string, string> }[];
  /** Contacts carrying any of these tags are subtracted from the result. */
  excludeTagIds?: string[];
}

// VariableMapping + resolveVariables/fetchCustomValueIndex foram extraídos
// para src/lib/broadcast/variables.ts (reuso pelo engine server de
// agendamento). Re-exportado aqui para não quebrar imports existentes.
export type { VariableMapping } from '@/lib/broadcast/variables';

interface BroadcastPayload {
  name: string;
  template: MessageTemplate;
  audience: AudienceConfig;
  variables: Record<string, VariableMapping>;
  /**
   * ISO datetime para agendar o disparo. Quando presente e no futuro, a
   * broadcast é gravada como 'scheduled' (com recipients 'pending') e o
   * envio NÃO roda aqui — o cron server-side dispara na hora. Ausente/passado
   * = enviar agora (comportamento original).
   */
  scheduledAt?: string | null;
  /**
   * Perfil de IA vinculado à campanha (broadcasts.ai_profile_id). Quando o lead
   * responde ao template, o webhook atribui a conversa a esse perfil.
   */
  aiProfileId?: string | null;
  /**
   * Nome da tag aplicada a quem RECEBEU o disparo, para depois filtrar em
   * Contatos quem já foi abordado. Criada na hora se não existir (admin+).
   * Vazio = não marca nada.
   */
  tagName?: string | null;
}

/** Limite superior de agendamento — evita datas absurdas (1 ano). */
const MAX_SCHEDULE_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;

interface UseBroadcastSendingReturn {
  createAndSendBroadcast: (payload: BroadcastPayload) => Promise<string>;
  isProcessing: boolean;
  progress: number;
}

/**
 * Meta rate-limit buffer. 10 per batch + 1 s pause matches the spec
 * and keeps us comfortably under Meta's per-phone-number messaging
 * rate so a large broadcast never trips the upstream limiter.
 */
const SEND_BATCH_SIZE = 10;
const SEND_BATCH_DELAY_MS = 1000;

/** Tentativas de gravar um envio feito antes de interromper o disparo. */
const RECORD_SENT_ATTEMPTS = 3;

/** Erro de gravação de envio já feito — interrompe o loop sem marcar o lote. */
class RecordSentError extends Error {}

/** `broadcast_recipients` inserts are independent of the send rate. */
const INSERT_BATCH_SIZE = 200;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface BroadcastApiResult {
  phone: string;
  status: 'sent' | 'failed';
  whatsapp_message_id?: string;
  error?: string;
}

export function useBroadcastSending(): UseBroadcastSendingReturn {
  const { accountId, canEditSettings } = useAuth();
  // Conexão ativa (multi-número, 033): o broadcast nasce nela.
  const { activeConnectionId } = useActiveConnection();
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);

  async function resolveAudience(audience: AudienceConfig): Promise<Contact[]> {
    const supabase = createClient();

    let contacts: Contact[] = [];

    if (audience.type === 'all') {
      const { data, error } = await supabase.from('contacts').select('*');
      if (error) throw new Error(`Failed to fetch contacts: ${error.message}`);
      contacts = data ?? [];
    } else if (
      audience.type === 'tags' &&
      audience.tagIds &&
      audience.tagIds.length > 0
    ) {
      const { data: contactTags, error: tagError } = await supabase
        .from('contact_tags')
        .select('contact_id')
        .in('tag_id', audience.tagIds);

      if (tagError)
        throw new Error(`Failed to fetch contact tags: ${tagError.message}`);

      if (contactTags && contactTags.length > 0) {
        const uniqueContactIds = [
          ...new Set(contactTags.map((ct) => ct.contact_id)),
        ];
        const { data, error } = await supabase
          .from('contacts')
          .select('*')
          .in('id', uniqueContactIds);
        if (error) throw new Error(`Failed to fetch contacts: ${error.message}`);
        contacts = data ?? [];
      }
    } else if (audience.type === 'custom_field' && audience.customField) {
      contacts = await resolveCustomFieldAudience(supabase, audience.customField);
    } else if (audience.type === 'csv' && audience.csvContacts) {
      contacts = await upsertCsvContacts(supabase, audience.csvContacts);
    }

    // Apply exclude tags (works across all contact-derived audience
    // types). CSV contacts are synthetic so exclusion doesn't apply.
    if (audience.excludeTagIds && audience.excludeTagIds.length > 0) {
      const { data: excludeRows } = await supabase
        .from('contact_tags')
        .select('contact_id')
        .in('tag_id', audience.excludeTagIds);
      const excludedIds = new Set((excludeRows ?? []).map((r) => r.contact_id));
      contacts = contacts.filter((c) => !excludedIds.has(c.id));
    }

    return contacts;
  }

  /**
   * CSV uploads arrive as raw phone/name pairs, not DB rows. Before we
   * can insert broadcast_recipients (whose contact_id FKs contacts.id),
   * we need real contacts.id UUIDs. So: look up each CSV phone in the
   * caller's contacts table; insert any that don't exist; return the
   * resolved set.
   *
   * Pre-existing implementation synthesized `csv-N` strings as
   * contact_id, which failed the UUID cast on insert — every CSV
   * broadcast silently created zero recipients.
   */
  async function upsertCsvContacts(
    supabase: ReturnType<typeof createClient>,
    csvRows: { phone: string; name?: string }[],
  ): Promise<Contact[]> {
    if (csvRows.length === 0) return [];

    const {
      data: { session },
    } = await supabase.auth.getSession();
    const user = session?.user;
    if (!user) {
      throw new Error('You are not signed in.');
    }
    if (!accountId) {
      throw new Error('Your profile is not linked to an account.');
    }
    // contacts.connection_id é NOT NULL desde a 036. Sem conexão ativa o insert
    // abaixo quebraria com o erro cru do Postgres, que não diz o que fazer.
    if (!activeConnectionId) {
      throw new Error(
        'Selecione a conexão de WhatsApp ativa antes de disparar: os contatos novos do CSV nascem nela.',
      );
    }

    // De-duplicate by phone within the CSV (users can paste duplicates).
    const uniqueByPhone = new Map<string, { phone: string; name?: string }>();
    for (const row of csvRows) {
      if (row.phone) uniqueByPhone.set(row.phone, row);
    }
    const phones = [...uniqueByPhone.keys()];

    // Single round-trip lookup of existing contacts by phone. Escopo de CONTA
    // (não de usuário): o webhook inbound casa contato por account_id+phone
    // (inbound.ts) — usar user_id aqui pendurava o recipient num contato
    // diferente do que recebe a resposta, e a atribuição de agente/lead_context
    // nunca casava. Com duplicados, o mais ANTIGO vence (mesma heurística do
    // webhook), por isso a ordem + o guard de "primeiro vence" no Map.
    const { data: existing, error: lookupErr } = await supabase
      .from('contacts')
      .select('*')
      .eq('account_id', accountId)
      .in('phone', phones)
      .order('created_at', { ascending: true });
    if (lookupErr) {
      throw new Error(`Failed to look up CSV contacts: ${lookupErr.message}`);
    }

    const byPhone = new Map<string, Contact>();
    for (const c of (existing ?? []) as Contact[]) {
      if (c.phone && !byPhone.has(c.phone)) byPhone.set(c.phone, c);
    }

    // Insert only missing contacts, in one batch per 200 rows (PostgREST
    // has a default payload cap — 200 keeps individual requests small).
    const missing = phones
      .filter((p) => !byPhone.has(p))
      .map((phone) => ({
        user_id: user.id,
        account_id: accountId,
        // Contato nasce preso à conexão ativa (033) — espelha o import de
        // contatos (import-modal.tsx:284). Sem isso a coluna NOT NULL estoura.
        connection_id: activeConnectionId,
        phone,
        name: uniqueByPhone.get(phone)?.name ?? null,
      }));

    const INSERT_CHUNK = 200;
    for (let i = 0; i < missing.length; i += INSERT_CHUNK) {
      const chunk = missing.slice(i, i + INSERT_CHUNK);
      const { data: inserted, error: insertErr } = await supabase
        .from('contacts')
        .insert(chunk)
        .select();
      if (insertErr) {
        throw new Error(`Failed to create CSV contacts: ${insertErr.message}`);
      }
      for (const c of (inserted ?? []) as Contact[]) {
        if (c.phone) byPhone.set(c.phone, c);
      }
    }

    // Preserve input order so analytics roughly matches the CSV order.
    return phones
      .map((p) => byPhone.get(p))
      .filter((c): c is Contact => Boolean(c));
  }

  async function resolveCustomFieldAudience(
    supabase: ReturnType<typeof createClient>,
    filter: CustomFieldFilter,
  ): Promise<Contact[]> {
    const { fieldId, operator, value } = filter;

    // Build the WHERE clause for the operator. PostgREST supports
    // eq/neq/ilike via the query builder — use ilike with wildcards
    // for "contains" so the match is case-insensitive.
    let query = supabase
      .from('contact_custom_values')
      .select('contact_id')
      .eq('custom_field_id', fieldId);

    if (operator === 'is') query = query.eq('value', value);
    else if (operator === 'is_not') query = query.neq('value', value);
    else if (operator === 'contains') query = query.ilike('value', `%${value}%`);

    const { data: matches, error: matchErr } = await query;
    if (matchErr)
      throw new Error(`Custom-field filter failed: ${matchErr.message}`);

    const contactIds = [...new Set((matches ?? []).map((m) => m.contact_id))];
    if (contactIds.length === 0) return [];

    const { data, error } = await supabase
      .from('contacts')
      .select('*')
      .in('id', contactIds);
    if (error) throw new Error(`Failed to fetch contacts: ${error.message}`);
    return data ?? [];
  }

  async function createAndSendBroadcast(payload: BroadcastPayload): Promise<string> {
    setIsProcessing(true);
    setProgress(0);

    const supabase = createClient();

    try {
      // ── Step 0: Resolve current user ──────────────────────────────
      // broadcasts.user_id is NOT NULL + guarded by RLS
      // (auth.uid() = user_id). Without this, the INSERT below was
      // silently failing with 23502 / 42501 — the wizard would
      // no-op with no feedback.
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) {
        throw new Error('You are not signed in.');
      }
      if (!accountId) {
        throw new Error('Your profile is not linked to an account.');
      }

      // ── Step 1: Resolve audience contacts ─────────────────────────
      setProgress(5);
      const contacts = await resolveAudience(payload.audience);

      if (contacts.length === 0) {
        throw new Error('No contacts found for this audience.');
      }

      // Agendamento: válido só se scheduledAt está no futuro e dentro do teto.
      let isScheduled = false;
      if (payload.scheduledAt) {
        const when = new Date(payload.scheduledAt).getTime();
        const now = Date.now();
        if (Number.isFinite(when) && when > now) {
          if (when - now > MAX_SCHEDULE_AHEAD_MS) {
            throw new Error('Scheduled time is too far in the future (max 1 year).');
          }
          isScheduled = true;
        }
      }

      // ── Step 2: Create broadcast row ──────────────────────────────
      setProgress(10);
      const { data: broadcast, error: broadcastError } = await supabase
        .from('broadcasts')
        .insert({
          user_id: user.id,
          account_id: accountId,
          connection_id: activeConnectionId ?? null,
          name: payload.name,
          template_name: payload.template.name,
          template_language: payload.template.language ?? 'en_US',
          template_variables: payload.variables,
          audience_filter: {
            type: payload.audience.type,
            tagIds: payload.audience.tagIds,
            customField: payload.audience.customField,
            excludeTagIds: payload.audience.excludeTagIds,
          },
          status: isScheduled ? 'scheduled' : 'sending',
          scheduled_at: isScheduled ? payload.scheduledAt : null,
          ai_profile_id: payload.aiProfileId ?? null,
          tag_name: payload.tagName?.trim() || null,
          total_recipients: contacts.length,
          sent_count: 0,
          delivered_count: 0,
          read_count: 0,
          replied_count: 0,
          failed_count: 0,
        })
        .select()
        .single();

      if (broadcastError || !broadcast) {
        throw new Error(
          `Failed to create broadcast: ${broadcastError?.message ?? 'unknown error'}`,
        );
      }

      // ── Step 3: Insert recipient rows ─────────────────────────────
      setProgress(20);
      // lead_context por contato: extras do CSV indexados por phone (verbatim —
      // o contato criado em upsertCsvContacts guarda o mesmo string do arquivo).
      const extrasByPhone = new Map<string, Record<string, string>>();
      for (const row of payload.audience.csvContacts ?? []) {
        if (row.extras && Object.keys(row.extras).length > 0) {
          extrasByPhone.set(row.phone, row.extras);
        }
      }
      const recipientRows = contacts.map((contact) => ({
        broadcast_id: broadcast.id,
        contact_id: contact.id,
        status: 'pending' as const,
        lead_context: (contact.phone && extrasByPhone.get(contact.phone)) || null,
      }));

      for (let i = 0; i < recipientRows.length; i += INSERT_BATCH_SIZE) {
        const batch = recipientRows.slice(i, i + INSERT_BATCH_SIZE);
        const { error: recipientError } = await supabase
          .from('broadcast_recipients')
          .insert(batch);
        if (recipientError) {
          // Previous impl logged and marched on — the broadcast then ran
          // with an incomplete recipient set, so webhook status updates
          // couldn't find some rows and the aggregate counts drifted.
          // Flip the broadcast to failed so the user sees the problem
          // immediately, then throw to abort the send loop.
          await supabase
            .from('broadcasts')
            .update({
              status: 'failed',
              failed_count: contacts.length,
            })
            .eq('id', broadcast.id);
          throw new Error(
            `Failed to insert recipient batch ${i / INSERT_BATCH_SIZE + 1}: ${recipientError.message}`,
          );
        }
      }

      // Agendada: recipients 'pending' criados; o cron server-side dispara na
      // hora marcada. Não roda o loop de envio aqui.
      if (isScheduled) {
        setProgress(100);
        return broadcast.id;
      }

      // ── Step 4: Reserva e envia em lotes ─────────────────────────
      // Cada lote é reservado pela RPC claim_broadcast_recipients (migration
      // 095), a mesma que o cron usa: a broadcast fica 'sending' e o cron
      // também a drena, então os dois dividem os destinatários sem repetir
      // nenhum. Se a aba fechar no meio, o cron termina o que sobrou. Linhas
      // reservadas e não gravadas só voltam após o lease padrão da função
      // (600s); se a aba fechar com um lote já enviado e ainda não gravado,
      // esse lote (até SEND_BATCH_SIZE contatos) é reenviado pelo cron.
      // Toda escrita de resultado só toca recipient ainda 'pending' sem
      // whatsapp_message_id: um envio já registrado nunca é sobrescrito.
      setProgress(30);
      let processed = 0;
      const totalRecipients = contacts.length;
      // Contatos que receberam de fato, acumulados para a marcação de tag no fim.
      const contatosEnviados: string[] = [];

      for (;;) {
        const { data: claimed, error: claimError } = await supabase.rpc(
          'claim_broadcast_recipients',
          { p_broadcast_id: broadcast.id, p_limit: SEND_BATCH_SIZE },
        );
        if (claimError) {
          throw new Error(`Failed to claim broadcast recipients: ${claimError.message}`);
        }
        const claimedIds = ((claimed ?? []) as { id: string }[]).map((c) => c.id);
        if (claimedIds.length === 0) break;

        // Busca por id a cada lote (e não a lista toda antes do loop): o
        // PostgREST corta selects grandes, e um id reservado que ficasse
        // fora da lista não seria enviado nem liberado.
        const { data: batchRows, error: batchError } = await supabase
          .from('broadcast_recipients')
          .select('*, contact:contacts(*)')
          .in('id', claimedIds);
        if (batchError || !batchRows) {
          throw new Error('Failed to fetch broadcast recipients');
        }
        const batch = batchRows;
        processed += claimedIds.length;

        const customValueIndex = await fetchCustomValueIndex(
          supabase,
          batch
            .map((r) => r.contact?.id)
            .filter((id): id is string => Boolean(id)),
        );

        const apiRecipients = batch
          .filter((r) => r.contact?.phone)
          .map((r) => ({
            phone: r.contact!.phone as string,
            params: r.contact
              ? resolveVariables(
                  payload.variables,
                  r.contact,
                  customValueIndex.get(r.contact.id),
                )
              : [],
          }));

        if (apiRecipients.length === 0) {
          // Lote reservado só com contatos sem telefone: falha aqui mesmo
          // para não deixar as linhas presas na reserva.
          await supabase
            .from('broadcast_recipients')
            .update({ status: 'failed', error_message: 'No phone number on contact' })
            .in('id', claimedIds)
            .eq('status', 'pending')
            .is('whatsapp_message_id', null);
          continue;
        }

        try {
          const res = await fetch('/api/whatsapp/broadcast', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              recipients: apiRecipients,
              template_name: payload.template.name,
              template_language: payload.template.language ?? 'en_US',
            }),
          });

          const data = await res.json();

          if (!res.ok) {
            throw new Error(data.error || 'Broadcast API request failed');
          }

          const resultsByPhone = new Map<string, BroadcastApiResult>();
          for (const r of (data.results ?? []) as BroadcastApiResult[]) {
            resultsByPhone.set(r.phone, r);
          }

          for (const recipient of batch) {
            const phone = recipient.contact?.phone;
            const result = phone ? resultsByPhone.get(phone) : undefined;

            if (!result) {
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'failed',
                  error_message: 'No phone number on contact',
                })
                .eq('id', recipient.id)
                .eq('status', 'pending')
                .is('whatsapp_message_id', null);
              continue;
            }

            if (result.status === 'sent') {
              // Só quem REALMENTE recebeu entra na marcação: a tag responde
              // "com quem falamos", e template que falhou não é contato feito.
              if (recipient.contact_id) contatosEnviados.push(recipient.contact_id);
              // Envio feito sem registro volta a ser elegível quando o lease
              // vence (e o cron reenviaria): tenta algumas vezes e, se não
              // gravar, para o loop em vez de seguir enviando.
              let recordError: string | null = null;
              for (let attempt = 0; attempt < RECORD_SENT_ATTEMPTS; attempt++) {
                const { error } = await supabase
                  .from('broadcast_recipients')
                  .update({
                    status: 'sent',
                    sent_at: new Date().toISOString(),
                    whatsapp_message_id: result.whatsapp_message_id ?? null,
                    error_message: null,
                  })
                  .eq('id', recipient.id)
                  .eq('status', 'pending')
                  .is('whatsapp_message_id', null);
                recordError = error?.message ?? null;
                if (!recordError) break;
              }
              if (recordError) {
                throw new RecordSentError(
                  `Failed to record sent recipient ${recipient.id}: ${recordError}`,
                );
              }
            } else {
              await supabase
                .from('broadcast_recipients')
                .update({
                  status: 'failed',
                  error_message: result.error ?? 'Unknown error',
                })
                .eq('id', recipient.id)
                .eq('status', 'pending')
                .is('whatsapp_message_id', null);
            }
          }
        } catch (err) {
          // Falha ao gravar um envio feito não pode virar 'failed' do lote:
          // sobe direto e interrompe o disparo.
          if (err instanceof RecordSentError) throw err;
          for (const recipient of batch) {
            await supabase
              .from('broadcast_recipients')
              .update({
                status: 'failed',
                error_message: err instanceof Error ? err.message : 'Unknown error',
              })
              .eq('id', recipient.id)
              .eq('status', 'pending')
              .is('whatsapp_message_id', null);
          }
        }

        const progressPct =
          30 + Math.min(60, Math.round((processed / totalRecipients) * 60));
        setProgress(progressPct);

        await sleep(SEND_BATCH_DELAY_MS);
      }

      // ── Step 4.5: Marca a tag do disparo nos contatos alcançados ──
      // Reusa o mesmo par de funções da importação de contatos: resolve o nome
      // para id (criando a tag se faltar, quando o papel permite) e insere em
      // contact_tags ignorando duplicados. Roda DEPOIS do envio de propósito —
      // a tag responde "com quem falamos", então quem falhou fica de fora.
      // Falha aqui não derruba o disparo: as mensagens já saíram, e perder a
      // marcação é bem menos grave que estourar erro num broadcast concluído.
      const marcados = await tagBroadcastRecipients(supabase, {
        tagName: payload.tagName,
        contactIds: contatosEnviados,
        accountId,
        userId: user.id,
        canCreateTags: canEditSettings,
      });
      if (marcados > 0) setProgress(94);

      // ── Step 5: Finalize status ───────────────────────────────────
      // Aggregate counts are maintained by the DB trigger (migration
      // 003); we only flip the final status here.
      setProgress(95);
      // O cron pode estar com parte dos destinatários reservada: enquanto houver
      // 'pending', a broadcast fica 'sending' e quem drenar o último fecha.
      // Status final pelo sent_count do trigger, que soma os envios de todos
      // os remetentes.
      const { count: remaining } = await supabase
        .from('broadcast_recipients')
        .select('id', { count: 'exact', head: true })
        .eq('broadcast_id', broadcast.id)
        .eq('status', 'pending');
      if ((remaining ?? 0) === 0) {
        const { data: totals } = await supabase
          .from('broadcasts')
          .select('sent_count')
          .eq('id', broadcast.id)
          .maybeSingle();
        const finalStatus = (totals?.sent_count ?? 0) > 0 ? 'sent' : 'failed';
        await supabase
          .from('broadcasts')
          .update({ status: finalStatus })
          .eq('id', broadcast.id);
      }

      setProgress(100);
      return broadcast.id;
    } finally {
      setIsProcessing(false);
    }
  }

  return { createAndSendBroadcast, isProcessing, progress };
}
