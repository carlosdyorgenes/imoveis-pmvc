import { describe, it, expect } from 'vitest'
import { PROGRAMAS_PPA, PROJETOS_GERENCIA_BENS_IMOVEIS, CONTEXTO_INSTITUCIONAL, programasDosCodigos } from './contextoInstitucional'

describe('programasDosCodigos', () => {
  it('lê códigos separados por vírgula ou espaço, sem repetir', () => {
    expect(programasDosCodigos('5.6, 6.1').map(p => p.codigo)).toEqual(['5.6', '6.1'])
    expect(programasDosCodigos('5.6 5.6 6.10').map(p => p.codigo)).toEqual(['5.6', '6.10'])
  })
  it('ignora códigos que não existem no catálogo e textos vazios', () => {
    expect(programasDosCodigos('9.9, 1.11').map(p => p.codigo)).toEqual(['1.11'])
    expect(programasDosCodigos('')).toEqual([])
    expect(programasDosCodigos(undefined)).toEqual([])
  })
})

describe('conteúdo institucional', () => {
  it('traz os programas do PPA e os oito projetos da Gerência de Bens Imóveis', () => {
    expect(PROGRAMAS_PPA.map(p => p.codigo)).toEqual(['5.6', '1.11', '6.1', '6.7', '6.10'])
    expect(PROJETOS_GERENCIA_BENS_IMOVEIS).toHaveLength(8)
    expect(CONTEXTO_INSTITUCIONAL).toContain('Território Legal')
    expect(CONTEXTO_INSTITUCIONAL).toContain('Layoutização')
    expect(CONTEXTO_INSTITUCIONAL).toContain('6.7')
  })
})
