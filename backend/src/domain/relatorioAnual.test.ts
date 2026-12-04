import { describe, it, expect } from 'vitest'
import {
  intervaloDoAno, noAno, dataDeConclusao, classificarAcoes, calcularIndicadoresAno, variacaoPercentual,
  lerCamposJson, dimensoesImagem, ajustarImagem, validarAno, DemandaBase,
} from './relatorioAnual'

const d = (iso: string) => new Date(iso)
function demanda(p: Partial<DemandaBase> & { id: string }): DemandaBase {
  return { status: 'EM_ANDAMENTO', createdAt: d('2026-02-10T12:00:00Z'), updatedAt: d('2026-02-10T12:00:00Z'), eventos: [], atividades: [], ...p }
}

describe('período do exercício', () => {
  it('vai de 1º de janeiro a 31 de dezembro no horário de Brasília', () => {
    expect(noAno(d('2026-01-01T02:59:00Z'), 2026)).toBe(false)
    expect(noAno(d('2026-01-01T03:00:00Z'), 2026)).toBe(true)
    expect(noAno(d('2027-01-01T02:59:00Z'), 2026)).toBe(true)
    expect(noAno(d('2027-01-01T03:00:00Z'), 2026)).toBe(false)
    expect(noAno(null, 2026)).toBe(false)
    expect(intervaloDoAno(2026).fim.toISOString()).toBe('2027-01-01T03:00:00.000Z')
  })
})

describe('dataDeConclusao', () => {
  it('usa o último evento de conclusão', () => {
    const x = demanda({
      id: 'a', status: 'CONCLUIDA',
      eventos: [
        { acao: 'STATUS', descricao: 'Todas as tarefas ativas foram aprovadas — demanda concluída automaticamente', createdAt: d('2026-03-01T12:00:00Z') },
        { acao: 'STATUS', descricao: 'Status alterado de "CONCLUIDA" para "EM_ANDAMENTO"', createdAt: d('2026-04-01T12:00:00Z') },
        { acao: 'STATUS', descricao: 'Status alterado de "EM_ANDAMENTO" para "CONCLUIDA"', createdAt: d('2026-05-01T12:00:00Z') },
      ],
    })
    expect(dataDeConclusao(x)).toEqual(d('2026-05-01T12:00:00Z'))
  })
  it('sem evento usa a última atualização; não concluída devolve null', () => {
    expect(dataDeConclusao(demanda({ id: 'b', status: 'CONCLUIDA', updatedAt: d('2026-06-06T12:00:00Z') }))).toEqual(d('2026-06-06T12:00:00Z'))
    expect(dataDeConclusao(demanda({ id: 'c' }))).toBeNull()
  })
})

describe('classificarAcoes', () => {
  const concl = (id: string, em: string) => demanda({
    id, status: 'CONCLUIDA', createdAt: d('2025-11-01T12:00:00Z'),
    eventos: [{ acao: 'STATUS', descricao: 'demanda concluída automaticamente', createdAt: d(em) }],
  })
  it('separa concluídas no ano, em andamento no ano e conta canceladas', () => {
    const lista = [
      concl('c-2026', '2026-08-01T12:00:00Z'),
      concl('c-2025', '2025-12-01T12:00:00Z'),
      demanda({ id: 'and-criada-2026' }),
      demanda({ id: 'and-antiga-movimentada', createdAt: d('2025-03-01T12:00:00Z'), eventos: [{ acao: 'X', descricao: '', createdAt: d('2026-09-01T12:00:00Z') }] }),
      demanda({ id: 'and-antiga-parada', createdAt: d('2025-03-01T12:00:00Z'), eventos: [{ acao: 'X', descricao: '', createdAt: d('2025-09-01T12:00:00Z') }] }),
      demanda({ id: 'and-futura', createdAt: d('2027-02-01T12:00:00Z') }),
      demanda({ id: 'canc', status: 'CANCELADA' }),
    ]
    const r = classificarAcoes(lista, 2026)
    expect(r.concluidas.map(x => x.id)).toEqual(['c-2026'])
    expect(r.emAndamento.map(x => x.id).sort()).toEqual(['and-antiga-movimentada', 'and-criada-2026'])
    expect(r.canceladas.map(x => x.id)).toEqual(['canc'])
  })
})

describe('calcularIndicadoresAno', () => {
  it('conta demandas, atividades, tempo médio, equipes e série mensal', () => {
    const lista = [
      demanda({
        id: 'a', status: 'CONCLUIDA', createdAt: d('2026-01-10T12:00:00Z'),
        eventos: [{ acao: 'STATUS', descricao: 'demanda concluída automaticamente', createdAt: d('2026-01-20T12:00:00Z') }],
        atividades: [
          { status: 'APROVADA', createdAt: d('2026-01-10T12:00:00Z'), dataConclusao: d('2026-01-18T12:00:00Z'), equipe: 'ENGENHARIA' },
          { status: 'CANCELADA', createdAt: d('2026-01-10T12:00:00Z'), dataConclusao: null, equipe: 'ENGENHARIA' },
        ],
      }),
      demanda({ id: 'b', createdAt: d('2026-03-05T12:00:00Z'), atividades: [{ status: 'EM_ANDAMENTO', createdAt: d('2026-03-05T12:00:00Z'), dataConclusao: null, equipe: null }] }),
    ]
    const i = calcularIndicadoresAno(lista, 2026)
    expect(i.demandasAbertas).toBe(2)
    expect(i.demandasConcluidas).toBe(1)
    expect(i.demandasEmAndamento).toBe(1)
    expect(i.atividadesCriadas).toBe(2)
    expect(i.atividadesConcluidas).toBe(1)
    expect(i.tempoMedioConclusaoDias).toBe(10)
    expect(i.porEquipe).toEqual([{ label: 'ENGENHARIA', valor: 1 }])
    expect(i.serieMensal[0]).toEqual({ mes: 'Janeiro', abertas: 1, concluidas: 1 })
    expect(i.serieMensal[2].abertas).toBe(1)
  })
  it('ano sem dados não quebra', () => {
    const i = calcularIndicadoresAno([], 2026)
    expect(i.demandasAbertas).toBe(0)
    expect(i.tempoMedioConclusaoDias).toBeNull()
  })
})

describe('variacaoPercentual', () => {
  it('calcula e trata base zero', () => {
    expect(variacaoPercentual(15, 10)).toBe(50)
    expect(variacaoPercentual(5, 10)).toBe(-50)
    expect(variacaoPercentual(5, 0)).toBeNull()
  })
})

describe('lerCamposJson', () => {
  it('lê JSON puro, com cercas e com texto em volta', () => {
    expect(lerCamposJson('{"a":"um","b":"dois"}', ['a', 'b'])).toEqual({ a: 'um', b: 'dois' })
    expect(lerCamposJson('```json\n{"a":"um"}\n```', ['a'])).toEqual({ a: 'um' })
    expect(lerCamposJson('Segue:\n{"a":"um","z":"x"}\nfim', ['a'])).toEqual({ a: 'um' })
  })
  it('junta listas e rejeita lixo', () => {
    expect(lerCamposJson('{"a":["um","dois"]}', ['a'])).toEqual({ a: 'um dois' })
    expect(lerCamposJson('sem json', ['a'])).toBeNull()
    expect(lerCamposJson('{"a":""}', ['a'])).toBeNull()
    expect(lerCamposJson('{quebrado', ['a'])).toBeNull()
  })
})

describe('imagens', () => {
  it('lê dimensões de PNG', () => {
    const png = Buffer.alloc(33)
    png.writeUInt32BE(0x89504e47, 0)
    png.writeUInt32BE(640, 16)
    png.writeUInt32BE(480, 20)
    expect(dimensoesImagem(png)).toEqual({ largura: 640, altura: 480, tipo: 'png' })
  })
  it('lê dimensões de JPEG (marcador SOF0)', () => {
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x00, 0x04, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01])
    expect(dimensoesImagem(jpg)).toEqual({ largura: 1024, altura: 768, tipo: 'jpg' })
  })
  it('arquivo desconhecido devolve null e o ajuste preserva a proporção', () => {
    expect(dimensoesImagem(Buffer.from('texto qualquer sem imagem'))).toBeNull()
    expect(ajustarImagem(2000, 1000, 400, 300)).toEqual({ largura: 400, altura: 200 })
    expect(ajustarImagem(100, 50, 400, 300)).toEqual({ largura: 100, altura: 50 })
    expect(ajustarImagem(1000, 2000, 400, 300)).toEqual({ largura: 150, altura: 300 })
  })
})

describe('validarAno', () => {
  it('aceita anos plausíveis', () => {
    expect(validarAno('2026', 2026)).toBe(2026)
    expect(validarAno(2027, 2026)).toBe(2027)
    expect(validarAno('1999', 2026)).toBeNull()
    expect(validarAno('2099', 2026)).toBeNull()
    expect(validarAno('abc', 2026)).toBeNull()
  })
})
