import { describe, expect, it, vi, beforeEach } from 'vitest'

// Mocks das dependências do engine — isolam o drain da rede/Meta/Supabase.
vi.mock('./send-batch', () => ({ sendRecipients: vi.fn() }))
vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (s: string) => s }))
vi.mock('@/lib/whatsapp/template-row-guard', () => ({ isMessageTemplate: () => true }))
vi.mock('./variables', () => ({
  resolveVariables: () => ['v'],
  fetchCustomValueIndex: async () => new Map(),
}))

import { drainBroadcast, type ScheduledBroadcastRow } from './send-engine'
import { sendRecipients, type SendRecipientsArgs, type BroadcastResult } from './send-batch'

const mockedSend = vi.mocked(sendRecipients)

interface RecipientState {
  id: string
  broadcast_id: string
  status: string
  whatsapp_message_id: string | null
  error_message: string | null
  claimed: boolean
  contact: { id: string; phone?: string } | null
}

interface Store {
  config: { phone_number_id: string; access_token: string; provider?: string } | null
  template: Record<string, unknown> | null
  recipients: RecipientState[]
  broadcastUpdates: Array<Record<string, unknown>>
  /** Faz toda gravação de 'sent' falhar (banco fora no meio do drain). */
  failSentWrites?: boolean
}

type Filter = { op: 'eq' | 'in' | 'is'; col: string; val: unknown }

function matches(row: Record<string, unknown>, filters: Filter[]): boolean {
  return filters.every((f) => {
    if (f.op === 'eq') return row[f.col] === f.val
    if (f.op === 'is') return (row[f.col] ?? null) === f.val
    return (f.val as unknown[]).includes(row[f.col])
  })
}

/**
 * Fake com estado do SupabaseClient: guarda os recipients em memória e aplica
 * os filtros eq/in/is de cada update/select. A RPC de reserva roda de forma
 * síncrona, como o UPDATE ... SKIP LOCKED no Postgres: uma chamada nunca vê
 * linha já reservada por outra.
 */
function makeAdmin(store: Store) {
  function resolve(
    table: string,
    state: { op: string; opts?: { count?: string }; payload?: Record<string, unknown>; filters: Filter[] },
  ) {
    if (table === 'whatsapp_config') return { data: store.config, error: null }
    if (table === 'message_templates') return { data: store.template, error: null }
    if (table === 'broadcasts') {
      if (state.op === 'update') {
        store.broadcastUpdates.push(state.payload ?? {})
        return { error: null }
      }
      const sentCount = store.recipients.filter((r) => r.status === 'sent').length
      return { data: { sent_count: sentCount }, error: null }
    }
    if (table === 'broadcast_recipients') {
      const rows = store.recipients.filter((r) =>
        matches(r as unknown as Record<string, unknown>, state.filters),
      )
      if (state.op === 'update') {
        if (store.failSentWrites && state.payload?.status === 'sent')
          return { error: { message: 'fetch failed' } }
        for (const r of rows) Object.assign(r, state.payload)
        return { error: null }
      }
      if (state.opts?.count) return { count: rows.length, error: null }
      return { data: rows.map((r) => ({ id: r.id, contact: r.contact })), error: null }
    }
    return { data: null, error: null }
  }

  function from(table: string) {
    const state: {
      op: string
      opts?: { count?: string }
      payload?: Record<string, unknown>
      filters: Filter[]
    } = { op: 'select', filters: [] }
    const run = () => Promise.resolve(resolve(table, state))
    const chain = {
      select: (_s: string, opts?: { count?: string }) => {
        if (state.op !== 'update') state.op = 'select'
        state.opts = opts
        return chain
      },
      update: (payload: Record<string, unknown>) => {
        state.op = 'update'
        state.payload = payload
        return chain
      },
      eq: (col: string, val: unknown) => {
        state.filters.push({ op: 'eq', col, val })
        return chain
      },
      in: (col: string, val: unknown) => {
        state.filters.push({ op: 'in', col, val })
        return chain
      },
      is: (col: string, val: unknown) => {
        state.filters.push({ op: 'is', col, val })
        return chain
      },
      lte: () => chain,
      order: () => chain,
      limit: () => chain,
      maybeSingle: () => run(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      then: (onF: any, onR: any) => run().then(onF, onR),
    }
    return chain
  }

  async function rpc(name: string, args: { p_limit: number }) {
    if (name !== 'claim_broadcast_recipients') return { data: null, error: { message: 'unknown rpc' } }
    const free = store.recipients
      .filter((r) => r.status === 'pending' && !r.whatsapp_message_id && !r.claimed)
      .slice(0, args.p_limit)
    for (const r of free) r.claimed = true
    return { data: free.map((r) => ({ id: r.id })), error: null }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { from, rpc } as any
}

function recipient(id: string, phone?: string): RecipientState {
  return {
    id,
    broadcast_id: 'b1',
    status: 'pending',
    whatsapp_message_id: null,
    error_message: null,
    claimed: false,
    contact: { id: `c-${id}`, phone },
  }
}

function makeStore(recipients: RecipientState[], config = true): Store {
  return {
    config: config ? { phone_number_id: 'PN', access_token: 'enc' } : null,
    template: {},
    recipients,
    broadcastUpdates: [],
  }
}

/**
 * Envio fake: cede o event loop antes de cada destinatário (como o fetch
 * real à Meta) e chama onResult como a lib real. `sentPhones` registra cada
 * mensagem que "saiu".
 */
function fakeSender(sentPhones: string[], outcome: (phone: string) => BroadcastResult['status'] = () => 'sent') {
  return async (args: SendRecipientsArgs) => {
    const results: BroadcastResult[] = []
    for (let i = 0; i < args.recipients.length; i++) {
      await new Promise((r) => setTimeout(r, 0))
      const phone = args.recipients[i].phone
      const status = outcome(phone)
      const result: BroadcastResult =
        status === 'sent'
          ? { phone, status, whatsapp_message_id: `wamid-${phone}-${sentPhones.length}` }
          : { phone, status, error: 'fetch failed' }
      if (status === 'sent') sentPhones.push(phone)
      results.push(result)
      await args.onResult?.(i, result)
    }
    return {
      results,
      sentCount: results.filter((r) => r.status === 'sent').length,
      failedCount: results.filter((r) => r.status === 'failed').length,
    }
  }
}

const broadcast: ScheduledBroadcastRow = {
  id: 'b1',
  account_id: 'a1',
  connection_id: null,
  template_name: 'promo',
  template_language: 'en_US',
  template_variables: {},
}

beforeEach(() => {
  mockedSend.mockReset()
})

describe('drainBroadcast', () => {
  it('envia pendentes e finaliza como sent', async () => {
    const store = makeStore([recipient('r1', '5521999')])
    const sentPhones: string[] = []
    mockedSend.mockImplementation(fakeSender(sentPhones))

    const res = await drainBroadcast(makeAdmin(store), broadcast, 50)

    expect(res.sent).toBe(1)
    expect(res.hasMore).toBe(false)
    expect(res.finalized).toBe(true)
    expect(store.recipients[0].status).toBe('sent')
    expect(store.recipients[0].whatsapp_message_id).toBeTruthy()
    expect(store.broadcastUpdates.at(-1)?.status).toBe('sent')
  })

  it('sem whatsapp_config: marca recipients e broadcast como failed', async () => {
    const store = makeStore([recipient('r1', '5521999')], false)

    const res = await drainBroadcast(makeAdmin(store), broadcast, 50)

    expect(res.failed).toBe(1)
    expect(res.finalized).toBe(true)
    expect(mockedSend).not.toHaveBeenCalled()
    expect(store.recipients[0].status).toBe('failed')
    expect(store.broadcastUpdates.at(-1)?.status).toBe('failed')
  })

  it('recipient sem telefone falha sem chamar o envio', async () => {
    const store = makeStore([recipient('r1')])

    const res = await drainBroadcast(makeAdmin(store), broadcast, 50)

    expect(res.failed).toBe(1)
    expect(mockedSend).not.toHaveBeenCalled()
    expect(store.recipients[0].error_message).toBe('No phone number on contact')
  })

  it('idempotência: sem pendentes finaliza sem reenviar', async () => {
    const done = recipient('r1', '5521999')
    done.status = 'sent'
    done.whatsapp_message_id = 'w'
    const store = makeStore([done])

    const res = await drainBroadcast(makeAdmin(store), broadcast, 50)

    expect(res.sent).toBe(0)
    expect(res.failed).toBe(0)
    expect(mockedSend).not.toHaveBeenCalled()
    expect(store.broadcastUpdates.at(-1)?.status).toBe('sent')
  })

  it('mais pendentes restantes: não finaliza (hasMore)', async () => {
    const store = makeStore([recipient('r1', '1'), recipient('r2', '2'), recipient('r3', '3')])
    mockedSend.mockImplementation(fakeSender([]))

    const res = await drainBroadcast(makeAdmin(store), broadcast, 1)

    expect(res.sent).toBe(1)
    expect(res.hasMore).toBe(true)
    expect(res.finalized).toBe(false)
    expect(store.broadcastUpdates).toHaveLength(0)
  })

  it('prazo vencido: não reserva nem envia nada', async () => {
    const store = makeStore([recipient('r1', '1')])

    const res = await drainBroadcast(makeAdmin(store), broadcast, 50, {
      deadline: Date.now() - 1,
    })

    expect(res.sent).toBe(0)
    expect(res.hasMore).toBe(true)
    expect(mockedSend).not.toHaveBeenCalled()
    expect(store.recipients[0].claimed).toBe(false)
  })

  it('duas rodadas simultâneas não enviam o mesmo destinatário duas vezes', async () => {
    const recipients = Array.from({ length: 120 }, (_, i) => recipient(`r${i}`, `55219${i}`))
    const store = makeStore(recipients)
    const sentPhones: string[] = []
    mockedSend.mockImplementation(fakeSender(sentPhones))
    const admin = makeAdmin(store)

    // Duas execuções do cron sobre a mesma broadcast, intercaladas no
    // event loop a cada envio — o cenário do curl que desiste e do tick
    // seguinte que começa com o anterior ainda drenando.
    const [a, b] = await Promise.all([
      drainBroadcast(admin, broadcast, 200),
      drainBroadcast(admin, broadcast, 200),
    ])

    expect(sentPhones).toHaveLength(120)
    expect(new Set(sentPhones).size).toBe(120)
    expect(a.sent + b.sent).toBe(120)
    // As duas trabalharam de fato (houve concorrência real).
    expect(a.sent).toBeGreaterThan(0)
    expect(b.sent).toBeGreaterThan(0)
    expect(store.recipients.every((r) => r.status === 'sent')).toBe(true)
  })

  it('falha nunca sobrescreve recipient que já tem whatsapp_message_id', async () => {
    const r1 = recipient('r1', '5521999')
    const store = makeStore([r1])
    const admin = makeAdmin(store)
    // Simula outra execução gravando o envio entre a reserva e o resultado.
    mockedSend.mockImplementation(async (args: SendRecipientsArgs) => {
      r1.status = 'sent'
      r1.whatsapp_message_id = 'wamid-outro'
      const result: BroadcastResult = { phone: args.recipients[0].phone, status: 'failed', error: 'fetch failed' }
      await args.onResult?.(0, result)
      return { results: [result], sentCount: 0, failedCount: 1 }
    })

    await drainBroadcast(admin, broadcast, 50)

    expect(r1.status).toBe('sent')
    expect(r1.whatsapp_message_id).toBe('wamid-outro')
    expect(r1.error_message).toBeNull()
  })

  it('gravação de envio falhando: para o drain sem enviar mais nada', async () => {
    const store = makeStore([recipient('r1', '1'), recipient('r2', '2'), recipient('r3', '3')])
    store.failSentWrites = true
    const sentPhones: string[] = []
    mockedSend.mockImplementation(fakeSender(sentPhones))

    const res = await drainBroadcast(makeAdmin(store), broadcast, 50)

    expect(sentPhones).toEqual(['1'])
    expect(res.hasMore).toBe(true)
    expect(res.finalized).toBe(false)
    expect(store.broadcastUpdates).toHaveLength(0)
  })

  it('provedor sem broadcast em massa: falha o lote sem enviar', async () => {
    const store = makeStore([recipient('r1', '1')])
    store.config = { phone_number_id: 'PN', access_token: 'enc', provider: 'evolution' }

    const res = await drainBroadcast(makeAdmin(store), broadcast, 50)

    expect(res.failed).toBe(1)
    expect(mockedSend).not.toHaveBeenCalled()
    expect(store.recipients[0].error_message).toBe('Broadcast em massa não suportado neste provedor')
    expect(store.broadcastUpdates.at(-1)?.status).toBe('failed')
  })
})
