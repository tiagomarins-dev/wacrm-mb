import type { SupabaseClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'
import { resolveOutboundConfig } from '@/lib/connections/resolve'
import { capabilitiesFor } from '@/lib/providers/types'
import { isMessageTemplate } from '@/lib/whatsapp/template-row-guard'
import { sendRecipients, type BroadcastRecipientInput } from './send-batch'
import { tagBroadcastRecipients } from './tag-recipients'
import {
  resolveVariables,
  fetchCustomValueIndex,
  type VariableMapping,
} from './variables'

/** Linha de broadcast necessária para o engine (subset de `broadcasts`). */
export interface ScheduledBroadcastRow {
  id: string
  account_id: string
  /** Conexão de envio (multi-número, 033). Null em broadcasts criadas
   *  antes do threading do create-path → cai na primária da conta. */
  connection_id: string | null
  template_name: string
  template_language: string | null
  template_variables: Record<string, VariableMapping> | null
  /** Autor do disparo — vira o created_by da tag, se ela precisar ser criada. */
  user_id?: string | null
  /** Tag aplicada a quem receber (083). Null = não marca. */
  tag_name?: string | null
}

export interface DrainResult {
  /** Recipients enviados com sucesso neste tick. */
  sent: number
  /** Recipients falhos neste tick. */
  failed: number
  /** Ainda restam recipients pending nesta broadcast após o tick? */
  hasMore: boolean
  /** A broadcast foi finalizada (sent/failed) neste tick? */
  finalized: boolean
}

/** Recipients reservados por vez. Pequeno para o prazo do tick ser checado
 * com frequência e para um processo que cai segurar poucas linhas. */
export const CLAIM_CHUNK = 10

/**
 * Validade da reserva (segundos). Precisa ficar bem acima do tempo de um
 * chunk: se vencer com o envio ainda em curso, outra execução pega a mesma
 * linha e manda de novo. O fetch à Meta não tem timeout, então um chunk
 * travado por mais que isso ainda pode gerar duplicata.
 */
export const CLAIM_LEASE_SECONDS = 600

export interface DrainOptions {
  /** Epoch ms a partir do qual não se reserva mais nenhum chunk. */
  deadline?: number
}

type ContactRow = { id: string; phone?: string; name?: string; email?: string; company?: string }
type RecipientRow = { id: string; contact: unknown }

/**
 * Drena até `limit` recipients pendentes de UMA broadcast e envia via Meta.
 * Server-only (usa client service-role). Isolamento de tenant: carrega o
 * whatsapp_config PELO account_id da broadcast — nunca global.
 *
 * Concorrência: cada recipient é reservado pela RPC claim_broadcast_recipients
 * (UPDATE ... FOR UPDATE SKIP LOCKED, migration 032) antes do envio, então
 * dois drains simultâneos da mesma broadcast nunca mandam para o mesmo
 * recipient. O resultado é gravado logo após cada envio, e só sobre linha
 * ainda 'pending' sem whatsapp_message_id — nada sobrescreve um envio feito.
 * Contadores do broadcast saem do trigger agregado (migration 005).
 */
export async function drainBroadcast(
  admin: SupabaseClient,
  broadcast: ScheduledBroadcastRow,
  limit: number,
  opts: DrainOptions = {},
): Promise<DrainResult> {
  const language = broadcast.template_language || 'en_US'

  // ── Config de envio (multi-número, 033) ────────────────────────
  // Conexão gravada na broadcast; fallback p/ primária. H1 (escopo de
  // conta) garantido em resolveOutboundConfig.
  const config = await resolveOutboundConfig(
    admin,
    broadcast.account_id,
    broadcast.connection_id,
  ).catch(() => null)

  // Sem config/token válido, ou provedor sem broadcast em massa (Evolution
  // não dispara em massa — risco de ban): reserva um lote, marca como falho
  // e finaliza a broadcast como 'failed' (não fica em loop reprocessando).
  let accessToken: string | null = null
  let configError: string | null = null
  if (!config?.phone_number_id || !config?.access_token) {
    configError = 'WhatsApp not configured for this account'
  } else {
    try {
      accessToken = decrypt(config.access_token)
    } catch {
      configError = 'Failed to decrypt access token'
    }
    if (!configError && !capabilitiesFor(config.provider).massBroadcast) {
      configError = 'Broadcast em massa não suportado neste provedor'
    }
  }

  if (configError || !accessToken || !config) {
    const claimed = await claimRecipients(admin, broadcast.id, limit)
    if (claimed === null) return { sent: 0, failed: 0, hasMore: true, finalized: false }
    if (claimed.length > 0) {
      await markFailed(admin, claimed, configError ?? 'Unknown error')
    }
    await admin.from('broadcasts').update({ status: 'failed' }).eq('id', broadcast.id)
    return { sent: 0, failed: claimed.length, hasMore: false, finalized: true }
  }

  // ── Template row (1x) ──────────────────────────────────────────
  // Multi-número (033): o template pertence ao WABA da conexão. Filtra por
  // connection_id quando a broadcast tem uma (evita casar o template de
  // mesmo nome de OUTRA conexão).
  let tplQuery = admin
    .from('message_templates')
    .select('*')
    .eq('account_id', broadcast.account_id)
    .eq('name', broadcast.template_name)
    .eq('language', language)
  if (broadcast.connection_id)
    tplQuery = tplQuery.eq('connection_id', broadcast.connection_id)
  const { data: rawTemplate } = await tplQuery.maybeSingle()
  const templateRow = rawTemplate && isMessageTemplate(rawTemplate) ? rawTemplate : null
  const variables = broadcast.template_variables ?? {}

  let sent = 0
  let failed = 0
  let processed = 0

  // ── Reserva e envia em chunks até o limite ou o prazo ──────────
  // O prazo só é checado antes de reservar: um chunk reservado é sempre
  // enviado até o fim, senão as linhas ficariam presas até o lease vencer.
  while (processed < limit) {
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) break

    const claimedIds = await claimRecipients(
      admin,
      broadcast.id,
      Math.min(CLAIM_CHUNK, limit - processed),
    )
    if (claimedIds === null) return { sent, failed, hasMore: true, finalized: false }
    if (claimedIds.length === 0) break
    processed += claimedIds.length

    const { data: rows, error: rowsErr } = await admin
      .from('broadcast_recipients')
      .select('id, contact:contacts(*)')
      .in('id', claimedIds)
    if (rowsErr) {
      // Sem os contatos não há o que enviar; as linhas voltam a ficar
      // elegíveis quando o lease vencer.
      console.error(`[broadcast-cron] fetch claimed failed ${broadcast.id}:`, rowsErr.message)
      return { sent, failed, hasMore: true, finalized: false }
    }
    const batch = (rows ?? []) as RecipientRow[]

    // ── Resolve variáveis por contato ────────────────────────────
    const contactIds = batch
      .map((r) => (r.contact as { id?: string } | null)?.id)
      .filter((id): id is string => Boolean(id))
    const customValues = await fetchCustomValueIndex(admin, contactIds)

    // Recipients sem telefone falham direto; o resto vai pro envio.
    const sendable: { recipientId: string; contactId: string; input: BroadcastRecipientInput }[] = []
    const noPhoneIds: string[] = []
    for (const r of batch) {
      const contact = r.contact as ContactRow | null
      if (!contact?.phone) {
        noPhoneIds.push(r.id)
        continue
      }
      sendable.push({
        recipientId: r.id,
        contactId: contact.id,
        input: {
          phone: contact.phone,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          params: resolveVariables(variables, contact as any, customValues.get(contact.id)),
        },
      })
    }

    if (noPhoneIds.length > 0) {
      failed += noPhoneIds.length
      await markFailed(admin, noPhoneIds, 'No phone number on contact')
    }

    if (sendable.length === 0) continue

    // Contatos alcançados neste chunk, para a marcação de tag.
    const contatosEnviados: string[] = []

    // ── Envia o chunk, gravando cada resultado logo após o envio ──
    // Se a gravação de um envio feito falhar, recordSent lança e o drain para:
    // seguir enviando com o banco fora acumularia linhas que voltam a ser
    // reservadas (e reenviadas) quando o lease vencer.
    try {
      await sendRecipients({
        phoneNumberId: config.phone_number_id,
        accessToken,
        templateName: broadcast.template_name,
        language,
        templateRow,
        recipients: sendable.map((s) => s.input),
        onResult: async (index, result) => {
          const { recipientId, contactId } = sendable[index]
          if (result.status === 'sent') {
            sent++
            if (contactId) contatosEnviados.push(contactId)
            await recordSent(admin, recipientId, result.whatsapp_message_id ?? null)
          } else {
            failed++
            await markFailed(admin, [recipientId], result.error ?? 'Unknown error')
          }
        },
      })
    } catch (err) {
      console.error(
        `[broadcast-cron] drain interrompido ${broadcast.id}:`,
        err instanceof Error ? err.message : err,
      )
      return { sent, failed, hasMore: true, finalized: false }
    } finally {
      // Marca a tag do disparo por chunk, não no fim da broadcast: o cron
      // drena em vários ticks, então marcar aqui garante que ninguém fique de
      // fora se o processo parar no meio (inclusive quando o drain é
      // interrompido acima — quem recebeu, recebeu).
      await tagBroadcastRecipients(admin, {
        tagName: broadcast.tag_name,
        contactIds: contatosEnviados,
        accountId: broadcast.account_id,
        userId: broadcast.user_id ?? '',
        // Cron roda como service role, sem papel de usuário: pode criar a tag.
        canCreateTags: true,
      })
    }
  }

  // ── Sobrou pendente? Se não, finaliza a broadcast ──────────────
  // Conta também os reservados por outro drain ainda em curso: a broadcast
  // só fecha quando nenhum recipient está 'pending'.
  const { count: remaining } = await admin
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcast.id)
    .eq('status', 'pending')

  const hasMore = (remaining ?? 0) > 0
  let finalized = false
  if (!hasMore) {
    await finalizeIfDone(admin, broadcast.id)
    finalized = true
  }

  return { sent, failed, hasMore, finalized }
}

/**
 * Reserva até `limit` recipients pendentes via RPC atômica. Devolve os ids
 * reservados, ou null se a RPC falhou (o chamador encerra o tick sem enviar).
 */
async function claimRecipients(
  admin: SupabaseClient,
  broadcastId: string,
  limit: number,
): Promise<string[] | null> {
  if (limit <= 0) return []
  const { data, error } = await admin.rpc('claim_broadcast_recipients', {
    p_broadcast_id: broadcastId,
    p_limit: limit,
    p_lease_seconds: CLAIM_LEASE_SECONDS,
  })
  if (error) {
    console.error(`[broadcast-cron] claim failed ${broadcastId}:`, error.message)
    return null
  }
  return ((data ?? []) as { id: string }[]).map((r) => r.id)
}

/** Tentativas de gravar um envio feito antes de desistir do drain. */
const RECORD_SENT_ATTEMPTS = 3

/**
 * Grava o envio feito (status 'sent' + whatsapp_message_id). Tenta algumas
 * vezes e, se não conseguir, loga o id da mensagem e lança: a linha fica
 * 'pending' com reserva, e o lease vencido a devolveria para reenvio.
 */
async function recordSent(
  admin: SupabaseClient,
  recipientId: string,
  whatsappMessageId: string | null,
): Promise<void> {
  let lastError = 'unknown'
  for (let attempt = 1; attempt <= RECORD_SENT_ATTEMPTS; attempt++) {
    const { error } = await admin
      .from('broadcast_recipients')
      .update({
        status: 'sent',
        sent_at: new Date().toISOString(),
        whatsapp_message_id: whatsappMessageId,
        error_message: null,
      })
      .eq('id', recipientId)
      .eq('status', 'pending')
    if (!error) return
    lastError = error.message
  }
  console.error(
    `[broadcast-cron] envio feito sem registro: recipient=${recipientId} wamid=${whatsappMessageId}: ${lastError}`,
  )
  throw new Error(`failed to record sent recipient ${recipientId}`)
}

/**
 * Marca recipients como 'failed'. Só toca linha ainda 'pending' e sem
 * whatsapp_message_id: um recipient já enviado nunca vira falha.
 */
async function markFailed(
  admin: SupabaseClient,
  ids: string[],
  errorMessage: string,
): Promise<void> {
  await admin
    .from('broadcast_recipients')
    .update({ status: 'failed', error_message: errorMessage })
    .in('id', ids)
    .eq('status', 'pending')
    .is('whatsapp_message_id', null)
}

/**
 * Finaliza a broadcast: 'sent' se ao menos 1 recipient foi enviado, senão
 * 'failed'. Lê o sent_count mantido pelo trigger agregado.
 */
async function finalizeIfDone(admin: SupabaseClient, broadcastId: string): Promise<void> {
  const { data: b } = await admin
    .from('broadcasts')
    .select('sent_count')
    .eq('id', broadcastId)
    .maybeSingle()
  const finalStatus = (b?.sent_count ?? 0) > 0 ? 'sent' : 'failed'
  await admin.from('broadcasts').update({ status: finalStatus }).eq('id', broadcastId)
}
