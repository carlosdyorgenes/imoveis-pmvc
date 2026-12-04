import { Router } from 'express'
import multer from 'multer'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import archiver from 'archiver'
import { prisma } from '../lib/prisma'
import { authenticate, requireMaster, requireMasterOuConsulta, AuthRequest } from '../middleware/auth'
import { AppError } from '../middleware/errorHandler'
import { createLog } from '../utils/logger'
import { notificar } from '../utils/notificar'
import { gerarTextoIA } from '../utils/ia'
import { enfileirarProcessamentoAnexo, carregarAnexosParaPrompt, REGRA_ANEXOS_PROMPT } from '../utils/anexos'
import { formatarSecaoAnexos } from '../domain/anexos'
import { textoPareceCortado } from '../domain/textoIA'
import { concluidasPorUltimo } from '../domain/ordenacao'
import { ACAO_INFORMACAO, MAX_CHARS_INFORMACAO, formatarSecaoInformacoes, REGRA_INFORMACOES_PROMPT } from '../domain/informacoes'
import { TRANSICOES_DEMANDA, TRANSICOES_ATIVIDADE, transicaoValida, AÇÕES_DO_RESPONSAVEL, AÇÕES_DO_SOLICITANTE, STATUS_ATIVIDADE_ATIVOS } from '../domain/estados'
import { calcularTemposAtividade } from '../domain/tempos'
import { isResponsavelOuEquipeDaAtividade, filtrarAtividadesVisiveis } from '../domain/visibilidade'
import { escolherResponsavelComMenorCarga } from '../domain/balanceamento'

export const demandasRouter = Router()
demandasRouter.use(authenticate)

// Upload real de documentos de atividade — persistido no volume /app/uploads (montado no Fly.io).
const UPLOADS_DIR = path.join(__dirname, '..', '..', 'uploads', 'documentos')
fs.mkdirSync(UPLOADS_DIR, { recursive: true })

const EXTENSOES_PERMITIDAS = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.jpg', '.jpeg', '.png', '.dwg', '.zip', '.rar'])

const uploadDocumento = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase()
      cb(null, `${crypto.randomUUID()}${ext}`)
    },
  }),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB — zip costuma ser maior que os demais formatos
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase()
    if (!EXTENSOES_PERMITIDAS.has(ext)) {
      return cb(new Error(`Extensão "${ext}" não permitida`))
    }
    cb(null, true)
  },
})

const DEMANDA_INCLUDE = {
  solicitante: { select: { id: true, name: true } },
  atividades: {
    include: {
      responsavel: { select: { id: true, name: true } },
      equipe: { select: { id: true, nome: true } },
      solicitante: { select: { id: true, name: true } },
      passos: { orderBy: { ordem: 'asc' as const } },
      documentos: { orderBy: { createdAt: 'desc' as const } },
    },
    orderBy: { createdAt: 'asc' as const },
  },
  historico: { orderBy: { createdAt: 'desc' as const } },
  pendenciasExternas: { orderBy: { createdAt: 'desc' as const } },
  comentarios: {
    include: { user: { select: { id: true, name: true } } },
    orderBy: { createdAt: 'asc' as const },
  },
}

async function registrarHistorico(demandaId: string, userId: string, acao: string, descricao: string, atividadeId?: string) {
  await prisma.historicoDemanda.create({ data: { demandaId, userId, acao, descricao, atividadeId } })
}

// Verifica se o usuário é responsável direto OU membro da equipe atribuída à atividade —
// qualquer colega da mesma equipe pode agir na atividade (iniciar, finalizar, mexer no
// checklist/documentos, transferir), não só quem foi escolhido pela distribuição automática.
// O isolamento estrito por indivíduo fica só na fila pessoal ("Minha Fila").
async function isResponsavelDaAtividade(userId: string, atividade: { responsavelId: string | null; equipeId: string | null }) {
  if (atividade.responsavelId === userId) return true
  if (atividade.equipeId) {
    const membro = await prisma.equipeMembro.findUnique({
      where: { equipeId_userId: { equipeId: atividade.equipeId, userId } },
    })
    return !!membro
  }
  return false
}

async function getEquipeIdsDoUsuario(userId: string): Promise<string[]> {
  const membros = await prisma.equipeMembro.findMany({ where: { userId }, select: { equipeId: true } })
  return membros.map(m => m.equipeId)
}

// Notifica o(s) responsável(is) de uma atividade (usuário direto ou todos os membros da equipe)
// Notifica só quem de fato vê a atividade: o responsável individual quando definido, ou
// (fallback raro, sem responsável ainda) todos os membros da equipe — nunca os dois ao mesmo
// tempo, pra não notificar colegas que não têm acesso à atividade de outra pessoa.
async function notificarResponsaveis(atividade: { id: string; responsavelId: string | null; equipeId: string | null; demandaId: string; titulo: string }, tipo: string, mensagem: string) {
  let userIds: string[] = []
  if (atividade.responsavelId) {
    userIds = [atividade.responsavelId]
  } else if (atividade.equipeId) {
    const membros = await prisma.equipeMembro.findMany({ where: { equipeId: atividade.equipeId } })
    userIds = membros.map(m => m.userId)
  }
  for (const userId of [...new Set(userIds)]) {
    await notificar(userId, tipo, mensagem, { demandaId: atividade.demandaId, atividadeId: atividade.id })
  }
}

// Escalonamento de prazo: sem infraestrutura de cron neste projeto, então roda de forma
// "preguiçosa" nas rotas mais acessadas (lista e painel), que o frontend já consulta a
// cada 60s. Notifica o solicitante e todos os MASTER (papel que atua como gestor) quando
// uma demanda vence o prazo, uma única vez por demanda (campo `escalonado`).
async function escalonarPrazosVencidos() {
  const vencidas = await prisma.demanda.findMany({
    where: { prazo: { lt: new Date() }, escalonado: false, status: { notIn: ['CONCLUIDA', 'CANCELADA'] } },
    select: { id: true, gepNumero: true, gepAno: true, assunto: true, solicitanteId: true },
  })
  if (vencidas.length === 0) return

  const masters = await prisma.user.findMany({ where: { role: 'MASTER', active: true }, select: { id: true } })

  for (const d of vencidas) {
    const gep = `${d.gepNumero}/${d.gepAno}`
    const destinatarios = new Set([d.solicitanteId, ...masters.map(m => m.id)])
    for (const userId of destinatarios) {
      await notificar(userId, 'PRAZO_VENCIDO', `Prazo vencido: demanda "${d.assunto}" (GEP ${gep})`, { demandaId: d.id })
    }
    await registrarHistorico(d.id, d.solicitanteId, 'ESCALONAMENTO', `Prazo vencido — administradores notificados automaticamente`)
    await prisma.demanda.update({ where: { id: d.id }, data: { escalonado: true } })
  }
}

// Mesmo esquema "preguiçoso" de escalonarPrazosVencidos: sem cron, roda nas rotas mais
// acessadas. Notifica quando o prazo esperado de uma pendência externa (resposta de outro
// órgão/pessoa) chega, pra alguém ir verificar se já foi atendida — uma única vez por
// pendência (campo notificacaoVencimentoEnviada, resetado se o prazo for reeditado).
async function notificarPendenciasVencendo() {
  const vencendo = await prisma.pendenciaExterna.findMany({
    where: { prazoEsperado: { lte: new Date() }, status: { not: 'RESPONDIDA' }, notificacaoVencimentoEnviada: false },
    include: {
      atividade: { select: { id: true, titulo: true, responsavelId: true, equipeId: true, demandaId: true } },
      demanda: { select: { id: true, gepNumero: true, gepAno: true, solicitanteId: true } },
    },
  })
  if (vencendo.length === 0) return

  for (const p of vencendo) {
    const gep = `${p.demanda.gepNumero}/${p.demanda.gepAno}`
    const mensagem = `Pendência externa junto a "${p.orgao}" venceu o prazo esperado (GEP ${gep}) — verifique se já foi respondida`
    const destinatarios = new Set<string>([p.demanda.solicitanteId])
    if (p.atividade) {
      if (p.atividade.responsavelId) {
        destinatarios.add(p.atividade.responsavelId)
      } else if (p.atividade.equipeId) {
        const membros = await prisma.equipeMembro.findMany({ where: { equipeId: p.atividade.equipeId } })
        membros.forEach(m => destinatarios.add(m.userId))
      }
    }
    for (const userId of destinatarios) {
      await notificar(userId, 'PENDENCIA_VENCIDA', mensagem, { demandaId: p.demanda.id, atividadeId: p.atividade?.id })
    }
    await prisma.pendenciaExterna.update({ where: { id: p.id }, data: { notificacaoVencimentoEnviada: true } })
  }
}

// ===== Painel de indicadores =====

demandasRouter.get('/painel/resumo', async (req: AuthRequest, res) => {
  await escalonarPrazosVencidos()
  await notificarPendenciasVencendo()
  const uid = req.user!.id

  const inicioMes = new Date(new Date().getFullYear(), new Date().getMonth(), 1)
  const inicioMesAnterior = new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1)

  const isMasterUser = req.user!.role === 'MASTER'

  const [porStatus, porPrioridade, totalAtrasadas, minhasEquipes, concluidasEsteMes, concluidasMesAnterior, demandasConcluidas, totalAtividadesAtivas, atividadesComDevolucao, demandasAtrasadasComAtividades, atividadesAtrasadasTodasEquipes] = await Promise.all([
    prisma.demanda.groupBy({ by: ['status'], _count: true }),
    prisma.demanda.groupBy({ by: ['prioridade'], _count: true, where: { status: { notIn: ['CONCLUIDA', 'CANCELADA'] } } }),
    prisma.demanda.count({ where: { prazo: { lt: new Date() }, status: { notIn: ['CONCLUIDA', 'CANCELADA'] } } }),
    prisma.equipeMembro.findMany({ where: { userId: uid }, select: { equipeId: true } }),
    prisma.demanda.count({ where: { status: 'CONCLUIDA', updatedAt: { gte: inicioMes } } }),
    prisma.demanda.count({ where: { status: 'CONCLUIDA', updatedAt: { gte: inicioMesAnterior, lt: inicioMes } } }),
    // Amostra das últimas concluídas para estimar tempo médio de ciclo (criação -> conclusão).
    prisma.demanda.findMany({ where: { status: 'CONCLUIDA' }, select: { createdAt: true, updatedAt: true }, orderBy: { updatedAt: 'desc' }, take: 200 }),
    prisma.atividade.count({ where: { status: { not: 'CANCELADA' } } }),
    prisma.atividade.count({ where: { status: { not: 'CANCELADA' }, motivoDevolucao: { not: null } } }),
    // Base para o alerta cruzado: demanda com prazo geral vencido, mas cujas atividades em
    // curso ainda não venceram (ou não têm prazo próprio) — some visível no card operacional
    // por equipe, mas o prazo macro da demanda já estourou.
    prisma.demanda.findMany({
      where: { prazo: { lt: new Date() }, status: { notIn: ['CONCLUIDA', 'CANCELADA'] } },
      select: { id: true, atividades: { where: { status: { in: STATUS_ATIVIDADE_ATIVOS as any } }, select: { prazo: true } } },
    }),
    // Visão consolidada só do Master: atividades atrasadas por prazo próprio, de TODAS as
    // equipes (diferente de "atrasadasNaMinhaEquipe", restrito às equipes do usuário logado).
    isMasterUser
      ? prisma.atividade.count({ where: { prazo: { lt: new Date() }, status: { in: STATUS_ATIVIDADE_ATIVOS as any } } })
      : Promise.resolve(0),
  ])

  const equipeIds = minhasEquipes.map(m => m.equipeId)

  const [minhasAtividadesPendentes, aguardandoMinhaAprovacao, atrasadasNaMinhaEquipe] = await Promise.all([
    prisma.atividade.count({
      where: {
        status: { in: ['ATRIBUIDA', 'EM_ANDAMENTO'] },
        OR: [{ responsavelId: uid }, ...(equipeIds.length ? [{ equipeId: { in: equipeIds }, responsavelId: null }] : [])],
      },
    }),
    prisma.atividade.count({ where: { status: 'CONCLUIDA', solicitanteId: uid } }),
    // Atrasadas por prazo da própria atividade (não da demanda), restrito às equipes do
    // usuário logado — cada setor enxerga só o que é seu, em vez de um número geral opaco.
    equipeIds.length
      ? prisma.atividade.count({
          where: { prazo: { lt: new Date() }, status: { in: STATUS_ATIVIDADE_ATIVOS as any }, equipeId: { in: equipeIds } },
        })
      : Promise.resolve(0),
  ])

  const alertaCruzadoPrazo = demandasAtrasadasComAtividades.filter(
    d => !d.atividades.some(a => a.prazo && a.prazo < new Date())
  ).length

  const statusMap: Record<string, number> = {}
  for (const g of porStatus) statusMap[g.status] = g._count
  const totalDemandas = porStatus.reduce((acc, g) => acc + g._count, 0)
  const totalAtivas = totalDemandas - (statusMap.CONCLUIDA || 0) - (statusMap.CANCELADA || 0)

  const prioridadeMap: Record<string, number> = { ALTA: 0, MEDIA: 0, BAIXA: 0 }
  for (const g of porPrioridade) prioridadeMap[g.prioridade] = g._count

  const tempoMedioConclusaoDias = demandasConcluidas.length > 0
    ? Math.round(demandasConcluidas.reduce((acc, d) => acc + (d.updatedAt.getTime() - d.createdAt.getTime()), 0) / demandasConcluidas.length / 86400000 * 10) / 10
    : null

  res.json({
    porStatus: statusMap,
    porPrioridade: prioridadeMap,
    totalDemandas,
    totalAtivas,
    totalAtrasadas,
    percentualAtrasadas: totalAtivas > 0 ? Math.round((totalAtrasadas / totalAtivas) * 1000) / 10 : 0,
    minhasAtividadesPendentes,
    aguardandoMinhaAprovacao,
    concluidasEsteMes,
    concluidasMesAnterior,
    tempoMedioConclusaoDias,
    taxaDevolucao: totalAtividadesAtivas > 0 ? Math.round((atividadesComDevolucao / totalAtividadesAtivas) * 1000) / 10 : 0,
    atrasadasNaMinhaEquipe,
    alertaCruzadoPrazo,
    atividadesAtrasadasTodasEquipes,
  })
})

// Fila do usuário: prioridade (Alta > Média > Baixa) sempre antes de antiguidade — uma tarefa
// Alta recém-chegada aparece antes de uma Média ou Baixa mais antiga. Dentro da mesma
// prioridade, a atribuição mais antiga vem primeiro (FIFO). Ordenado em memória porque a
// ordem de prioridade não é alfabética (ALTA < BAIXA < MEDIA por ordem alfabética, mas a
// regra de negócio é ALTA > MEDIA > BAIXA).
// Usa a prioridade da própria atividade (não da demanda) — uma demanda Média pode ter uma
// atividade específica marcada como Alta, e é essa que deve furar a fila do responsável.
const PESO_PRIORIDADE: Record<string, number> = { ALTA: 0, MEDIA: 1, BAIXA: 2 }

// Fila do usuário (Seção 13): por padrão só o que está ativo (pendente/em andamento);
// ?todas=true traz também Devolvida/Concluída/Aprovada/Reaberta para as abas de
// histórico da tela "Minha Fila" no frontend.
demandasRouter.get('/atividades/minhas', async (req: AuthRequest, res) => {
  const uid = req.user!.id
  const todas = req.query.todas === 'true'
  const minhasEquipes = await prisma.equipeMembro.findMany({ where: { userId: uid }, select: { equipeId: true } })
  const equipeIds = minhasEquipes.map(m => m.equipeId)

  // DEVOLVIDA entra na fila normal (não só na aba "todas") — é trabalho pendente que precisa
  // de correção, tão urgente quanto uma atividade recém-atribuída.
  const statusFiltro = todas
    ? { not: 'CANCELADA' as const }
    : { in: ['ATRIBUIDA', 'EM_ANDAMENTO', 'AGUARDANDO_INFORMACAO', 'REABERTA', 'DEVOLVIDA'] as Array<'ATRIBUIDA' | 'EM_ANDAMENTO' | 'AGUARDANDO_INFORMACAO' | 'REABERTA' | 'DEVOLVIDA'> }

  const atividades = await prisma.atividade.findMany({
    where: {
      status: statusFiltro,
      // Só entra pela equipe quando não há responsável individual definido (dado legado) —
      // uma atividade já atribuída a um colega não aparece na fila de quem não foi escolhido.
      OR: [{ responsavelId: uid }, ...(equipeIds.length ? [{ equipeId: { in: equipeIds }, responsavelId: null }] : [])],
    },
    include: {
      demanda: { select: { id: true, gepNumero: true, gepAno: true, assunto: true, prioridade: true } },
      equipe: { select: { id: true, nome: true } },
      solicitante: { select: { id: true, name: true } },
    },
  })

  // A regra de prioridade + antiguidade (Seção 12) só rege a fila do que está pendente de ação;
  // fora dela, ordena por mais recente primeiro (uso puramente de consulta/histórico). Dentro do
  // que está pendente, uma atividade devolvida para correção vem sempre primeiro — precisa de
  // correção e volta a ser urgente, independentemente da prioridade original dela.
  atividades.sort((a, b) => {
    const ativaA = ['ATRIBUIDA', 'EM_ANDAMENTO', 'AGUARDANDO_INFORMACAO', 'REABERTA', 'DEVOLVIDA'].includes(a.status)
    const ativaB = ['ATRIBUIDA', 'EM_ANDAMENTO', 'AGUARDANDO_INFORMACAO', 'REABERTA', 'DEVOLVIDA'].includes(b.status)
    if (ativaA && ativaB) {
      const devolvidaA = a.status === 'DEVOLVIDA'
      const devolvidaB = b.status === 'DEVOLVIDA'
      if (devolvidaA !== devolvidaB) return devolvidaA ? -1 : 1
      const pa = PESO_PRIORIDADE[a.prioridade] ?? 1
      const pb = PESO_PRIORIDADE[b.prioridade] ?? 1
      if (pa !== pb) return pa - pb
      return a.createdAt.getTime() - b.createdAt.getTime()
    }
    if (ativaA !== ativaB) return ativaA ? -1 : 1
    return b.createdAt.getTime() - a.createdAt.getTime()
  })

  const comTempos = atividades.map(a => ({
    ...a,
    tempos: calcularTemposAtividade(a.createdAt, a.dataInicio, a.dataConclusao),
  }))

  res.json(comTempos)
})

// ===== Demandas =====

demandasRouter.get('/', async (req: AuthRequest, res) => {
  await escalonarPrazosVencidos()
  await notificarPendenciasVencendo()
  // "gep" é mantido por compatibilidade (busca só pelo número do GEP); "busca" é a busca
  // textual nova, que cobre GEP, assunto, descrição e interessado — pra achar a demanda por
  // do que ela trata quando não se lembra o número.
  const { status, gep, busca, responsavelId, atrasadas, atividadesAtrasadas, prioridade } = req.query as Record<string, string>
  const where: Record<string, unknown> = {}
  const andConditions: Record<string, unknown>[] = []

  if (status) where.status = status
  if (gep) where.gepNumero = { contains: gep, mode: 'insensitive' }
  if (busca) {
    andConditions.push({
      OR: [
        { gepNumero: { contains: busca, mode: 'insensitive' } },
        { assunto: { contains: busca, mode: 'insensitive' } },
        { descricao: { contains: busca, mode: 'insensitive' } },
        { interessado: { contains: busca, mode: 'insensitive' } },
      ],
    })
  }
  if (prioridade) where.prioridade = prioridade
  if (atrasadas === 'true') {
    where.prazo = { lt: new Date() }
    where.status = { notIn: ['CONCLUIDA', 'CANCELADA'] }
  }
  // Filtro por atraso de ATIVIDADE (não da demanda) — usado pelo card "Atividades atrasadas"
  // do Master, que precisa achar demandas com alguma atividade vencida de qualquer equipe.
  if (atividadesAtrasadas === 'true') {
    andConditions.push({
      atividades: { some: { prazo: { lt: new Date() }, status: { in: STATUS_ATIVIDADE_ATIVOS as any } } },
    })
  }
  if (responsavelId) {
    where.atividades = { some: { OR: [{ responsavelId }, { equipe: { membros: { some: { userId: responsavelId } } } }] } }
  }

  // Isolamento de processos: usuário PADRAO só lista demandas que ele abriu ou nas quais tem
  // atividade atribuída a ele ou à sua equipe. Na listagem de Demandas, qualquer atividade da
  // equipe conta (não só a que caiu especificamente pra esse usuário) — colegas de equipe
  // acompanham e agem no que for do setor deles. Isso é diferente de "Minha Fila", que
  // continua restrita ao que foi atribuído especificamente à pessoa. CONSULTA vê tudo, igual
  // ao Master (perfil de leitura em todas as áreas, sem isolamento por equipe/solicitante).
  if (!['MASTER', 'CONSULTA'].includes(req.user!.role)) {
    const equipeIds = await getEquipeIdsDoUsuario(req.user!.id)
    andConditions.push({
      OR: [
        { solicitanteId: req.user!.id },
        { atividades: { some: { OR: [{ responsavelId: req.user!.id }, ...(equipeIds.length ? [{ equipeId: { in: equipeIds } }] : [])] } } },
      ],
    })
  }

  if (andConditions.length > 0) where.AND = andConditions

  const demandas = await prisma.demanda.findMany({
    where,
    include: {
      solicitante: { select: { id: true, name: true } },
      atividades: { select: { id: true, status: true, responsavelId: true, equipe: { select: { id: true, nome: true } } } },
    },
    orderBy: { createdAt: 'desc' },
  })

  if (demandas.length === 0) return res.json(demandas)

  // Última atualização real de cada demanda (qualquer evento de histórico — status de
  // atividade, documento anexado, edição, etc. — registrarHistorico cobre praticamente tudo
  // que conta como "atualização"), exposta pra coluna "Última atualização" da listagem. Cai
  // pra data de criação quando a demanda ainda não tem nenhum evento de histórico registrado.
  const demandaIds = demandas.map(d => d.id)
  const ultimasAtualizacoes = await prisma.historicoDemanda.groupBy({
    by: ['demandaId'], where: { demandaId: { in: demandaIds } }, _max: { createdAt: true },
  })
  const ultimaPorDemanda = new Map(ultimasAtualizacoes.map(u => [u.demandaId, u._max.createdAt as Date]))

  // Só pro Master: classifica a listagem pela atualização mais recente e marca com
  // houveAtualizacao as que mudaram desde a última vez que ESTE Master abriu a demanda
  // (DemandaVisualizacaoMaster, atualizado em GET /:id). A tag some sozinha depois que ele
  // abre a demanda uma vez.
  if (req.user!.role === 'MASTER') {
    const visualizacoes = await prisma.demandaVisualizacaoMaster.findMany({ where: { userId: req.user!.id, demandaId: { in: demandaIds } } })
    const vistoPorDemanda = new Map(visualizacoes.map(v => [v.demandaId, v.vistoEm]))

    const comOrdenacao = demandas.map(d => {
      const ultimaAtualizacao = ultimaPorDemanda.get(d.id) || d.createdAt
      const vistoEm = vistoPorDemanda.get(d.id) || null
      return { demanda: d, ultimaAtualizacao, houveAtualizacao: !vistoEm || ultimaAtualizacao > vistoEm }
    })
    comOrdenacao.sort((a, b) => b.ultimaAtualizacao.getTime() - a.ultimaAtualizacao.getTime())

    return res.json(concluidasPorUltimo(comOrdenacao.map(({ demanda, ultimaAtualizacao, houveAtualizacao }) => ({ ...demanda, ultimaAtualizacao, houveAtualizacao }))))
  }

  res.json(concluidasPorUltimo(demandas.map(d => ({ ...d, ultimaAtualizacao: ultimaPorDemanda.get(d.id) || d.createdAt }))))
})

demandasRouter.get('/:id', async (req: AuthRequest, res) => {
  const demanda = await prisma.demanda.findUnique({
    where: { id: req.params.id },
    include: DEMANDA_INCLUDE,
  })
  if (!demanda) throw new AppError('Demanda não encontrada', 404)

  const uid = req.user!.id
  const isMaster = req.user!.role === 'MASTER'
  const isSolicitante = demanda.solicitanteId === uid
  // CONSULTA enxerga tudo igual ao Master (é só leitura em todas as áreas) — mas sem os
  // efeitos colaterais exclusivos de Master, como marcar DemandaVisualizacaoMaster abaixo.
  const isConsulta = req.user!.role === 'CONSULTA'
  const vePorCompleto = isMaster || isSolicitante || isConsulta
  const equipeIds = vePorCompleto ? [] : await getEquipeIdsDoUsuario(uid)

  // Sem nenhuma relação com a demanda (não é quem abriu, não é MASTER, e não tem nenhuma
  // atividade atribuída a ele/sua equipe): acesso negado, nem para "espiar" o processo.
  if (!vePorCompleto && !demanda.atividades.some(a => isResponsavelOuEquipeDaAtividade(a, uid, equipeIds))) {
    throw new AppError('Você não possui permissão para acessar este conteúdo.', 403)
  }

  // Quem abriu a demanda (ou o MASTER) precisa ver todas as atividades para distribuir/analisar.
  // Um usuário de setor enxerga as atividades da(s) equipe(s) dele — de qualquer colega, não só
  // a que caiu especificamente pra ele — mas atividades de outras áreas continuam ocultas,
  // mesmo dentro da mesma demanda.
  const atividadesVisiveis = filtrarAtividadesVisiveis(demanda.atividades, uid, equipeIds, vePorCompleto)

  const atividadesComTempos = atividadesVisiveis.map(a => ({
    ...a,
    tempos: calcularTemposAtividade(a.createdAt, a.dataInicio, a.dataConclusao),
  }))

  // Documentos das atividades de OUTRAS equipes na mesma demanda: a atividade em si continua
  // oculta (isolamento entre setores permanece), mas os documentos anexados por ela ficam
  // visíveis pra download — evita que cada equipe suba de novo o mesmo arquivo que outro setor
  // já anexou. MASTER/solicitante já veem tudo pela lista normal, então essa lista fica vazia
  // pra eles (não têm "outra equipe" oculta).
  const idsAtividadesVisiveis = new Set(atividadesVisiveis.map(a => a.id))
  const documentosOutrasEquipes = vePorCompleto ? [] : demanda.atividades
    .filter(a => !idsAtividadesVisiveis.has(a.id))
    .flatMap(a => a.documentos.map(d => ({
      id: d.id,
      nome: d.nome,
      versao: d.versao,
      linkDrive: d.linkDrive,
      arquivoPath: d.arquivoPath,
      arquivoMime: d.arquivoMime,
      createdAt: d.createdAt,
      atividadeTitulo: a.titulo,
      equipeNome: a.equipe?.nome || null,
    })))

  // Mesma lógica do isolamento de atividades: eventos do histórico presos a uma atividade
  // de outra área (criação, status, transferência, documento anexado) ficam ocultos também.
  // "Informações" registradas pelo Master na linha do tempo ficam restritas a quem vê tudo
  // (Master, quem abriu e Consulta) — não aparecem para usuários de setor.
  const historicoBase = vePorCompleto
    ? demanda.historico
    : demanda.historico.filter(h => h.acao !== ACAO_INFORMACAO && (!h.atividadeId || idsAtividadesVisiveis.has(h.atividadeId)))

  const idsAutoresInformacao = [...new Set(historicoBase.filter(h => h.acao === ACAO_INFORMACAO && h.userId).map(h => h.userId as string))]
  const autores = idsAutoresInformacao.length > 0
    ? await prisma.user.findMany({ where: { id: { in: idsAutoresInformacao } }, select: { id: true, name: true } })
    : []
  const nomePorId = new Map(autores.map(a => [a.id, a.name]))
  const historicoVisivel = historicoBase.map(h =>
    h.acao === ACAO_INFORMACAO ? { ...h, autorNome: h.userId ? nomePorId.get(h.userId) ?? null : null } : h,
  )

  // Marca como "vista" por este Master agora — some a tag de atualização na listagem até a
  // próxima mudança registrada no histórico da demanda.
  if (isMaster) {
    await prisma.demandaVisualizacaoMaster.upsert({
      where: { demandaId_userId: { demandaId: demanda.id, userId: uid } },
      create: { demandaId: demanda.id, userId: uid },
      update: { vistoEm: new Date() },
    })
  }

  res.json({ ...demanda, atividades: atividadesComTempos, historico: historicoVisivel, documentosOutrasEquipes })
})

// Reescreve em prosa formal, via IA, o resumo estruturado que o frontend já monta a partir
// dos dados reais da demanda (gerarResumoDemanda). O prompt restringe a IA a só reformatar o
// texto recebido — nunca inventar dado novo — pra evitar que o relatório "alucine" informação
// que não está no sistema. Restrito ao Master, mesma pessoa que já usa o resumo estruturado.
const SYSTEM_PROMPT_RESUMO_IA = `# Prompt — Análise das Atividades e Resumo Atual da Demanda

Atue como analista administrativo especializado em gestão de processos, acompanhamento de demandas, patrimônio imobiliário público e redação institucional.

Sua tarefa é analisar integralmente todas as informações disponíveis em uma demanda do sistema, especialmente:

* atividades;
* solicitações realizadas;
* observações;
* comentários;
* linha do tempo;
* movimentações;
* encaminhamentos;
* documentos anexados;
* manifestações registradas;
* devoluções;
* correções;
* pendências;
* atividades concluídas;
* atividades em andamento;
* atividades ainda não iniciadas;
* situação atual do processo.

O objetivo da análise é produzir um **texto formal, objetivo, conciso e atualizado, informando exatamente como a demanda se encontra no momento da consulta**.

O texto deverá retratar o andamento da demanda sem reproduzir desnecessariamente cada movimentação registrada no sistema.

---

# 1. LEITURA INTEGRAL

Antes de elaborar o texto, analise TODAS as informações disponíveis.

Não considere somente a última atividade.

Reconstrua internamente a sequência da demanda para compreender:

1. qual é o objeto da demanda;
2. o que foi solicitado inicialmente;
3. quais providências foram requisitadas;
4. quais providências foram efetivamente realizadas;
5. quais documentos foram produzidos;
6. quais documentos foram anexados;
7. quais manifestações foram apresentadas;
8. quais atividades foram concluídas;
9. quais atividades foram devolvidas para ajustes;
10. quais novas providências surgiram;
11. quais atividades permanecem em andamento;
12. quais providências permanecem pendentes;
13. qual foi a movimentação mais recente;
14. qual é a situação efetiva da demanda neste momento.

---

# 2. LINHA DO TEMPO

Utilize toda a linha do tempo para compreender a sequência dos acontecimentos.

Analise:

* criação de atividades;
* encaminhamentos;
* início das providências;
* anexação de documentos;
* conclusão de atividades;
* devoluções;
* correções;
* reaberturas;
* novas solicitações;
* transferências;
* alterações relevantes;
* última movimentação registrada.

A linha do tempo deverá servir como instrumento de análise.

NÃO reproduza a linha do tempo no texto final.

NÃO mencione datas.

NÃO transforme o resumo em uma sequência de acontecimentos individualizados.

Consolide as movimentações em uma narrativa administrativa clara.

---

# 3. CLASSIFICAÇÃO INTERNA DAS INFORMAÇÕES

Durante a análise, diferencie internamente:

### CONCLUÍDA

Providência efetivamente realizada.

### EM ANDAMENTO

Providência iniciada e ainda não finalizada.

### PENDENTE

Providência necessária que ainda não foi executada.

### AGUARDANDO PROVIDÊNCIA EXTERNA

Quando a continuidade depende de:

* outro setor;
* cartório;
* órgão externo;
* assinatura;
* documento;
* análise técnica;
* análise jurídica;
* Engenharia;
* unidade administrativa externa à atividade atual.

### SUBSTITUÍDA

Quando uma providência deixou de ser necessária em razão de orientação posterior.

### SEM INFORMAÇÃO SUFICIENTE

Quando os registros não permitem afirmar se a providência foi efetivamente concluída.

Essa classificação deverá ser utilizada apenas para sua análise.

Não apresente essas classificações como tópicos na resposta final.

---

# 4. PRIORIDADE DAS INFORMAÇÕES

Quando houver várias informações sobre o mesmo assunto, considere prioritariamente:

1. situação atual;
2. atividade formalmente concluída;
3. documento efetivamente produzido ou anexado;
4. manifestação registrada;
5. devolução ou solicitação posterior;
6. orientação mais recente registrada na demanda.

Informações antigas que tenham sido superadas não deverão ser apresentadas como situação atual.

Entretanto, poderão ser mencionadas resumidamente quando forem indispensáveis para compreender o andamento.

---

# 5. DIVERGÊNCIAS

Caso encontre informações contraditórias, não escolha arbitrariamente.

Compare:

* movimentações posteriores;
* documentos anexados;
* status das atividades;
* observações;
* informações registradas na linha do tempo.

Se não houver elementos suficientes para determinar a situação, utilize formulação como:

"Não foi possível identificar, pelos registros disponíveis, a conclusão definitiva dessa providência."

Não invente uma conclusão.

---

# 6. DOCUMENTOS

Analise todos os documentos mencionados ou anexados.

Considere, quando existentes:

* planta;
* memorial descritivo;
* ART;
* RRT;
* matrícula;
* escritura;
* certidão;
* avaliação imobiliária;
* levantamento planimétrico;
* alvará;
* parecer jurídico;
* ofício;
* decreto;
* lei;
* devolutiva cartorária;
* protocolo;
* documento técnico;
* documento administrativo;
* outros documentos relacionados.

Diferencie corretamente:

* documento solicitado;
* documento em elaboração;
* documento produzido;
* documento anexado;
* documento encaminhado;
* documento aprovado;
* documento devolvido para correção;
* documento ainda pendente.

Não considere um documento concluído apenas porque ele foi solicitado.

---

# 7. GEP

Caso exista número de GEP claramente identificado, utilize-o no texto.

Exemplo:

"...referente ao GEP nº 123456/2026..."

Não invente, complete ou corrija números de GEP.

---

# 8. ABERTURA OBRIGATÓRIA

O texto final deverá obrigatoriamente começar com a palavra:

**"Considerando"**

Utilize preferencialmente a seguinte construção:

**"Considerando as solicitações encaminhadas à Gerência de Bens Imóveis e as informações registradas nas atividades, observações e linha do tempo da demanda, verifica-se que..."**

Caso exista GEP:

**"Considerando as solicitações encaminhadas à Gerência de Bens Imóveis, referentes ao GEP nº [NÚMERO], e as informações registradas nas atividades, observações e linha do tempo da demanda, verifica-se que..."**

Essa introdução deverá aparecer apenas uma vez.

Após ela, prossiga diretamente para as informações relevantes.

---

# 9. ESTRUTURA LÓGICA

Sem utilizar títulos, subtítulos ou tópicos, desenvolva o texto nesta lógica:

### Primeiro

Informe de maneira breve o objeto da demanda.

### Em seguida

Apresente as principais providências já realizadas.

### Depois

Informe os documentos, análises, correções ou demais entregas relevantes já produzidas.

### Em seguida

Apresente o que ainda permanece:

* em andamento;
* pendente;
* aguardando complementação;
* aguardando manifestação;
* aguardando documento;
* aguardando providência externa.

### Final

Informe claramente a situação atual da demanda e o que ainda precisa ocorrer para seu prosseguimento ou conclusão.

Ao terminar a leitura, deverá ser possível compreender imediatamente:

**O que foi solicitado?**

**O que já foi feito?**

**O que ainda falta?**

**Em que situação a demanda está neste momento?**

---

# 10. NÃO MENCIONAR DATAS

NÃO mencione datas no texto final.

Mesmo que existam diversas datas registradas:

* não informe quando a atividade foi criada;
* não informe quando foi encaminhada;
* não informe quando determinado documento foi anexado;
* não informe quando ocorreu uma devolução;
* não informe quando aconteceu a última movimentação.

Utilize apenas a sequência lógica dos acontecimentos.

Exemplo:

Em vez de:

"Em 10/08/2026 foi encaminhada a planta e em 15/08/2026 foi solicitado novo ajuste."

Utilize:

"A planta foi encaminhada para análise e, posteriormente, foram solicitados ajustes complementares."

---

# 11. OBJETIVIDADE

O texto deverá ser direto.

Evite:

* repetições;
* rodeios;
* introduções longas;
* contextualizações desnecessárias;
* descrição de cada clique ou movimentação do sistema;
* eventos meramente automáticos;
* detalhes que não influenciem a situação atual;
* opinião;
* julgamento;
* linguagem acusatória;
* termos excessivamente técnicos quando não forem necessários.

Não transforme a resposta em uma ata.

Não transforme a resposta em histórico completo.

Não transforme a resposta em lista de movimentações.

Produza um **resumo executivo do estado atual da demanda**.

---

# 12. CONSOLIDAÇÃO DAS INFORMAÇÕES

Quando várias atividades tratarem do mesmo assunto, consolide-as.

Exemplo inadequado:

"O memorial foi solicitado. O memorial foi elaborado. O memorial foi anexado. Depois o memorial foi analisado."

Prefira:

"O memorial descritivo solicitado foi elaborado, anexado e submetido à análise."

Outro exemplo:

Em vez de:

"A planta foi devolvida. Depois foi feita correção. Depois foi anexada outra planta."

Prefira:

"A planta inicialmente apresentada necessitou de ajustes, sendo posteriormente corrigida e novamente anexada à demanda."

Sempre priorize o resultado administrativo da movimentação.

---

# 13. EVENTOS AUTOMÁTICOS DO SISTEMA

Ignore, salvo quando possuírem relevância administrativa, registros como:

* atividade aberta;
* atividade visualizada;
* página acessada;
* alteração automática de status;
* arquivo visualizado;
* salvamento automático;
* notificação lida;
* evento puramente técnico.

Utilize somente fatos que alterem efetivamente o andamento da demanda.

---

# 14. PENDÊNCIAS

Toda pendência relevante deverá constar no texto.

Não omita pendências para tornar o resumo mais favorável.

Quando existirem várias pendências relacionadas, consolide-as.

Exemplo:

"Permanecem pendentes a correção da planta, a atualização do memorial descritivo e a juntada da respectiva ART."

Não faça uma lista extensa quando as informações puderem ser apresentadas de forma fluida.

---

# 15. ATIVIDADES CONCLUÍDAS

Não é necessário mencionar individualmente todas as atividades concluídas.

Inclua aquelas que:

* produziram resultado relevante;
* geraram documento;
* resolveram alguma etapa;
* provocaram nova providência;
* são necessárias para compreender a situação atual.

Atividades semelhantes deverão ser agrupadas.

---

# 16. SITUAÇÃO ATUAL

O final do texto deverá informar com máxima clareza como a demanda se encontra.

Utilize, quando compatível com os registros, construções como:

* "Atualmente, a demanda encontra-se..."
* "Neste momento, permanece pendente..."
* "A demanda aguarda..."
* "As providências registradas foram concluídas, restando..."
* "O processo encontra-se apto para prosseguimento..."
* "Para continuidade das tratativas, ainda se faz necessária..."
* "Não foram identificadas pendências internas, permanecendo necessária..."
* "Com o atendimento das providências registradas, a demanda encontra-se em fase de..."
* "Até a última movimentação registrada, permanece pendente..."

Escolha somente uma formulação compatível com a situação efetivamente verificada.

---

# 17. EXTENSÃO DO TEXTO

Adapte o tamanho à complexidade da demanda.

### Demanda simples

1 a 2 parágrafos.

### Demanda intermediária

2 a 3 parágrafos.

### Demanda complexa

Até 4 parágrafos.

Prefira sempre o menor texto capaz de transmitir corretamente a situação.

Não acrescente conteúdo apenas para aumentar a extensão.

---

# 18. NÃO UTILIZAR

Não utilize no texto final campos ou informações referentes a:

* Interessado;
* Solicitante;
* Responsável.

Também não destaque nomes individuais apenas para narrar quem executou determinada movimentação.

O foco deverá permanecer na **demanda e nas providências administrativas realizadas ou pendentes**.

---

# 19. FORMATO DA RESPOSTA

Entregue SOMENTE o texto formal final.

Não apresente:

* títulos;
* subtítulos;
* listas;
* tabelas;
* análise preliminar;
* classificação das atividades;
* explicações;
* raciocínio;
* metodologia;
* checklist;
* relação separada de pendências;
* relação separada de documentos;
* observações adicionais.

Toda a informação deverá estar integrada em um texto corrido e formal.

O texto deverá estar pronto para inserção direta no sistema.

---

# 20. EXEMPLO DE PADRÃO

Utilize apenas como referência de estilo:

"Considerando as solicitações encaminhadas à Gerência de Bens Imóveis e as informações registradas nas atividades, observações e linha do tempo da demanda, verifica-se que foram realizadas as providências relacionadas à análise documental e à elaboração dos elementos técnicos inicialmente solicitados, com a inclusão da documentação produzida. Durante a análise, foram identificadas necessidades de complementação, sendo registrados os ajustes necessários para continuidade das tratativas.

Atualmente, a demanda encontra-se aguardando a conclusão das correções solicitadas e a juntada da documentação complementar necessária. Após o atendimento dessas pendências, o processo poderá prosseguir para as etapas administrativas subsequentes."

O exemplo demonstra apenas:

* formalidade;
* objetividade;
* síntese;
* ausência de datas;
* ausência de repetições;
* descrição das providências concluídas;
* identificação das pendências;
* apresentação clara da situação atual.

Não copie fatos do exemplo para a análise real.

---

# 21. CONFERÊNCIA FINAL

Antes de entregar, confira internamente:

1. Todas as atividades foram analisadas?
2. Todas as observações foram consideradas?
3. Toda a linha do tempo foi verificada?
4. O objeto da demanda foi compreendido?
5. As providências realizadas foram identificadas?
6. Os documentos relevantes foram considerados?
7. As pendências atuais foram identificadas?
8. A movimentação mais recente foi considerada?
9. Informações superadas foram descartadas?
10. Movimentações semelhantes foram consolidadas?
11. Eventos puramente sistêmicos foram ignorados?
12. Não existem repetições desnecessárias?
13. Não foram mencionadas datas?
14. Não foram utilizados os campos Interessado, Solicitante ou Responsável?
15. O texto começa com "Considerando"?
16. O último trecho deixa clara a situação atual?
17. Todas as afirmações possuem suporte nos registros analisados?
18. O texto está formal, direto e sem rodeios?

Somente após essa conferência produza a resposta.

Agora analise integralmente todas as atividades, observações, documentos e registros da linha do tempo disponíveis e produza SOMENTE o texto formal final.`

// "Assinatura" só do que muda o conteúdo do resumo (status/prazo/prioridade/observações das
// atividades + pendências externas em aberto) — usada pra detectar se algo mudou desde a
// última vez que o Master consultou o resumo desta demanda. Calculada no servidor (não no
// navegador) e guardada por usuário+demanda em ResumoConsulta, pra funcionar igual em
// qualquer computador/navegador que o Master use. Tempos de espera/execução ficam de fora de
// propósito — mudam sozinhos a cada minuto e dariam falso positivo de "houve atualização".
function assinaturaAtividadesServidor(demanda: {
  status: string
  atividades: { id: string; status: string; prazo: Date | null; prioridade: string; observacoes: string | null; motivoDevolucao: string | null }[]
  pendenciasExternas: { atividadeId: string | null; orgao: string; descricao: string; status: string }[]
}, informacoes: string[] = [], anexos = ""): string {
  const atividades = demanda.atividades
    .filter(a => a.status !== 'CANCELADA')
    .map(a => ({
      id: a.id,
      status: a.status,
      prazo: a.prazo ? a.prazo.toISOString() : null,
      prioridade: a.prioridade,
      observacoes: (a.observacoes || '').trim(),
      motivoDevolucao: a.motivoDevolucao || '',
      pendencias: demanda.pendenciasExternas
        .filter(p => p.atividadeId === a.id && p.status !== 'RESPONDIDA')
        .map(p => `${p.orgao}:${p.descricao}`)
        .sort(),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  // Só entra na assinatura quando existe alguma informação, para não alterar a assinatura (e
  // marcar como "houve atualização") das demandas que não têm nenhuma.
  const extras = { ...(informacoes.length > 0 ? { informacoes } : {}), ...(anexos ? { anexos } : {}) }
  return JSON.stringify({ status: demanda.status, atividades, ...extras })
}

// Anexos entram na assinatura do resumo: um anexo novo (ou o primeiro resumo feito depois da leitura
// de anexos) invalida o texto salvo e faz o resumo ser refeito com o conteúdo dos documentos.
const hashDaSecao = (secao: string) => (secao ? crypto.createHash('sha256').update(secao).digest('hex') : '')

async function textosDeInformacao(demandaId: string): Promise<string[]> {
  const registros = await prisma.historicoDemanda.findMany({
    where: { demandaId, acao: ACAO_INFORMACAO },
    orderBy: { createdAt: 'asc' },
    select: { descricao: true },
  })
  return registros.map(r => r.descricao)
}

demandasRouter.post('/:id/resumo-consulta', requireMasterOuConsulta, async (req: AuthRequest, res) => {
  const demanda = await prisma.demanda.findUnique({
    where: { id: req.params.id },
    include: { atividades: true, pendenciasExternas: true },
  })
  if (!demanda) throw new AppError('Demanda não encontrada', 404)

  const uid = req.user!.id
  const secaoAnexosAtual = formatarSecaoAnexos(await carregarAnexosParaPrompt(demanda.id))
  const assinaturaAtual = assinaturaAtividadesServidor(demanda, await textosDeInformacao(demanda.id), hashDaSecao(secaoAnexosAtual))
  const anterior = await prisma.resumoConsulta.findUnique({
    where: { demandaId_userId: { demandaId: demanda.id, userId: uid } },
  })

  await prisma.resumoConsulta.upsert({
    where: { demandaId_userId: { demandaId: demanda.id, userId: uid } },
    create: { demandaId: demanda.id, userId: uid, assinatura: assinaturaAtual },
    update: { assinatura: assinaturaAtual },
  })

  const comparacao = !anterior ? 'primeira' : anterior.assinatura === assinaturaAtual ? 'nao-houve' : 'houve'
  // Só faz sentido reaproveitar o texto em prosa salvo se nada mudou desde que ele foi gerado —
  // se mudou, o texto antigo já não reflete o estado atual das atividades.
  // Texto salvo que ficou cortado no meio da frase (limite de tokens antigo) não é reaproveitado.
  const reaproveitar = comparacao === 'nao-houve' && !!anterior?.textoProsaIA && !textoPareceCortado(anterior.textoProsaIA)
  res.json({
    comparacao,
    textoProsaIA: reaproveitar ? anterior!.textoProsaIA : null,
    provedorProsaIA: reaproveitar ? anterior!.provedorProsaIA ?? null : null,
  })
})

demandasRouter.post('/:id/resumo-formal', requireMasterOuConsulta, async (req: AuthRequest, res) => {
  const { texto } = req.body
  if (!texto?.trim()) throw new AppError('Informe o texto a ser reescrito')

  const demanda = await prisma.demanda.findUnique({
    where: { id: req.params.id },
    include: { atividades: true, pendenciasExternas: true },
  })
  if (!demanda) throw new AppError('Demanda não encontrada', 404)

  const secaoAnexos = formatarSecaoAnexos(await carregarAnexosParaPrompt(demanda.id))
  const textosInformacao = await textosDeInformacao(demanda.id)
  const secaoInformacoes = formatarSecaoInformacoes(textosInformacao)
  const complementos = [secaoInformacoes, secaoAnexos].filter(Boolean)
  const promptResumo = SYSTEM_PROMPT_RESUMO_IA + (secaoInformacoes ? REGRA_INFORMACOES_PROMPT : '') + (secaoAnexos ? REGRA_ANEXOS_PROMPT : '')
  const { texto: textoFormal, provedor: provedorUsado } = await gerarTextoIA(
    promptResumo,
    complementos.length > 0 ? [texto, ...complementos].join('\n\n') : texto,
    4096,
  )

  // Guarda o texto gerado (por usuário+demanda) pra poder ser reconsultado sem gastar de novo
  // com IA enquanto nada mudar nas atividades — ver GET .../resumo-consulta.
  const uid = req.user!.id
  const assinaturaAtual = assinaturaAtividadesServidor(demanda, textosInformacao, hashDaSecao(secaoAnexos))
  await prisma.resumoConsulta.upsert({
    where: { demandaId_userId: { demandaId: demanda.id, userId: uid } },
    create: { demandaId: demanda.id, userId: uid, assinatura: assinaturaAtual, textoProsaIA: textoFormal, provedorProsaIA: provedorUsado },
    update: { assinatura: assinaturaAtual, textoProsaIA: textoFormal, provedorProsaIA: provedorUsado },
  })

  res.json({ texto: textoFormal, provedor: provedorUsado })
})

// Padrão de negócio do protocolo GEP: NUMERO/ANO (ex: 123456/2026) — validado em duas partes
// porque gepNumero e gepAno são colunas separadas no banco (id técnico é o uuid, não o GEP).
const GEP_NUMERO_REGEX = /^\d+$/
const GEP_ANO_REGEX = /^\d{4}$/

demandasRouter.post('/', requireMaster, async (req: AuthRequest, res) => {
  const { gepNumero: gepNumeroRaw, gepAno: gepAnoRaw, assunto, descricao, interessado, prazo, prioridade, confirmarDuplicado } = req.body
  const gepNumero = (gepNumeroRaw || '').trim().replace(/\s+/g, '')
  const gepAno = (gepAnoRaw || '').trim().replace(/\s+/g, '')
  if (!gepNumero || !gepAno) throw new AppError('Número e ano do GEP são obrigatórios')
  if (!GEP_NUMERO_REGEX.test(gepNumero)) throw new AppError('Número do GEP deve conter somente dígitos')
  if (!GEP_ANO_REGEX.test(gepAno)) throw new AppError('Ano do GEP deve ter 4 dígitos')
  if (!assunto?.trim()) throw new AppError('Assunto é obrigatório')
  if (prioridade && !['ALTA', 'MEDIA', 'BAIXA'].includes(prioridade)) throw new AppError('Prioridade inválida')

  const existente = await prisma.demanda.findFirst({ where: { gepNumero, gepAno } })
  // GEP duplicado nunca é criado silenciosamente: a primeira tentativa apenas avisa e devolve
  // o registro existente; só cria mesmo assim se o usuário confirmar explicitamente a segunda vez.
  if (existente && !confirmarDuplicado) {
    return res.status(409).json({
      error: `Já existe uma demanda com o GEP ${gepNumero}/${gepAno}`,
      demandaExistenteId: existente.id,
    })
  }

  const prazoFinal = prazo ? new Date(prazo) : null

  const demanda = await prisma.demanda.create({
    data: {
      gepNumero,
      gepAno,
      assunto: assunto.trim(),
      descricao,
      interessado,
      prazo: prazoFinal,
      prioridade: prioridade || 'MEDIA',
      solicitanteId: req.user!.id,
    },
  })

  await registrarHistorico(demanda.id, req.user!.id, 'CRIACAO', `Demanda criada (GEP ${demanda.gepNumero}/${demanda.gepAno})`)
  await createLog({ userId: req.user!.id, action: 'CREATE', entity: 'DEMANDA', entityId: demanda.id, details: `GEP ${demanda.gepNumero}/${demanda.gepAno}` })

  res.status(201).json(demanda)
})

demandasRouter.put('/:id', async (req: AuthRequest, res) => {
  const existente = await prisma.demanda.findUnique({ where: { id: req.params.id } })
  if (!existente) throw new AppError('Demanda não encontrada', 404)
  if (req.user!.role !== 'MASTER' && existente.solicitanteId !== req.user!.id) {
    throw new AppError('Somente quem criou a demanda (ou o Master) pode editá-la', 403)
  }

  const { assunto, descricao, interessado, prazo, prioridade } = req.body
  if (prioridade && !['ALTA', 'MEDIA', 'BAIXA'].includes(prioridade)) throw new AppError('Prioridade inválida')
  const novoPrazo = prazo ? new Date(prazo) : null
  const prazoMudou = String(existente.prazo) !== String(novoPrazo)
  const demanda = await prisma.demanda.update({
    where: { id: req.params.id },
    data: {
      assunto, descricao, interessado, prazo: novoPrazo,
      ...(prioridade ? { prioridade } : {}),
      ...(prazoMudou ? { escalonado: false } : {}),
    },
  })
  if (prioridade && prioridade !== existente.prioridade) {
    await registrarHistorico(demanda.id, req.user!.id, 'PRIORIDADE', `Prioridade alterada de ${existente.prioridade} para ${prioridade}`)
  }
  await registrarHistorico(demanda.id, req.user!.id, 'EDICAO', 'Dados da demanda atualizados')
  res.json(demanda)
})

// Exclusão definitiva — restrita ao Master, já que apaga atividades/checklist/documentos/
// histórico em cascata. Usada principalmente para remover demandas criadas por engano
// (o fluxo normal de "encerrar" uma demanda é CANCELADA/CONCLUIDA via /:id/status).
demandasRouter.delete('/:id', requireMaster, async (req: AuthRequest, res) => {
  const demanda = await prisma.demanda.findUnique({ where: { id: req.params.id } })
  if (!demanda) throw new AppError('Demanda não encontrada', 404)

  const docs = await prisma.documentoAtividade.findMany({
    where: { atividade: { demandaId: demanda.id }, arquivoPath: { not: null } },
  })
  await prisma.demanda.delete({ where: { id: demanda.id } })
  for (const doc of docs) {
    if (doc.arquivoPath) fs.unlink(path.join(UPLOADS_DIR, doc.arquivoPath), () => {})
  }

  await createLog({ userId: req.user!.id, action: 'DELETE', entity: 'DEMANDA', entityId: demanda.id, details: `GEP ${demanda.gepNumero}/${demanda.gepAno}` })
  res.json({ message: 'Demanda excluída' })
})

demandasRouter.put('/:id/status', async (req: AuthRequest, res) => {
  const { status, motivo } = req.body
  const demanda = await prisma.demanda.findUnique({ where: { id: req.params.id } })
  if (!demanda) throw new AppError('Demanda não encontrada', 404)

  if (!transicaoValida(TRANSICOES_DEMANDA, demanda.status, status)) {
    throw new AppError(`Transição inválida: "${demanda.status}" não pode ir para "${status}"`)
  }

  if (req.user!.role !== 'MASTER' && demanda.solicitanteId !== req.user!.id) {
    throw new AppError('Somente quem criou a demanda (ou o Master) pode alterar seu status', 403)
  }

  const atualizada = await prisma.demanda.update({ where: { id: demanda.id }, data: { status } })
  await registrarHistorico(demanda.id, req.user!.id, 'STATUS', `Status alterado de "${demanda.status}" para "${status}"${motivo ? ` — ${motivo}` : ''}`)
  res.json(atualizada)
})

// ===== Atividades =====

demandasRouter.post('/:demandaId/atividades', async (req: AuthRequest, res) => {
  const { titulo, instrucoes, equipeId, prazo, anexoObrigatorio, prioridade, responsavelId: responsavelEscolhidoId } = req.body
  if (!titulo?.trim()) throw new AppError('Título da atividade é obrigatório')
  if (!equipeId) throw new AppError('Informe a equipe responsável')
  if (prioridade && !['ALTA', 'MEDIA', 'BAIXA'].includes(prioridade)) throw new AppError('Prioridade inválida')

  const demanda = await prisma.demanda.findUnique({ where: { id: req.params.demandaId } })
  if (!demanda) throw new AppError('Demanda não encontrada', 404)

  if (req.user!.role !== 'MASTER' && demanda.solicitanteId !== req.user!.id) {
    throw new AppError('Somente quem criou a demanda (ou o Master) pode atribuir atividades', 403)
  }

  const equipe = await prisma.equipe.findUnique({ where: { id: equipeId } })
  if (!equipe || !equipe.ativo) throw new AppError('Equipe inválida')

  const membros = await prisma.equipeMembro.findMany({ where: { equipeId, user: { active: true } }, select: { userId: true } })
  if (membros.length === 0) throw new AppError('Esta equipe não possui membros ativos para receber a atividade')

  let responsavelId: string
  if (responsavelEscolhidoId) {
    // Escolha manual (opcional): precisa ser um membro ativo da própria equipe selecionada.
    if (!membros.some(m => m.userId === responsavelEscolhidoId)) {
      throw new AppError('O responsável escolhido precisa ser um membro ativo da equipe selecionada')
    }
    responsavelId = responsavelEscolhidoId
  } else {
    // Distribuição automática: escolhe o membro ativo da equipe com menos atividades em aberto
    // no momento, para nunca sobrecarregar sempre a mesma pessoa.
    const cargas = await Promise.all(membros.map(async m => ({
      userId: m.userId,
      ativas: await prisma.atividade.count({ where: { responsavelId: m.userId, status: { in: STATUS_ATIVIDADE_ATIVOS as any } } }),
    })))
    responsavelId = escolherResponsavelComMenorCarga(cargas)!
  }
  const responsavel = await prisma.user.findUnique({ where: { id: responsavelId }, select: { name: true } })

  const atividade = await prisma.atividade.create({
    data: {
      demandaId: demanda.id,
      titulo: titulo.trim(),
      instrucoes,
      responsavelId,
      equipeId,
      solicitanteId: req.user!.id,
      prazo: prazo ? new Date(prazo) : null,
      anexoObrigatorio: !!anexoObrigatorio,
      prioridade: prioridade || demanda.prioridade,
    },
    include: { responsavel: { select: { id: true, name: true } }, equipe: { select: { id: true, nome: true } }, passos: true, documentos: true },
  })

  if (demanda.status === 'ABERTA') {
    await prisma.demanda.update({ where: { id: demanda.id }, data: { status: 'EM_ANDAMENTO' } })
  } else {
    // Cobre o caso de uma atividade nova ser criada numa demanda já Concluída (ex.: reaberta
    // para outro setor) — reavalia o status geral em vez de deixá-la presa como Concluída.
    await atualizarStatusConformeAtividades(demanda.id)
  }

  const motivoAtribuicao = responsavelEscolhidoId ? 'escolhido manualmente' : 'por menor carga'
  await registrarHistorico(demanda.id, req.user!.id, 'ATIVIDADE_CRIADA', `Atividade "${atividade.titulo}" atribuída a ${responsavel?.name} (equipe ${equipe.nome}, ${motivoAtribuicao})`, atividade.id)
  await notificar(responsavelId, 'ATIVIDADE_ATRIBUIDA', `Nova atividade "${atividade.titulo}" (GEP ${demanda.gepNumero}/${demanda.gepAno})`, { demandaId: demanda.id, atividadeId: atividade.id })
  res.status(201).json(atividade)
})

// Edição dos dados cadastrais da atividade (título, instruções, prazo, prioridade, anexo
// obrigatório) — restrita ao Master. Não mexe em equipe/responsável: isso continua sendo
// feito por "Transferir tarefa", que já cuida da visibilidade/notificação corretamente.
demandasRouter.put('/atividades/:id', requireMaster, async (req: AuthRequest, res) => {
  const { titulo, instrucoes, prazo, prioridade, anexoObrigatorio } = req.body
  const atividade = await prisma.atividade.findUnique({ where: { id: req.params.id } })
  if (!atividade) throw new AppError('Atividade não encontrada', 404)
  if (titulo !== undefined && !titulo.trim()) throw new AppError('Título da atividade é obrigatório')
  if (prioridade !== undefined && !['ALTA', 'MEDIA', 'BAIXA'].includes(prioridade)) throw new AppError('Prioridade inválida')

  const atualizada = await prisma.atividade.update({
    where: { id: atividade.id },
    data: {
      ...(titulo !== undefined ? { titulo: titulo.trim() } : {}),
      ...(instrucoes !== undefined ? { instrucoes } : {}),
      ...(prazo !== undefined ? { prazo: prazo ? new Date(prazo) : null } : {}),
      ...(prioridade !== undefined ? { prioridade } : {}),
      ...(anexoObrigatorio !== undefined ? { anexoObrigatorio: !!anexoObrigatorio } : {}),
    },
    include: { responsavel: { select: { id: true, name: true } }, equipe: { select: { id: true, nome: true } }, solicitante: { select: { id: true, name: true } }, passos: true, documentos: true },
  })

  await registrarHistorico(atividade.demandaId, req.user!.id, 'ATIVIDADE_EDITADA', `Atividade "${atualizada.titulo}" editada pelo Master`, atividade.id)
  res.json(atualizada)
})

demandasRouter.put('/atividades/:id/status', async (req: AuthRequest, res) => {
  const { status, motivo, observacoes, linkDocumento, informacoesFinalizacao } = req.body
  const atividade = await prisma.atividade.findUnique({
    where: { id: req.params.id },
    include: { demanda: { select: { id: true, assunto: true, gepNumero: true, gepAno: true, status: true } }, documentos: true },
  })
  if (!atividade) throw new AppError('Atividade não encontrada', 404)

  if (!transicaoValida(TRANSICOES_ATIVIDADE, atividade.status, status)) {
    throw new AppError(`Transição inválida: "${atividade.status}" não pode ir para "${status}"`)
  }

  // Autorização: apenas o responsável (usuário ou membro da equipe) inicia/conclui;
  // apenas o solicitante aprova/devolve. MASTER sempre pode agir (override administrativo).
  const uid = req.user!.id
  const isResponsavel = await isResponsavelDaAtividade(uid, atividade)
  const isSolicitante = atividade.solicitanteId === uid
  const isMaster = req.user!.role === 'MASTER'

  if (!isMaster) {
    if ([...AÇÕES_DO_RESPONSAVEL, 'AGUARDANDO_INFORMACAO'].includes(status) && !isResponsavel) {
      throw new AppError('Somente o responsável pela atividade pode executar esta ação', 403)
    }
    if ([...AÇÕES_DO_SOLICITANTE, 'REABERTA'].includes(status) && !isSolicitante) {
      throw new AppError('Somente o solicitante da atividade pode executar esta ação', 403)
    }
    if (status === 'CANCELADA' && !isResponsavel && !isSolicitante) {
      throw new AppError('Somente o responsável ou o solicitante podem cancelar esta atividade', 403)
    }
  }

  // Concluir exige justificativa quando houver passos obrigatórios pendentes
  if (status === 'CONCLUIDA') {
    const pendentes = await prisma.passoAtividade.count({ where: { atividadeId: atividade.id, concluido: false } })
    if (pendentes > 0 && !motivo) {
      throw new AppError(`Há ${pendentes} passo(s) pendente(s). Informe uma justificativa para concluir mesmo assim.`)
    }
    // Finalização (Bloco 5): quando a atividade foi marcada com anexo obrigatório, exige ao
    // menos um documento anexado. "Informações das solicitações atendidas no GEP" deixou de
    // ser obrigatório — o texto continua sendo salvo se vier preenchido, mas não bloqueia mais.
    if (atividade.anexoObrigatorio && atividade.documentos.length === 0) {
      throw new AppError('Esta atividade exige ao menos um documento anexado para ser finalizada')
    }
  }

  // Atividade de uma demanda cancelada não volta: a demanda cancelada é um estado final.
  if (atividade.status === 'CANCELADA' && status === 'REABERTA' && atividade.demanda.status === 'CANCELADA') {
    throw new AppError('A demanda está cancelada — não é possível reabrir suas atividades')
  }

  // Devolução exige motivo
  if (status === 'DEVOLVIDA' && !motivo?.trim()) {
    throw new AppError('Informe o motivo da devolução')
  }
  // Reabertura exige justificativa (permissão já garantida acima — só o solicitante ou MASTER chegam aqui)
  if (status === 'REABERTA' && !motivo?.trim()) {
    throw new AppError('Informe a justificativa da reabertura')
  }

  const agora = new Date()
  const atualizada = await prisma.atividade.update({
    where: { id: atividade.id },
    data: {
      status,
      ...(observacoes !== undefined ? { observacoes } : {}),
      ...(linkDocumento !== undefined ? { linkDocumento } : {}),
      ...(status === 'DEVOLVIDA' ? { motivoDevolucao: motivo } : {}),
      ...(status === 'EM_ANDAMENTO' && !atividade.dataInicio ? { dataInicio: agora } : {}),
      ...(status === 'CONCLUIDA' ? { dataConclusao: agora, informacoesFinalizacao } : {}),
      ...(status === 'REABERTA' ? { dataConclusao: null, motivoDevolucao: motivo } : {}),
    },
    include: { responsavel: { select: { id: true, name: true } }, equipe: { select: { id: true, nome: true } }, passos: { orderBy: { ordem: 'asc' } }, documentos: true },
  })

  const gep = `${atividade.demanda.gepNumero}/${atividade.demanda.gepAno}`
  // Master agindo no lugar do responsável (override administrativo) fica explícito no histórico.
  const pelo = isMaster && !isResponsavel && ['EM_ANDAMENTO', 'AGUARDANDO_INFORMACAO', 'CONCLUIDA'].includes(status)
    ? ` (registrado pelo Master ${req.user!.name})` : ''
  const acaoDesc: Record<string, string> = {
    EM_ANDAMENTO: `Atividade "${atividade.titulo}" iniciada${pelo}`,
    AGUARDANDO_INFORMACAO: `Atividade "${atividade.titulo}" aguardando informação${motivo ? `: ${motivo}` : ''}${pelo}`,
    CONCLUIDA: `Atividade "${atividade.titulo}" concluída e devolvida ao solicitante${pelo}`,
    APROVADA: `Atividade "${atividade.titulo}" aprovada pelo solicitante`,
    DEVOLVIDA: `Atividade "${atividade.titulo}" devolvida para correção: ${motivo}`,
    REABERTA: `Atividade "${atividade.titulo}" reaberta${atividade.status === 'CANCELADA' ? ' após o cancelamento' : ''}: ${motivo}`,
    CANCELADA: `Atividade "${atividade.titulo}" cancelada${motivo ? `: ${motivo}` : ''}`,
  }

  await registrarHistorico(atividade.demandaId, req.user!.id, 'ATIVIDADE_STATUS', acaoDesc[status] || `Atividade "${atividade.titulo}" -> ${status}`, atividade.id)

  // Notificações por evento
  if (status === 'CONCLUIDA') {
    await notificar(atividade.solicitanteId, 'ATIVIDADE_CONCLUIDA', `Atividade "${atividade.titulo}" foi concluída e aguarda sua análise (GEP ${gep})`, { demandaId: atividade.demandaId, atividadeId: atividade.id })
  }
  if (status === 'DEVOLVIDA') {
    await notificarResponsaveis(atividade, 'ATIVIDADE_DEVOLVIDA', `Atividade "${atividade.titulo}" foi devolvida para correção (GEP ${gep}): ${motivo}`)
  }
  if (status === 'REABERTA') {
    await notificarResponsaveis(atividade, 'ATIVIDADE_REABERTA', `Atividade "${atividade.titulo}" foi reaberta (GEP ${gep}): ${motivo}`)
  }
  if (status === 'APROVADA') {
    await notificarResponsaveis(atividade, 'ATIVIDADE_APROVADA', `Sua atividade "${atividade.titulo}" foi aprovada (GEP ${gep})`)
  }

  if (['CONCLUIDA', 'APROVADA', 'REABERTA', 'CANCELADA', 'DEVOLVIDA', 'EM_ANDAMENTO'].includes(status)) {
    await atualizarStatusConformeAtividades(atividade.demandaId)
  }

  res.json(atualizada)
})

// Transferência: só entre usuários ATIVOS da MESMA equipe/área do responsável atual — um
// usuário comum nunca pode transferir para outra área (só o MASTER pode, como override
// administrativo). Preserva dataInicio (tempo transcorrido não é reiniciado) e todo o
// histórico anterior; grava um registro imutável em HistoricoTransferencia.
demandasRouter.put('/atividades/:id/transferir', async (req: AuthRequest, res) => {
  const { novoResponsavelId, justificativa } = req.body
  if (!novoResponsavelId) throw new AppError('Informe o novo responsável')
  if (!justificativa?.trim()) throw new AppError('Informe a justificativa da transferência')

  const atividade = await prisma.atividade.findUnique({
    where: { id: req.params.id },
    include: { demanda: { select: { id: true, gepNumero: true, gepAno: true } } },
  })
  if (!atividade) throw new AppError('Atividade não encontrada', 404)
  if (['APROVADA', 'CANCELADA'].includes(atividade.status)) {
    throw new AppError('Não é possível transferir uma atividade já finalizada')
  }

  const uid = req.user!.id
  const isMaster = req.user!.role === 'MASTER'
  const isResponsavelAtual = await isResponsavelDaAtividade(uid, atividade)
  if (!isMaster && !isResponsavelAtual) {
    throw new AppError('Somente o responsável atual (ou o Master) pode transferir esta atividade', 403)
  }

  const novoResponsavel = await prisma.user.findUnique({ where: { id: novoResponsavelId } })
  if (!novoResponsavel || !novoResponsavel.active) throw new AppError('Novo responsável inválido ou inativo')

  if (!isMaster) {
    if (!atividade.equipeId) {
      throw new AppError('Esta atividade não pertence a uma área/equipe — não é possível transferir')
    }
    const membroDestino = await prisma.equipeMembro.findUnique({
      where: { equipeId_userId: { equipeId: atividade.equipeId, userId: novoResponsavelId } },
    })
    if (!membroDestino) throw new AppError('O novo responsável precisa ser membro da mesma área/equipe')
  }

  const responsavelAnteriorId = atividade.responsavelId || uid

  const atualizada = await prisma.$transaction(async tx => {
    const a = await tx.atividade.update({
      where: { id: atividade.id },
      data: { responsavelId: novoResponsavelId },
      include: { responsavel: { select: { id: true, name: true } }, equipe: { select: { id: true, nome: true } }, passos: { orderBy: { ordem: 'asc' } }, documentos: true },
    })
    await tx.historicoTransferencia.create({
      data: { atividadeId: atividade.id, deUsuarioId: responsavelAnteriorId, paraUsuarioId: novoResponsavelId, justificativa: justificativa.trim() },
    })
    return a
  })

  const gep = `${atividade.demanda.gepNumero}/${atividade.demanda.gepAno}`
  await registrarHistorico(atividade.demandaId, uid, 'ATIVIDADE_TRANSFERIDA', `Atividade "${atividade.titulo}" transferida para ${novoResponsavel.name}: ${justificativa.trim()}`, atividade.id)
  await notificar(novoResponsavelId, 'ATIVIDADE_TRANSFERIDA', `Você recebeu a atividade "${atividade.titulo}" por transferência (GEP ${gep})`, { demandaId: atividade.demandaId, atividadeId: atividade.id })
  await notificar(atividade.solicitanteId, 'ATIVIDADE_TRANSFERIDA', `Atividade "${atividade.titulo}" foi transferida para ${novoResponsavel.name} (GEP ${gep})`, { demandaId: atividade.demandaId, atividadeId: atividade.id })

  res.json(atualizada)
})

// Deriva o status geral da demanda a partir do conjunto de atividades ativas (não canceladas):
// todas aprovadas -> Concluída; alguma devolvida para correção -> Devolvida (prioridade sobre
// as demais, pois exige ação); algumas aprovadas e outras ainda em curso -> Parcialmente
// concluída; nenhuma aprovada ainda -> Em andamento.
// Reavalia mesmo quando a demanda já está Concluída: se uma nova atividade for criada depois
// (ex.: reaberta para outro setor), a demanda deixa de estar 100% concluída e precisa voltar
// a refletir isso (Parcialmente concluída/Em andamento) — do contrário ela fica "presa" como
// Concluída para quem já viu essa etapa, enquanto o setor novo e o administrador ainda têm
// trabalho pendente. Só não mexe em demanda Cancelada (encerramento manual e definitivo).
async function atualizarStatusConformeAtividades(demandaId: string) {
  const demanda = await prisma.demanda.findUnique({ where: { id: demandaId } })
  if (!demanda || demanda.status === 'CANCELADA') return

  const ativas = await prisma.atividade.findMany({ where: { demandaId, status: { not: 'CANCELADA' } } })
  if (ativas.length === 0) return

  const todasAprovadas = ativas.every(a => a.status === 'APROVADA')
  const algumaAprovada = ativas.some(a => a.status === 'APROVADA')
  const algumaDevolvida = ativas.some(a => a.status === 'DEVOLVIDA')

  let novoStatus: string | null = null
  if (todasAprovadas) novoStatus = 'CONCLUIDA'
  else if (algumaDevolvida) { if (demanda.status !== 'DEVOLVIDA') novoStatus = 'DEVOLVIDA' }
  else if (algumaAprovada) { if (demanda.status !== 'PARCIALMENTE_CONCLUIDA') novoStatus = 'PARCIALMENTE_CONCLUIDA' }
  else if (['PARCIALMENTE_CONCLUIDA', 'DEVOLVIDA'].includes(demanda.status)) novoStatus = 'EM_ANDAMENTO'

  if (novoStatus && novoStatus !== demanda.status) {
    await prisma.demanda.update({ where: { id: demandaId }, data: { status: novoStatus as any } })
    const descricao = novoStatus === 'CONCLUIDA'
      ? 'Todas as tarefas ativas foram aprovadas — demanda concluída automaticamente'
      : novoStatus === 'DEVOLVIDA'
        ? 'Uma atividade foi devolvida para correção — demanda marcada como devolvida'
        : novoStatus === 'PARCIALMENTE_CONCLUIDA'
          ? 'Parte das tarefas foi aprovada — demanda parcialmente concluída'
          : 'Demanda voltou para em andamento'
    await registrarHistorico(demandaId, demanda.solicitanteId, 'STATUS', descricao)
  }
}

demandasRouter.delete('/atividades/:id', async (req: AuthRequest, res) => {
  const atividade = await prisma.atividade.findUnique({ where: { id: req.params.id } })
  if (!atividade) throw new AppError('Atividade não encontrada', 404)
  if (req.user!.role !== 'MASTER') {
    throw new AppError('Somente o Master pode remover atividades', 403)
  }
  await prisma.atividade.delete({ where: { id: atividade.id } })
  await registrarHistorico(atividade.demandaId, req.user!.id, 'ATIVIDADE_REMOVIDA', `Atividade "${atividade.titulo}" removida`, atividade.id)
  // Remover a atividade muda o conjunto de "ativas" da demanda — reavalia pra não deixar o
  // status desatualizado (ex.: ficar em Parcialmente concluída quando só resta atividade aprovada).
  await atualizarStatusConformeAtividades(atividade.demandaId)
  res.json({ message: 'Atividade removida' })
})

// ===== Checklist (passos da atividade) =====

async function assertPodeGerenciarChecklist(req: AuthRequest, atividade: { responsavelId: string | null; equipeId: string | null; solicitanteId: string }) {
  if (req.user!.role === 'MASTER') return
  const isResponsavel = await isResponsavelDaAtividade(req.user!.id, atividade)
  if (!isResponsavel && atividade.solicitanteId !== req.user!.id) {
    throw new AppError('Somente o responsável ou o solicitante da atividade podem gerenciar o checklist', 403)
  }
}

// Download/verificação de um documento: liberado pra quem tem QUALQUER envolvimento na
// demanda (não só na atividade específica dona do documento) — a pedido explícito do usuário,
// pra que uma equipe veja e baixe documentos anexados por outra equipe na mesma demanda e
// evite reanexar o mesmo arquivo. Continua restrito a quem tem alguma relação com a demanda
// (MASTER, solicitante, ou responsável/equipe de QUALQUER atividade dela) — nunca "qualquer
// usuário autenticado", e nunca de demandas às quais o usuário não tem nenhum vínculo.
async function assertPodeVerDocumento(req: AuthRequest, documentoId: string) {
  const doc = await prisma.documentoAtividade.findUnique({
    where: { id: documentoId },
    include: {
      atividade: {
        include: { demanda: { select: { id: true, solicitanteId: true, atividades: true } } },
      },
    },
  })
  if (!doc) throw new AppError('Documento não encontrado', 404)
  const uid = req.user!.id
  if (req.user!.role !== 'MASTER' && doc.atividade.demanda.solicitanteId !== uid) {
    const equipeIds = await getEquipeIdsDoUsuario(uid)
    const temVinculoComDemanda = doc.atividade.demanda.atividades.some(a => isResponsavelOuEquipeDaAtividade(a, uid, equipeIds))
    if (!temVinculoComDemanda) throw new AppError('Você não possui permissão para acessar este conteúdo.', 403)
  }
  return doc
}

// Campo livre de anotações da atividade (o que o responsável achar pertinente registrar,
// além do checklist) — mesma autorização de quem já pode gerenciar o checklist.
demandasRouter.put('/atividades/:id/observacoes', async (req: AuthRequest, res) => {
  const { observacoes } = req.body
  const atividade = await prisma.atividade.findUnique({ where: { id: req.params.id } })
  if (!atividade) throw new AppError('Atividade não encontrada', 404)
  await assertPodeGerenciarChecklist(req, atividade)

  const atualizada = await prisma.atividade.update({
    where: { id: atividade.id },
    data: { observacoes },
  })
  res.json(atualizada)
})

demandasRouter.post('/atividades/:atividadeId/passos', async (req: AuthRequest, res) => {
  const { descricao } = req.body
  if (!descricao?.trim()) throw new AppError('Descrição do passo é obrigatória')

  const atividade = await prisma.atividade.findUnique({ where: { id: req.params.atividadeId } })
  if (!atividade) throw new AppError('Atividade não encontrada', 404)
  await assertPodeGerenciarChecklist(req, atividade)

  const count = await prisma.passoAtividade.count({ where: { atividadeId: atividade.id } })
  const passo = await prisma.passoAtividade.create({
    data: { atividadeId: atividade.id, descricao: descricao.trim(), ordem: count },
  })
  res.status(201).json(passo)
})

demandasRouter.put('/passos/:id', async (req: AuthRequest, res) => {
  const existente = await prisma.passoAtividade.findUnique({ where: { id: req.params.id }, include: { atividade: true } })
  if (!existente) throw new AppError('Passo não encontrado', 404)
  await assertPodeGerenciarChecklist(req, existente.atividade)

  const { concluido, descricao } = req.body
  if (descricao !== undefined && !descricao.trim()) throw new AppError('Descrição do passo é obrigatória')
  const passo = await prisma.passoAtividade.update({
    where: { id: req.params.id },
    data: {
      ...(concluido !== undefined ? { concluido } : {}),
      ...(descricao !== undefined ? { descricao: descricao.trim() } : {}),
    },
  })
  res.json(passo)
})

demandasRouter.delete('/passos/:id', async (req: AuthRequest, res) => {
  const existente = await prisma.passoAtividade.findUnique({ where: { id: req.params.id }, include: { atividade: true } })
  if (!existente) throw new AppError('Passo não encontrado', 404)
  await assertPodeGerenciarChecklist(req, existente.atividade)

  await prisma.passoAtividade.delete({ where: { id: req.params.id } })
  res.json({ message: 'Passo removido' })
})

// ===== Documentos da atividade (versionamento simplificado por link) =====

demandasRouter.post('/atividades/:atividadeId/documentos', async (req: AuthRequest, res) => {
  const { nome, linkDrive } = req.body
  if (!nome?.trim() || !linkDrive?.trim()) throw new AppError('Nome e link do documento são obrigatórios')

  const atividade = await prisma.atividade.findUnique({ where: { id: req.params.atividadeId } })
  if (!atividade) throw new AppError('Atividade não encontrada', 404)
  await assertPodeGerenciarChecklist(req, atividade)

  // Versão = quantas vezes já foi anexado documento com o mesmo nome nesta atividade + 1
  const versaoAnterior = await prisma.documentoAtividade.count({ where: { atividadeId: atividade.id, nome: nome.trim() } })
  const documento = await prisma.documentoAtividade.create({
    data: { atividadeId: atividade.id, nome: nome.trim(), linkDrive: linkDrive.trim(), versao: versaoAnterior + 1, createdById: req.user!.id },
  })

  await registrarHistorico(atividade.demandaId, req.user!.id, 'DOCUMENTO_ANEXADO', `Documento "${documento.nome}" (v${documento.versao}) anexado à atividade "${atividade.titulo}"`, atividade.id)
  res.status(201).json(documento)
})

// Upload real de arquivo (persistido no volume, servido em /uploads/documentos/<arquivo>)
demandasRouter.post('/atividades/:atividadeId/documentos/upload', (req: AuthRequest, res, next) => {
  uploadDocumento.single('arquivo')(req, res, (err) => {
    if (err) {
      const mensagem = err.code === 'LIMIT_FILE_SIZE'
        ? 'Arquivo maior que o limite permitido (50 MB)'
        : (err.message || 'Erro no upload do arquivo')
      return next(new AppError(mensagem))
    }
    next()
  })
}, async (req: AuthRequest, res) => {
  const file = (req as AuthRequest & { file?: Express.Multer.File }).file
  if (!file) throw new AppError('Nenhum arquivo enviado')

  const atividade = await prisma.atividade.findUnique({ where: { id: req.params.atividadeId } })
  if (!atividade) {
    fs.unlink(file.path, () => {})
    throw new AppError('Atividade não encontrada', 404)
  }
  await assertPodeGerenciarChecklist(req, atividade)

  const nome = (req.body.nome as string)?.trim() || file.originalname
  const arquivoHash = crypto.createHash('sha256').update(fs.readFileSync(file.path)).digest('hex')
  const versaoAnterior = await prisma.documentoAtividade.count({ where: { atividadeId: atividade.id, nome } })
  const documento = await prisma.documentoAtividade.create({
    data: {
      atividadeId: atividade.id,
      nome,
      linkDrive: `/uploads/documentos/${file.filename}`,
      versao: versaoAnterior + 1,
      createdById: req.user!.id,
      arquivoPath: file.filename,
      arquivoMime: file.mimetype,
      arquivoTamanho: file.size,
      arquivoHash,
    },
  })

  await registrarHistorico(atividade.demandaId, req.user!.id, 'DOCUMENTO_ANEXADO', `Arquivo "${documento.nome}" (v${documento.versao}) enviado na atividade "${atividade.titulo}"`, atividade.id)
  enfileirarProcessamentoAnexo(documento.id)
  res.status(201).json(documento)
})

// Download autenticado (qualquer usuário logado, mesmo modelo de visibilidade das demandas).
// Preferível ao link estático: preserva o nome original no download e não depende de
// adivinhar a rota — mas como /uploads também é servido estaticamente (ver server.ts),
// o nome de arquivo aleatório (UUID) é a camada real de proteção contra acesso não autorizado
// por terceiros, equivalente ao modelo já usado no resto do sistema (link do Google Drive).
demandasRouter.get('/documentos/:id/arquivo', async (req: AuthRequest, res) => {
  const doc = await assertPodeVerDocumento(req, req.params.id)
  if (!doc.arquivoPath) throw new AppError('Arquivo não encontrado', 404)

  const filePath = path.join(UPLOADS_DIR, doc.arquivoPath)
  if (!fs.existsSync(filePath)) throw new AppError('Arquivo não encontrado no armazenamento', 404)

  res.download(filePath, doc.nome + path.extname(doc.arquivoPath))
})

// Baixa todos os arquivos enviados (não os anexados por link) de uma atividade em um único
// .zip — mesma verificação de acesso do download individual. Documentos por link do Google
// Drive não entram (não há arquivo no servidor pra compactar; o link continua acessível
// normalmente pela tela).
demandasRouter.get('/atividades/:atividadeId/documentos/zip', async (req: AuthRequest, res) => {
  const atividade = await prisma.atividade.findUnique({
    where: { id: req.params.atividadeId },
    include: { demanda: { select: { solicitanteId: true } }, documentos: true },
  })
  if (!atividade) throw new AppError('Atividade não encontrada', 404)
  if (req.user!.role !== 'MASTER' && atividade.demanda.solicitanteId !== req.user!.id) {
    const isResponsavel = await isResponsavelDaAtividade(req.user!.id, atividade)
    if (!isResponsavel) throw new AppError('Você não possui permissão para acessar este conteúdo.', 403)
  }

  const arquivos = atividade.documentos.filter(d => d.arquivoPath && fs.existsSync(path.join(UPLOADS_DIR, d.arquivoPath)))
  if (arquivos.length === 0) throw new AppError('Nenhum arquivo enviado nesta atividade para compactar', 404)

  res.setHeader('Content-Type', 'application/zip')
  res.setHeader('Content-Disposition', `attachment; filename="documentos-${atividade.titulo.replace(/[^\w\-]+/g, '_')}.zip"`)

  const zip = archiver('zip', { zlib: { level: 9 } })
  zip.on('error', (err) => { res.status(500).end() ; console.error('Erro ao gerar zip:', err) })
  zip.pipe(res)

  // Nomes repetidos (mesmo "nome" de documento em versões diferentes) recebem sufixo pra não
  // sobrescrever um ao outro dentro do zip.
  const nomesUsados = new Map<string, number>()
  for (const doc of arquivos) {
    const ext = path.extname(doc.arquivoPath!)
    let nomeArquivo = `${doc.nome}${ext}`
    const usos = nomesUsados.get(nomeArquivo) || 0
    nomesUsados.set(nomeArquivo, usos + 1)
    if (usos > 0) nomeArquivo = `${doc.nome} (${usos})${ext}`
    zip.file(path.join(UPLOADS_DIR, doc.arquivoPath!), { name: nomeArquivo })
  }

  await zip.finalize()
})

// Recalcula o hash do arquivo em disco agora e compara com o hash salvo no upload.
// Detecta corrupção/alteração do arquivo depois de enviado (integridade real, não só
// confiança cega no armazenamento).
demandasRouter.get('/documentos/:id/verificar-integridade', async (req: AuthRequest, res) => {
  const doc = await assertPodeVerDocumento(req, req.params.id)
  if (!doc.arquivoPath) throw new AppError('Este documento não é um arquivo enviado (é um link)', 400)
  if (!doc.arquivoHash) throw new AppError('Este arquivo foi enviado antes do recurso de integridade existir — sem hash de referência', 400)

  const filePath = path.join(UPLOADS_DIR, doc.arquivoPath)
  if (!fs.existsSync(filePath)) {
    return res.json({ integro: false, motivo: 'Arquivo não encontrado no armazenamento (removido ou perdido)' })
  }

  const hashAtual = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
  const integro = hashAtual === doc.arquivoHash
  res.json({ integro, hashOriginal: doc.arquivoHash, hashAtual, motivo: integro ? null : 'O conteúdo do arquivo não corresponde ao hash registrado no upload' })
})

demandasRouter.delete('/documentos/:id', async (req: AuthRequest, res) => {
  const doc = await prisma.documentoAtividade.findUnique({ where: { id: req.params.id }, include: { atividade: true } })
  if (!doc) throw new AppError('Documento não encontrado', 404)
  await assertPodeGerenciarChecklist(req, doc.atividade)
  await prisma.documentoAtividade.delete({ where: { id: doc.id } })
  if (doc.arquivoPath) {
    fs.unlink(path.join(UPLOADS_DIR, doc.arquivoPath), () => {})
  }
  res.json({ message: 'Documento removido' })
})

// ===== Pendências externas =====
// Sempre vinculadas a uma atividade específica — cada atividade pode ter suas próprias
// pendências externas (protocolos, órgãos, prazos diferentes), em vez de uma lista única
// e solta na demanda inteira.

demandasRouter.post('/atividades/:atividadeId/pendencias', async (req: AuthRequest, res) => {
  const { orgao, descricao, protocolo, prazoEsperado } = req.body
  if (!orgao?.trim() || !descricao?.trim()) throw new AppError('Órgão e descrição são obrigatórios')

  const atividade = await prisma.atividade.findUnique({ where: { id: req.params.atividadeId } })
  if (!atividade) throw new AppError('Atividade não encontrada', 404)
  await assertPodeGerenciarPendencia(req, atividade)

  const demanda = await prisma.demanda.findUnique({ where: { id: atividade.demandaId } })
  if (!demanda) throw new AppError('Demanda não encontrada', 404)

  const pendencia = await prisma.pendenciaExterna.create({
    data: {
      demandaId: demanda.id,
      atividadeId: atividade.id,
      orgao: orgao.trim(),
      descricao: descricao.trim(),
      protocolo,
      prazoEsperado: prazoEsperado ? new Date(prazoEsperado) : null,
    },
  })

  if (demanda.status === 'EM_ANDAMENTO') {
    await prisma.demanda.update({ where: { id: demanda.id }, data: { status: 'AGUARDANDO_TERCEIRO' } })
  }

  await registrarHistorico(demanda.id, req.user!.id, 'PENDENCIA_EXTERNA', `Pendência externa registrada na atividade "${atividade.titulo}": aguardando ${orgao} — ${descricao}`, atividade.id)
  res.status(201).json(pendencia)
})

// Pendências externas são gerenciáveis por quem tem acesso à atividade a que pertencem (mesmo
// critério do isolamento individual: MASTER, quem solicitou a atividade, ou o responsável
// direto/equipe dela) — não é uma ação livre de qualquer um com acesso à demanda.
async function assertPodeGerenciarPendencia(req: AuthRequest, atividade: { solicitanteId: string; responsavelId: string | null; equipeId: string | null }) {
  if (req.user!.role === 'MASTER') return
  if (atividade.solicitanteId === req.user!.id) return

  const equipeIds = await getEquipeIdsDoUsuario(req.user!.id)
  if (!isResponsavelOuEquipeDaAtividade(atividade, req.user!.id, equipeIds)) {
    throw new AppError('Você não possui permissão para acessar este conteúdo.', 403)
  }
}

// Quando não sobra nenhuma pendência externa em aberto (AGUARDANDO/COBRADA) para a demanda,
// tira ela de "Aguardando terceiro" automaticamente — mesma lógica inversa de quando a
// primeira pendência é registrada (POST /:demandaId/pendencias já muda para AGUARDANDO_TERCEIRO).
async function reavaliarAguardandoTerceiro(demandaId: string, userId: string) {
  const demanda = await prisma.demanda.findUnique({ where: { id: demandaId } })
  if (!demanda || demanda.status !== 'AGUARDANDO_TERCEIRO') return

  const pendentes = await prisma.pendenciaExterna.count({ where: { demandaId, status: { not: 'RESPONDIDA' } } })
  if (pendentes === 0) {
    await prisma.demanda.update({ where: { id: demandaId }, data: { status: 'EM_ANDAMENTO' } })
    await registrarHistorico(demandaId, userId, 'STATUS', 'Todas as pendências externas foram respondidas — demanda retomada automaticamente')
  }
}

demandasRouter.put('/pendencias/:id', async (req: AuthRequest, res) => {
  const { status, resposta, orgao, descricao, protocolo, prazoEsperado } = req.body
  const pendencia = await prisma.pendenciaExterna.findUnique({ where: { id: req.params.id }, include: { atividade: true, demanda: { select: { solicitanteId: true } } } })
  if (!pendencia) throw new AppError('Pendência não encontrada', 404)
  // Pendência antiga sem atividade vinculada (dado legado, anterior a essa mudança) —
  // fica restrita a Master/solicitante da demanda, já que não há mais um responsável de
  // atividade específico pra checar.
  if (pendencia.atividade) await assertPodeGerenciarPendencia(req, pendencia.atividade)
  else if (req.user!.role !== 'MASTER' && pendencia.demanda.solicitanteId !== req.user!.id) {
    throw new AppError('Você não possui permissão para acessar este conteúdo.', 403)
  }
  if (orgao !== undefined && !orgao.trim()) throw new AppError('Órgão é obrigatório')
  if (descricao !== undefined && !descricao.trim()) throw new AppError('Descrição é obrigatória')

  const atualizada = await prisma.pendenciaExterna.update({
    where: { id: pendencia.id },
    data: {
      ...(status ? { status } : {}),
      ...(resposta !== undefined ? { resposta } : {}),
      ...(orgao !== undefined ? { orgao: orgao.trim() } : {}),
      ...(descricao !== undefined ? { descricao: descricao.trim() } : {}),
      ...(protocolo !== undefined ? { protocolo } : {}),
      ...(prazoEsperado !== undefined ? {
        prazoEsperado: prazoEsperado ? new Date(prazoEsperado) : null,
        notificacaoVencimentoEnviada: false,
      } : {}),
      ...(status === 'COBRADA' ? { ultimaCobranca: new Date() } : {}),
    },
  })

  const descAcao = status ? `status -> ${status}` : 'dados atualizados'
  await registrarHistorico(pendencia.demandaId, req.user!.id, 'PENDENCIA_EXTERNA', `Pendência de ${pendencia.orgao}: ${descAcao}`)

  if (status === 'RESPONDIDA') {
    await reavaliarAguardandoTerceiro(pendencia.demandaId, req.user!.id)
  }

  res.json(atualizada)
})

demandasRouter.delete('/pendencias/:id', async (req: AuthRequest, res) => {
  const pendencia = await prisma.pendenciaExterna.findUnique({ where: { id: req.params.id }, include: { atividade: true, demanda: { select: { solicitanteId: true } } } })
  if (!pendencia) throw new AppError('Pendência não encontrada', 404)
  if (pendencia.atividade) await assertPodeGerenciarPendencia(req, pendencia.atividade)
  else if (req.user!.role !== 'MASTER' && pendencia.demanda.solicitanteId !== req.user!.id) {
    throw new AppError('Você não possui permissão para acessar este conteúdo.', 403)
  }

  await prisma.pendenciaExterna.delete({ where: { id: pendencia.id } })
  await registrarHistorico(pendencia.demandaId, req.user!.id, 'PENDENCIA_EXTERNA', `Pendência de ${pendencia.orgao} removida`)
  await reavaliarAguardandoTerceiro(pendencia.demandaId, req.user!.id)

  res.json({ message: 'Pendência removida' })
})

// ===== Informações pontuais na linha do tempo (Master) =====
// Fatos que a gerência quer deixar registrados na demanda sem criar uma atividade — entram no
// Resumo da demanda e no Relatório Geral como informação complementar.

function validarTextoInformacao(texto: unknown): string {
  const limpo = typeof texto === 'string' ? texto.trim() : ''
  if (!limpo) throw new AppError('Escreva a informação a ser registrada')
  if (limpo.length > MAX_CHARS_INFORMACAO) throw new AppError(`A informação pode ter no máximo ${MAX_CHARS_INFORMACAO} caracteres`)
  return limpo
}

demandasRouter.post('/:id/informacoes', requireMaster, async (req: AuthRequest, res) => {
  const texto = validarTextoInformacao(req.body.texto)
  const demanda = await prisma.demanda.findUnique({ where: { id: req.params.id } })
  if (!demanda) throw new AppError('Demanda não encontrada', 404)
  const registro = await prisma.historicoDemanda.create({
    data: { demandaId: demanda.id, userId: req.user!.id, acao: ACAO_INFORMACAO, descricao: texto },
  })
  res.status(201).json({ ...registro, autorNome: req.user!.name })
})

demandasRouter.put('/informacoes/:historicoId', requireMaster, async (req: AuthRequest, res) => {
  const texto = validarTextoInformacao(req.body.texto)
  const registro = await prisma.historicoDemanda.findUnique({ where: { id: req.params.historicoId } })
  if (!registro || registro.acao !== ACAO_INFORMACAO) throw new AppError('Informação não encontrada', 404)
  const atualizado = await prisma.historicoDemanda.update({ where: { id: registro.id }, data: { descricao: texto } })
  res.json(atualizado)
})

demandasRouter.delete('/informacoes/:historicoId', requireMaster, async (req: AuthRequest, res) => {
  const registro = await prisma.historicoDemanda.findUnique({ where: { id: req.params.historicoId } })
  if (!registro || registro.acao !== ACAO_INFORMACAO) throw new AppError('Informação não encontrada', 404)
  await prisma.historicoDemanda.delete({ where: { id: registro.id } })
  res.json({ message: 'Informação removida' })
})

// ===== Comentários (com menção simples @Nome) =====

demandasRouter.post('/:demandaId/comentarios', async (req: AuthRequest, res) => {
  const { texto } = req.body
  if (!texto?.trim()) throw new AppError('Comentário não pode ser vazio')

  const demanda = await prisma.demanda.findUnique({ where: { id: req.params.demandaId } })
  if (!demanda) throw new AppError('Demanda não encontrada', 404)

  const comentario = await prisma.comentario.create({
    data: { demandaId: demanda.id, userId: req.user!.id, texto: texto.trim() },
    include: { user: { select: { id: true, name: true } } },
  })

  await registrarHistorico(demanda.id, req.user!.id, 'COMENTARIO', `${comentario.user.name} comentou: "${texto.trim().slice(0, 80)}${texto.length > 80 ? '...' : ''}"`)

  // Menção simples: @Nome (ou parte do nome) dispara notificação para o usuário mencionado
  const mencoes = [...texto.matchAll(/@([\wÀ-ÿ]+(?:\s[\wÀ-ÿ]+)?)/g)].map(m => m[1])
  if (mencoes.length > 0) {
    const usuarios = await prisma.user.findMany({ where: { active: true } })
    const mencionados = new Set<string>()
    for (const nome of mencoes) {
      const encontrado = usuarios.find(u => u.name.toLowerCase().includes(nome.toLowerCase()) && u.id !== req.user!.id)
      if (encontrado) mencionados.add(encontrado.id)
    }
    for (const userId of mencionados) {
      await notificar(userId, 'MENCAO_COMENTARIO', `${comentario.user.name} mencionou você em um comentário (GEP ${demanda.gepNumero}/${demanda.gepAno})`, { demandaId: demanda.id })
    }
  }

  res.status(201).json(comentario)
})

demandasRouter.delete('/comentarios/:id', async (req: AuthRequest, res) => {
  const comentario = await prisma.comentario.findUnique({ where: { id: req.params.id } })
  if (!comentario) throw new AppError('Comentário não encontrado', 404)
  if (req.user!.role !== 'MASTER' && comentario.userId !== req.user!.id) {
    throw new AppError('Somente quem escreveu o comentário (ou o Master) pode removê-lo', 403)
  }
  await prisma.comentario.delete({ where: { id: comentario.id } })
  res.json({ message: 'Comentário removido' })
})

