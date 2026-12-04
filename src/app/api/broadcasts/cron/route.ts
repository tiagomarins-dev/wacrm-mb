import { timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/broadcast/admin-client'
import { drainBroadcast, type ScheduledBroadcastRow } from '@/lib/broadcast/send-engine'

// Usa node:crypto (timingSafeEqual) + service-role; força runtime Node.
export const runtime = 'nodejs'

const SELECT_FIELDS =
  'id, account_id, connection_id, template_name, template_language, template_variables, user_id, tag_name'
const MAX_BROADCASTS_PER_TICK = 20
const PER_BROADCAST_LIMIT = 150 // recipients por broadcast por tick
const GLOBAL_RECIPIENT_CAP = 300 // teto total de envios por tick (anti-timeout / rate limit Meta)
// Prazo do tick para reservar novos recipients. O curl do sidecar espera
// bem mais que isso (docker-compose.yml), e o lease da reserva (send-engine)
// é bem maior que os dois.
const TICK_BUDGET_MS = 45_000

/**
 * Cron de broadcast agendado. Batido por scheduler externo (sidecar) a cada
 * ~1 min com header `x-cron-secret` = AUTOMATION_CRON_SECRET (mesmo secret
 * dos crons de automations/flows). Por tick:
 *   1. claim das broadcasts 'scheduled' vencidas → 'sending' (lock por linha)
 *   2. drena recipients 'pending' das 'sending' (recém-claimed, retomadas de
 *      ticks anteriores, webhook e "Enviar agora" do navegador), respeitando
 *      teto global e prazo
 * Ticks podem se sobrepor entre si e com o loop do navegador (curl que
 * desiste por timeout não interrompe o handler; restart). Isso é seguro
 * porque todo remetente reserva cada recipient de forma atômica antes de
 * enviar (claim_broadcast_recipients, migration 095).
 */
export async function GET(request: Request) {
  const expected = process.env.AUTOMATION_CRON_SECRET
  if (!expected) {
    return NextResponse.json({ error: 'cron not configured' }, { status: 503 })
  }
  // Compare constant-time (mesmo padrão de flows/cron) — length pré-check
  // exigido por timingSafeEqual e só vaza o tamanho.
  const supplied = request.headers.get('x-cron-secret') ?? ''
  const suppliedBuf = Buffer.from(supplied)
  const expectedBuf = Buffer.from(expected)
  if (
    suppliedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(suppliedBuf, expectedBuf)
  ) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const admin = supabaseAdmin()
  const tickStart = Date.now()

  // TTL da idempotência de webhook-broadcast (mig 075): eventos > 24h saem —
  // depois disso, a mesma X-Idempotency-Key volta a disparar (aceito por
  // design). Antes do claim: o early-return de "nada agendado" não pode
  // pular a limpeza. Best-effort: falha só loga.
  const cutoff = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
  const { error: ttlErr } = await admin
    .from('broadcast_webhook_events')
    .delete()
    .lt('created_at', cutoff)
  if (ttlErr) console.error('[broadcasts cron] webhook events TTL failed:', ttlErr)

  const nowIso = new Date().toISOString()

  // 1) Claim das agendadas vencidas — flip 'scheduled' → 'sending' por linha,
  //    só quem ainda está 'scheduled' (evita corrida entre ticks).
  const { data: due, error: dueErr } = await admin
    .from('broadcasts')
    .select('id')
    .eq('status', 'scheduled')
    .lte('scheduled_at', nowIso)
    .order('scheduled_at', { ascending: true })
    .limit(MAX_BROADCASTS_PER_TICK)

  if (dueErr) {
    return NextResponse.json({ error: dueErr.message }, { status: 500 })
  }

  for (const b of due ?? []) {
    await admin
      .from('broadcasts')
      .update({ status: 'sending' })
      .eq('id', b.id)
      .eq('status', 'scheduled')
      .select('id')
      .maybeSingle()
  }

  // 2) Processa todas as 'sending' (recém-claimed + retomadas), com teto global.
  const { data: sending, error: sendErr } = await admin
    .from('broadcasts')
    .select(SELECT_FIELDS)
    .eq('status', 'sending')
    .order('updated_at', { ascending: true })
    .limit(MAX_BROADCASTS_PER_TICK)

  if (sendErr) {
    return NextResponse.json({ error: sendErr.message }, { status: 500 })
  }

  let processed = 0
  let sent = 0
  let failed = 0
  let budget = GLOBAL_RECIPIENT_CAP
  const deadline = tickStart + TICK_BUDGET_MS

  for (const b of sending ?? []) {
    if (budget <= 0 || Date.now() >= deadline) break
    const limit = Math.min(PER_BROADCAST_LIMIT, budget)
    const r = await drainBroadcast(admin, b as ScheduledBroadcastRow, limit, { deadline })
    sent += r.sent
    failed += r.failed
    budget -= r.sent + r.failed
    processed++
  }

  return NextResponse.json({ processed, sent, failed })
}
