import type { MessageTemplate } from '@/types'

// Deixa o texto comparável: minúsculo, sem acento e com "_" e espaços tratados igual,
// porque o nome do template na Meta é snake_case e o atendente digita com espaço.
function normalizar(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[_\s]+/g, ' ')
    .trim()
}

/**
 * Filtra os templates do seletor da conversa pelo nome. Cada palavra digitada precisa
 * aparecer no nome, em qualquer ordem ("joao abertura" acha abertura_conversa_joao).
 * Query vazia devolve a lista inteira, na ordem recebida.
 */
export function filterTemplatesByName<T extends Pick<MessageTemplate, 'name'>>(
  list: T[],
  query: string,
): T[] {
  const termos = normalizar(query).split(' ').filter(Boolean)
  if (termos.length === 0) return list
  return list.filter((t) => {
    const nome = normalizar(t.name)
    return termos.every((termo) => nome.includes(termo))
  })
}
