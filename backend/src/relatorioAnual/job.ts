import fs from 'fs'
import path from 'path'
import { prisma } from '../lib/prisma'
import { AppError } from '../middleware/errorHandler'
import { carregarAnexosParaPrompt } from '../utils/anexos'
import { formatarSecaoAnexos } from '../domain/anexos'
import { ACAO_INFORMACAO, formatarSecaoInformacoes } from '../domain/informacoes'
import {
  DemandaBase, IndicadoresAno, calcularIndicadoresAno, classificarAcoes, dimensoesImagem, intervaloDoAno,
} from '../domain/relatorioAnual'
import { montarTextoDemandaParaRelatorioGeral, mapComConcorrencia } from '../routes/relatorios.routes'
import { CONTEXTO_INSTITUCIONAL } from './contextoInstitucional'
import {
  ChaveNarrativa, PROMPT_ACAO, PROMPT_NARRATIVA, TipoAcao, assinaturaDe, gerarConteudoAcao, gerarNarrativa,
} from './conteudo'

const UPLOADS_DIR = path.join(__dirname, '..', '..', 'uploads', 'documentos')
const MAX_IMAGENS_POR_ACAO = 4
const MAX_BYTES_IMAGEM = 8 * 1024 * 1024
const CHAVES_NARRATIVAS: ChaveNarrativa[] = ['apresentacao_gerencia', 'panorama', 'consideracoes_gerencia', 'apresentacao_coordenacao', 'consideracoes_coordenacao']

export type ConfigAnual = {
  diretoria: string; coordenacao: string; coordenador: string; gerencia: string; gerente: string
  competenciasCoordenacao: string; competenciasGerencia: string; vinculacaoPpa: string
}

export async function obterConfig(): Promise<ConfigAnual> {
  const c = await prisma.relatorioAnualConfig.findUnique({ where: { id: 'unico' } })
    ?? await prisma.relatorioAnualConfig.create({ data: { id: 'unico' } })
  return {
    diretoria: c.diretoria, coordenacao: c.coordenacao, coordenador: c.coordenador, gerencia: c.gerencia, gerente: c.gerente,
    competenciasCoordenacao: c.competenciasCoordenacao, competenciasGerencia: c.competenciasGerencia, vinculacaoPpa: c.vinculacaoPpa,
  }
}

export async function salvarConfig(dados: Partial<ConfigAnual>): Promise<ConfigAnual> {
  const campos: (keyof ConfigAnual)[] = ['diretoria', 'coordenacao', 'coordenador', 'gerencia', 'gerente', 'competenciasCoordenacao', 'competenciasGerencia', 'vinculacaoPpa']
  const data: Record<string, string> = {}
  for (const c of campos) {
    const v = dados[c]
    if (typeof v === 'string') data[c] = v.trim().slice(0, c.startsWith('competencias') || c === 'vinculacaoPpa' ? 4000 : 200)
  }
  await prisma.relatorioAnualConfig.upsert({ where: { id: 'unico' }, create: { id: 'unico', ...data }, update: data })
  return obterConfig()
}

async function carregarBase(): Promise<DemandaBase[]> {
  const demandas = await prisma.demanda.findMany({
    select: {
      id: true, status: true, createdAt: true, updatedAt: true,
      historico: { select: { acao: true, descricao: true, createdAt: true } },
      atividades: { select: { status: true, createdAt: true, dataConclusao: true, equipe: { select: { nome: true } } } },
    },
  })
  return demandas.map(d => ({
    id: d.id, status: d.status, createdAt: d.createdAt, updatedAt: d.updatedAt,
    eventos: d.historico,
    atividades: d.atividades.map(a => ({ status: a.status, createdAt: a.createdAt, dataConclusao: a.dataConclusao, equipe: a.equipe?.nome ?? null })),
  }))
}

type DemandaCompleta = Awaited<ReturnType<typeof carregarCompletas>>[number]

async function carregarCompletas(ids: string[]) {
  return prisma.demanda.findMany({
    where: { id: { in: ids } },
    include: {
      atividades: {
        where: { status: { not: 'CANCELADA' } },
        include: { passos: { orderBy: { ordem: 'asc' } }, pendenciasExternas: true, equipe: { select: { nome: true } } },
        orderBy: { createdAt: 'asc' },
      },
      pendenciasExternas: true,
      historico: { where: { acao: ACAO_INFORMACAO }, orderBy: { createdAt: 'asc' }, select: { descricao: true } },
    },
  })
}

const dataCurta = (d: Date) => d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })

async function montarEntradaAcao(d: DemandaCompleta): Promise<string> {
  const partes = [montarTextoDemandaParaRelatorioGeral(d)]
  if (d.prazo) partes.push(`Prazo cadastrado da demanda: ${dataCurta(d.prazo)}`)
  const infos = formatarSecaoInformacoes(d.historico.map(h => h.descricao))
  if (infos) partes.push(infos)
  const anexos = formatarSecaoAnexos(await carregarAnexosParaPrompt(d.id))
  if (anexos) partes.push(anexos)
  return partes.join('\n\n')
}

function linhasIndicadores(i: IndicadoresAno): string {
  return [
    `Demandas abertas no ano: ${i.demandasAbertas}`,
    `Demandas concluídas no ano: ${i.demandasConcluidas}`,
    `Demandas em andamento (iniciadas ou desenvolvidas no ano): ${i.demandasEmAndamento}`,
    `Demandas canceladas (abertas no ano): ${i.demandasCanceladas}`,
    `Atividades criadas no ano: ${i.atividadesCriadas}`,
    `Atividades concluídas no ano: ${i.atividadesConcluidas}`,
    `Tempo médio de conclusão das demandas concluídas: ${i.tempoMedioConclusaoDias !== null ? `${i.tempoMedioConclusaoDias} dias` : 'sem demandas concluídas'}`,
    `Atividades concluídas por equipe: ${i.porEquipe.length > 0 ? i.porEquipe.map(e => `${e.label} (${e.valor})`).join('; ') : 'nenhuma'}`,
  ].join('\n')
}

interface ContextoNarrativas {
  ano: number
  config: ConfigAnual
  atual: IndicadoresAno
  anterior: IndicadoresAno
  concluidas: DemandaCompleta[]
  emAndamento: DemandaCompleta[]
}

function entradaNarrativa(chave: ChaveNarrativa, c: ContextoNarrativas): string {
  const agora = new Date()
  const pendenciasAbertas = c.emAndamento.reduce((s, d) => s + d.pendenciasExternas.filter(p => p.status !== 'RESPONDIDA').length, 0)
  const atrasadas = c.emAndamento.filter(d => d.prazo && d.prazo < agora).length
  const assuntos = (lista: DemandaCompleta[]) => lista.slice(0, 40).map(d => `- ${d.assunto}`).join('\n') || '- (nenhuma)'
  const base = [
    `Coordenação: ${c.config.coordenacao}`,
    `Gerência: ${c.config.gerencia}`,
    `Exercício: ${c.ano}`,
    '',
    `INDICADORES DE ${c.ano}:`, linhasIndicadores(c.atual),
    '',
    `INDICADORES DE ${c.ano - 1} (exercício anterior):`, linhasIndicadores(c.anterior),
    '',
    CONTEXTO_INSTITUCIONAL,
  ].join('\n')

  switch (chave) {
    case 'apresentacao_gerencia':
      return `${base}\n\nTEXTO DE COMPETÊNCIAS DA GERÊNCIA (informado pela Gerência):\n${c.config.competenciasGerencia || '(vazio)'}\n\nASSUNTOS DAS AÇÕES DO EXERCÍCIO:\n${assuntos([...c.concluidas, ...c.emAndamento])}`
    case 'panorama':
      return `${base}\n\nVINCULAÇÃO AO PPA 2026-2029 (informada pela Gerência):\n${c.config.vinculacaoPpa || '(não informada)'}`
    case 'consideracoes_gerencia':
      return `${base}\n\nAÇÕES CONCLUÍDAS:\n${assuntos(c.concluidas)}\n\nAÇÕES EM ANDAMENTO:\n${assuntos(c.emAndamento)}\n\nPendências externas em aberto nas ações em andamento: ${pendenciasAbertas}\nAções em andamento com prazo vencido: ${atrasadas}`
    case 'apresentacao_coordenacao':
      return `${base}\n\nTEXTO DE COMPETÊNCIAS DA COORDENAÇÃO (informado pela Coordenação):\n${c.config.competenciasCoordenacao || '(vazio)'}\n\nASSUNTOS DAS AÇÕES DO EXERCÍCIO (conjunto das Gerências):\n${assuntos([...c.concluidas, ...c.emAndamento])}`
    case 'consideracoes_coordenacao':
      return `${base}\n\nAÇÕES CONCLUÍDAS:\n${assuntos(c.concluidas)}\n\nAÇÕES EM ANDAMENTO:\n${assuntos(c.emAndamento)}\n\nPendências externas em aberto nas ações em andamento: ${pendenciasAbertas}\nAções em andamento com prazo vencido: ${atrasadas}`
  }
}

// ---- Preparo em segundo plano ----

export interface EstadoPreparo {
  ano: number
  estado: 'EM_ANDAMENTO' | 'CONCLUIDO' | 'ERRO'
  total: number
  feito: number
  etapa: string
  erro?: string
  iniciadoEm: Date
  finalizadoEm?: Date
}

const preparos = new Map<number, EstadoPreparo>()
export const estadoDoPreparo = (ano: number) => preparos.get(ano) ?? null
export const preparoEmExecucao = () => [...preparos.values()].some(p => p.estado === 'EM_ANDAMENTO')

export function iniciarPreparo(ano: number): EstadoPreparo {
  const atual = preparos.get(ano)
  if (atual?.estado === 'EM_ANDAMENTO') return atual
  const estado: EstadoPreparo = { ano, estado: 'EM_ANDAMENTO', total: 0, feito: 0, etapa: 'Carregando dados', iniciadoEm: new Date() }
  preparos.set(ano, estado)
  executarPreparo(ano, estado).catch(e => {
    console.error('[relatorio-anual] falha no preparo', e)
    estado.estado = 'ERRO'
    estado.erro = e instanceof Error ? e.message : 'erro inesperado'
    estado.finalizadoEm = new Date()
  })
  return estado
}

async function executarPreparo(ano: number, estado: EstadoPreparo) {
  const config = await obterConfig()
  const base = await carregarBase()
  const cls = classificarAcoes(base, ano)
  const atual = calcularIndicadoresAno(base, ano)
  const anterior = calcularIndicadoresAno(base, ano - 1)

  const ids = [...cls.concluidas, ...cls.emAndamento].map(d => d.id)
  const completas = ids.length > 0 ? await carregarCompletas(ids) : []
  const porId = new Map(completas.map(d => [d.id, d]))
  const concluidas = cls.concluidas.map(d => porId.get(d.id)!).filter(Boolean)
  const emAndamento = cls.emAndamento.map(d => porId.get(d.id)!).filter(Boolean)

  const acoes: { demanda: DemandaCompleta; tipo: TipoAcao }[] = [
    ...concluidas.map(demanda => ({ demanda, tipo: 'CONCLUIDA' as const })),
    ...emAndamento.map(demanda => ({ demanda, tipo: 'ANDAMENTO' as const })),
  ]
  estado.total = acoes.length + CHAVES_NARRATIVAS.length
  estado.etapa = 'Analisando as ações do exercício'

  let falhas = 0
  let primeiroErro = ''
  const registrarFalha = (e: unknown) => {
    falhas++
    if (!primeiroErro) primeiroErro = e instanceof AppError || e instanceof Error ? e.message : 'erro inesperado'
  }

  await mapComConcorrencia(acoes, 3, async ({ demanda, tipo }) => {
    try {
      const entrada = await montarEntradaAcao(demanda)
      const assinatura = assinaturaDe(PROMPT_ACAO[tipo](ano), entrada)
      const chave = `ACAO:${demanda.id}`
      const existente = await prisma.relatorioAnualItem.findUnique({ where: { ano_chave: { ano, chave } } })
      if (!existente || existente.assinatura !== assinatura) {
        const conteudo = await gerarConteudoAcao(tipo, ano, entrada)
        await prisma.relatorioAnualItem.upsert({
          where: { ano_chave: { ano, chave } },
          create: { ano, chave, assinatura, conteudo: JSON.stringify(conteudo.campos), provedor: conteudo.provedor },
          update: { assinatura, conteudo: JSON.stringify(conteudo.campos), provedor: conteudo.provedor },
        })
      }
    } catch (e) {
      registrarFalha(e)
    } finally {
      estado.feito++
    }
  })

  estado.etapa = 'Redigindo apresentação, panorama e considerações finais'
  const ctx: ContextoNarrativas = { ano, config, atual, anterior, concluidas, emAndamento }
  for (const chaveNarrativa of CHAVES_NARRATIVAS) {
    try {
      const entrada = entradaNarrativa(chaveNarrativa, ctx)
      const assinatura = assinaturaDe(PROMPT_NARRATIVA[chaveNarrativa](ano), entrada)
      const chave = `TEXTO:${chaveNarrativa}`
      const existente = await prisma.relatorioAnualItem.findUnique({ where: { ano_chave: { ano, chave } } })
      if (!existente || existente.assinatura !== assinatura) {
        const r = await gerarNarrativa(chaveNarrativa, ano, entrada)
        await prisma.relatorioAnualItem.upsert({
          where: { ano_chave: { ano, chave } },
          create: { ano, chave, assinatura, conteudo: r.texto, provedor: r.provedor },
          update: { assinatura, conteudo: r.texto, provedor: r.provedor },
        })
      }
    } catch (e) {
      registrarFalha(e)
    } finally {
      estado.feito++
    }
  }

  estado.finalizadoEm = new Date()
  if (falhas > 0) {
    estado.estado = 'ERRO'
    estado.erro = `${falhas} item(ns) não puderam ser gerados pela IA (${primeiroErro}). Tente novamente: o que já foi gerado fica salvo.`
  } else {
    estado.estado = 'CONCLUIDO'
    estado.etapa = 'Concluído'
  }
}

// ---- Dados para o Word ----

export interface ImagemAcao { dados: Buffer; tipo: 'png' | 'jpg'; largura: number; altura: number; legenda: string }
export interface AcaoWord {
  gepNumero: string
  gepAno: string
  assunto: string
  campos: Record<string, string>
  imagens: ImagemAcao[]
}
export interface DadosWord {
  ano: number
  config: ConfigAnual
  atual: IndicadoresAno
  anterior: IndicadoresAno
  concluidas: AcaoWord[]
  emAndamento: AcaoWord[]
  narrativas: Record<ChaveNarrativa, string>
  inicioAno: Date
}

async function imagensPorDemanda(ids: string[]): Promise<Map<string, ImagemAcao[]>> {
  const docs = ids.length === 0 ? [] : await prisma.documentoAtividade.findMany({
    where: { arquivoPath: { not: null }, arquivoMime: { startsWith: 'image/' }, atividade: { demandaId: { in: ids } } },
    select: { nome: true, arquivoPath: true, atividade: { select: { demandaId: true, titulo: true } } },
    orderBy: { createdAt: 'asc' },
  })
  const mapa = new Map<string, ImagemAcao[]>()
  for (const d of docs) {
    const lista = mapa.get(d.atividade.demandaId) ?? []
    if (lista.length >= MAX_IMAGENS_POR_ACAO || !d.arquivoPath) continue
    const caminho = path.join(UPLOADS_DIR, d.arquivoPath)
    try {
      if (!fs.existsSync(caminho) || fs.statSync(caminho).size > MAX_BYTES_IMAGEM) continue
      const dados = fs.readFileSync(caminho)
      const dim = dimensoesImagem(dados)
      if (!dim) continue
      lista.push({ dados, tipo: dim.tipo, largura: dim.largura, altura: dim.altura, legenda: `Registro anexado à atividade "${d.atividade.titulo}": ${d.nome}.` })
      mapa.set(d.atividade.demandaId, lista)
    } catch {
      // Imagem ilegível é simplesmente ignorada.
    }
  }
  return mapa
}

export async function carregarDadosWord(ano: number): Promise<DadosWord> {
  const config = await obterConfig()
  const base = await carregarBase()
  const cls = classificarAcoes(base, ano)
  const atual = calcularIndicadoresAno(base, ano)
  const anterior = calcularIndicadoresAno(base, ano - 1)

  const todas = [...cls.concluidas, ...cls.emAndamento]
  const [completas, itens, imagens] = await Promise.all([
    todas.length > 0 ? carregarCompletas(todas.map(d => d.id)) : Promise.resolve([]),
    prisma.relatorioAnualItem.findMany({ where: { ano } }),
    imagensPorDemanda(todas.map(d => d.id)),
  ])
  const porId = new Map(completas.map(d => [d.id, d]))
  const conteudoPorChave = new Map(itens.map(i => [i.chave, i.conteudo]))

  const faltando: string[] = []
  const montar = (lista: DemandaBase[]): AcaoWord[] => lista.flatMap(b => {
    const d = porId.get(b.id)
    const bruto = conteudoPorChave.get(`ACAO:${b.id}`)
    if (!d || !bruto) { faltando.push(b.id); return [] }
    return [{ gepNumero: d.gepNumero, gepAno: d.gepAno, assunto: d.assunto, campos: JSON.parse(bruto) as Record<string, string>, imagens: imagens.get(b.id) ?? [] }]
  })
  const concluidas = montar(cls.concluidas)
  const emAndamento = montar(cls.emAndamento)

  const narrativas = {} as Record<ChaveNarrativa, string>
  for (const k of CHAVES_NARRATIVAS) {
    const t = conteudoPorChave.get(`TEXTO:${k}`)
    if (!t) faltando.push(k)
    else narrativas[k] = t
  }
  if (faltando.length > 0) {
    throw new AppError('O conteúdo deste relatório ainda não foi preparado. Gere o relatório novamente (a etapa de análise precisa terminar antes do download).', 409)
  }
  return { ano, config, atual, anterior, concluidas, emAndamento, narrativas, inicioAno: intervaloDoAno(ano).inicio }
}

