import { describe, it, expect } from 'vitest'
import { CandidatoRegistro, escolhaPadrao, legendaPadrao, montarSecaoRegistros, normalizarLegenda, ordenarCandidatos, resolverCodigo } from './registroFotografico'

const c = (id: string, tipo: 'IMAGEM' | 'PDF', dia: number, resumo: string | null = 'conteúdo'): CandidatoRegistro =>
  ({ documentoId: id, tipo, nome: `${id}.x`, atividadeTitulo: 'Levantamento', resumo, criadoEm: new Date(Date.UTC(2026, 0, dia)) })

describe('ordenarCandidatos', () => {
  it('imagens primeiro, depois PDFs, mais recentes primeiro', () => {
    const r = ordenarCandidatos([c('p1', 'PDF', 1), c('i1', 'IMAGEM', 2), c('p2', 'PDF', 5), c('i2', 'IMAGEM', 9)])
    expect(r.map(x => x.documentoId)).toEqual(['i2', 'i1', 'p2', 'p1'])
  })
})

describe('montarSecaoRegistros e resolverCodigo', () => {
  it('numera D1, D2... e traduz o código de volta', () => {
    const { texto, porCodigo } = montarSecaoRegistros([c('a', 'IMAGEM', 1), c('b', 'PDF', 2, null)])
    expect(texto).toContain('- D1 [imagem]')
    expect(texto).toContain('- D2 [PDF (será usada a 1ª página)]')
    expect(texto).toContain('conteúdo não lido')
    expect(resolverCodigo('D2', porCodigo)).toBe('b')
    expect(resolverCodigo('documento d1', porCodigo)).toBe('a')
    expect(resolverCodigo('D9', porCodigo)).toBeNull()
    expect(resolverCodigo('', porCodigo)).toBeNull()
  })
  it('sem candidatos não gera seção', () => {
    expect(montarSecaoRegistros([]).texto).toBe('')
  })
})

describe('escolhaPadrao e legendas', () => {
  it('prefere imagem; sem imagem usa o primeiro PDF', () => {
    expect(escolhaPadrao([c('p', 'PDF', 1), c('i', 'IMAGEM', 1)])?.documentoId).toBe('i')
    expect(escolhaPadrao([c('p', 'PDF', 1)])?.documentoId).toBe('p')
    expect(escolhaPadrao([])).toBeNull()
  })
  it('normaliza a legenda', () => {
    expect(normalizarLegenda('  planta de situação  do lote ')).toBe('Planta de situação do lote.')
    expect(normalizarLegenda('"Vista da área."')).toBe('Vista da área.')
    expect(normalizarLegenda('')).toBe('')
    expect(legendaPadrao(c('i', 'IMAGEM', 1))).toBe('Registro fotográfico da atividade “Levantamento”.')
  })
})
