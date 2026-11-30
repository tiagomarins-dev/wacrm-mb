import { describe, expect, it } from 'vitest'
import { filterTemplatesByName } from './template-filter'

const lista = [
  { name: 'abertura_conversa_joao' },
  { name: 'abertura_conversa_joao_v2' },
  { name: 'bb26_status_cadastro' },
  { name: 'mensagem_camilla_joao' },
]
const nomes = (q: string) => filterTemplatesByName(lista, q).map((t) => t.name)

describe('filterTemplatesByName', () => {
  it('query vazia ou só espaço devolve tudo, na mesma ordem', () => {
    expect(nomes('')).toEqual(lista.map((t) => t.name))
    expect(nomes('   ')).toEqual(lista.map((t) => t.name))
  })

  it('casa trecho do nome sem diferenciar maiúscula', () => {
    expect(nomes('BB26')).toEqual(['bb26_status_cadastro'])
  })

  it('trata espaço e underscore como iguais', () => {
    expect(nomes('conversa joao')).toEqual(['abertura_conversa_joao', 'abertura_conversa_joao_v2'])
    expect(nomes('conversa_joao_v2')).toEqual(['abertura_conversa_joao_v2'])
  })

  it('ignora acento digitado', () => {
    expect(nomes('joão')).toEqual([
      'abertura_conversa_joao',
      'abertura_conversa_joao_v2',
      'mensagem_camilla_joao',
    ])
  })

  it('exige todas as palavras, em qualquer ordem', () => {
    expect(nomes('joao camilla')).toEqual(['mensagem_camilla_joao'])
    expect(nomes('joao cadastro')).toEqual([])
  })
})
