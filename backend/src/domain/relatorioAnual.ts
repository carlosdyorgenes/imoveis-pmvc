// Regras do Relatório Anual (C.I. nº 135/2026 - SEPLAG): período do exercício, classificação
// das ações em concluídas / em andamento, indicadores, série mensal e utilitários de imagem e
// de leitura da resposta da IA. Tudo puro (sem banco), para ser testado.

export const STATUS_FINAIS = ['CONCLUIDA', 'CANCELADA']

export interface EventoBase { acao: string; descricao: string; createdAt: Date }
export interface AtividadeBase { status: string; createdAt: Date; dataConclusao: Date | null; equipe: string | null }
export interface DemandaBase {
  id: string
  status: string
  createdAt: Date
  updatedAt: Date
  eventos: EventoBase[]
  atividades: AtividadeBase[]
}

// O exercício vai de 1º/jan 00:00 a 31/dez 23:59 no horário de Brasília (UTC-3, sem horário de verão).
export function intervaloDoAno(ano: number): { inicio: Date; fim: Date } {
  return { inicio: new Date(Date.UTC(ano, 0, 1, 3)), fim: new Date(Date.UTC(ano + 1, 0, 1, 3)) }
}

export function noAno(d: Date | null | undefined, ano: number): boolean {
  if (!d) return false
  const { inicio, fim } = intervaloDoAno(ano)
  return d >= inicio && d < fim
}

export function anoDe(d: Date): number {
  return Number(d.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 4))
}

function mesDe(d: Date): number {
  return Number(d.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(5, 7)) - 1
}

// Quando a demanda foi concluída: o último evento de status que registra a conclusão; se não
// houver (dados antigos), a data da última atualização da demanda.
export function dataDeConclusao(d: DemandaBase): Date | null {
  if (d.status !== 'CONCLUIDA') return null
  const marcas = d.eventos
    .filter(e => e.acao === 'STATUS' && (/para "CONCLUIDA"/.test(e.descricao) || /conclu[ií]da automaticamente/i.test(e.descricao)))
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
  return marcas[0]?.createdAt ?? d.updatedAt
}

export function ultimaMovimentacao(d: DemandaBase): Date {
  return d.eventos.reduce((max, e) => (e.createdAt > max ? e.createdAt : max), d.createdAt)
}

export interface Classificacao {
  concluidas: DemandaBase[]
  emAndamento: DemandaBase[]
  canceladas: DemandaBase[]
}

// Ações Concluídas: concluídas durante o exercício. Em Andamento: iniciadas ou desenvolvidas
// no exercício (criadas ou movimentadas no ano) e ainda em execução. Canceladas só entram na conta.
export function classificarAcoes(demandas: DemandaBase[], ano: number): Classificacao {
  const { fim } = intervaloDoAno(ano)
  const concluidas = demandas.filter(d => noAno(dataDeConclusao(d), ano))
  const emAndamento = demandas.filter(d =>
    !STATUS_FINAIS.includes(d.status) && d.createdAt < fim && (noAno(d.createdAt, ano) || noAno(ultimaMovimentacao(d), ano)))
  const canceladas = demandas.filter(d => d.status === 'CANCELADA' && noAno(d.createdAt, ano))
  concluidas.sort((a, b) => (dataDeConclusao(a)!.getTime() - dataDeConclusao(b)!.getTime()))
  emAndamento.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
  return { concluidas, emAndamento, canceladas }
}

export const MESES = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro']

export interface IndicadoresAno {
  ano: number
  demandasAbertas: number
  demandasConcluidas: number
  demandasEmAndamento: number
  demandasCanceladas: number
  atividadesCriadas: number
  atividadesConcluidas: number
  tempoMedioConclusaoDias: number | null
  porEquipe: { label: string; valor: number }[]
  serieMensal: { mes: string; abertas: number; concluidas: number }[]
}

export function calcularIndicadoresAno(demandas: DemandaBase[], ano: number): IndicadoresAno {
  const { concluidas, emAndamento, canceladas } = classificarAcoes(demandas, ano)
  const abertas = demandas.filter(d => noAno(d.createdAt, ano))

  const atividades = demandas.flatMap(d => d.atividades.filter(a => a.status !== 'CANCELADA'))
  const concluidasNoAno = atividades.filter(a => ['CONCLUIDA', 'APROVADA'].includes(a.status) && noAno(a.dataConclusao, ano))

  const dias = concluidas.map(d => (dataDeConclusao(d)!.getTime() - d.createdAt.getTime()) / 86400000)
  const tempoMedio = dias.length > 0 ? Math.round((dias.reduce((s, x) => s + x, 0) / dias.length) * 10) / 10 : null

  const equipes = new Map<string, number>()
  for (const a of concluidasNoAno) {
    const nome = a.equipe || 'Sem equipe definida'
    equipes.set(nome, (equipes.get(nome) || 0) + 1)
  }

  const serie = MESES.map(mes => ({ mes, abertas: 0, concluidas: 0 }))
  for (const d of abertas) serie[mesDe(d.createdAt)].abertas++
  for (const d of concluidas) serie[mesDe(dataDeConclusao(d)!)].concluidas++

  return {
    ano,
    demandasAbertas: abertas.length,
    demandasConcluidas: concluidas.length,
    demandasEmAndamento: emAndamento.length,
    demandasCanceladas: canceladas.length,
    atividadesCriadas: atividades.filter(a => noAno(a.createdAt, ano)).length,
    atividadesConcluidas: concluidasNoAno.length,
    tempoMedioConclusaoDias: tempoMedio,
    porEquipe: [...equipes.entries()].map(([label, valor]) => ({ label, valor })).sort((a, b) => b.valor - a.valor),
    serieMensal: serie,
  }
}

// Variação percentual entre dois anos, para o texto comparativo. null quando não há base.
export function variacaoPercentual(atual: number, anterior: number): number | null {
  if (anterior === 0) return null
  return Math.round(((atual - anterior) / anterior) * 1000) / 10
}

// ---- Resposta da IA em JSON ----

// A IA devolve JSON, às vezes dentro de cercas ```json. Extrai o objeto e mantém só as chaves esperadas.
export function lerCamposJson(texto: string, chaves: string[]): Record<string, string> | null {
  const limpo = texto.replace(/```(?:json)?/gi, '').trim()
  const ini = limpo.indexOf('{')
  const fim = limpo.lastIndexOf('}')
  if (ini === -1 || fim <= ini) return null
  try {
    const obj = JSON.parse(limpo.slice(ini, fim + 1)) as Record<string, unknown>
    const saida: Record<string, string> = {}
    for (const c of chaves) {
      const v = obj[c]
      if (typeof v === 'string' && v.trim()) saida[c] = v.trim()
      else if (Array.isArray(v) && v.length > 0) saida[c] = v.map(String).join(' ').trim()
    }
    return Object.keys(saida).length > 0 ? saida : null
  } catch {
    return null
  }
}

// ---- Imagens (registros fotográficos) ----

export function dimensoesImagem(buf: Buffer): { largura: number; altura: number; tipo: 'png' | 'jpg' } | null {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { largura: buf.readUInt32BE(16), altura: buf.readUInt32BE(20), tipo: 'png' }
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue }
      const marcador = buf[i + 1]
      if (marcador >= 0xc0 && marcador <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marcador)) {
        return { altura: buf.readUInt16BE(i + 5), largura: buf.readUInt16BE(i + 7), tipo: 'jpg' }
      }
      i += 2 + buf.readUInt16BE(i + 2)
    }
  }
  return null
}

// Cabe a imagem numa caixa máxima mantendo a proporção (e sem ampliar além do tamanho original).
export function ajustarImagem(largura: number, altura: number, maxLargura: number, maxAltura: number): { largura: number; altura: number } {
  if (largura <= 0 || altura <= 0) return { largura: maxLargura, altura: Math.round(maxLargura * 0.75) }
  const escala = Math.min(maxLargura / largura, maxAltura / altura, 1)
  return { largura: Math.round(largura * escala), altura: Math.round(altura * escala) }
}

export function validarAno(valor: unknown, anoAtual: number): number | null {
  const n = Number(valor)
  if (!Number.isInteger(n) || n < 2020 || n > anoAtual + 1) return null
  return n
}
