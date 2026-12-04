import { describe, expect, it, vi } from 'vitest'

// Isola o envio da rede: a Meta é simulada com latência variável para os
// envios paralelos de um lote terminarem fora de ordem.
vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage: vi.fn(async ({ to }: { to: string }) => {
    await new Promise((r) => setTimeout(r, Number(to.slice(-1)) % 3))
    return { messageId: `wamid-${to}` }
  }),
}))

import { sendRecipients, type BroadcastResult } from './send-batch'

describe('sendRecipients — onResult', () => {
  it('chama onResult uma vez por destinatário, com o índice da entrada', async () => {
    const phones = Array.from({ length: 23 }, (_, i) => `+55219999900${String(i).padStart(2, '0')}`)
    const seen: Array<[number, BroadcastResult]> = []

    const { results } = await sendRecipients({
      phoneNumberId: 'PN',
      accessToken: 'tok',
      templateName: 'promo',
      language: 'pt_BR',
      recipients: phones.map((phone) => ({ phone })),
      onResult: async (index, result) => {
        seen.push([index, result])
      },
    })

    expect(seen).toHaveLength(phones.length)
    expect(new Set(seen.map(([i]) => i)).size).toBe(phones.length)
    for (const [index, result] of seen) {
      expect(result.phone).toBe(phones[index])
      expect(result).toEqual(results[index])
    }
  })

  it('callback que lança interrompe os lotes seguintes', async () => {
    const phones = Array.from({ length: 25 }, (_, i) => `+55219999900${String(i).padStart(2, '0')}`)
    let calls = 0

    await expect(
      sendRecipients({
        phoneNumberId: 'PN',
        accessToken: 'tok',
        templateName: 'promo',
        language: 'pt_BR',
        recipients: phones.map((phone) => ({ phone })),
        onResult: async () => {
          calls++
          throw new Error('db down')
        },
      }),
    ).rejects.toThrow('db down')

    // Só o primeiro lote (SEND_CONCURRENCY = 10) chegou a ser enviado.
    expect(calls).toBeLessThanOrEqual(10)
  })
})
