import { Router, Response } from 'express'
import { authenticate, requireMaster, AuthRequest } from '../middleware/auth'
import { AppError } from '../middleware/errorHandler'
import { validarAno } from '../domain/relatorioAnual'
import { carregarDadosWord, estadoDoPreparo, iniciarPreparo, obterConfig, preparoEmExecucao, salvarConfig } from '../relatorioAnual/job'
import { montarWordAnual } from '../relatorioAnual/word'
import { dataBrasilia, formatDate } from './relatorios.routes'

// Relatório Anual — Relatório Executivo das Ações e Resultados (C.I. nº 135/2026 - SEPLAG).
// Restrito ao Master, como toda a área de Relatórios.
export const relatorioAnualRouter = Router()
relatorioAnualRouter.use(authenticate)
relatorioAnualRouter.use(requireMaster)

function anoDaRequisicao(valor: unknown): number {
  const anoAtual = Number(dataBrasilia(new Date()).slice(0, 4))
  const ano = validarAno(valor, anoAtual)
  if (ano === null) throw new AppError('Ano inválido')
  return ano
}

relatorioAnualRouter.get('/config', async (_req: AuthRequest, res: Response) => {
  res.json(await obterConfig())
})

relatorioAnualRouter.put('/config', async (req: AuthRequest, res: Response) => {
  res.json(await salvarConfig(req.body ?? {}))
})

// Etapa 1: analisa as ações do ano com a IA em segundo plano (pode levar alguns minutos na
// primeira vez; depois reaproveita o que não mudou).
relatorioAnualRouter.post('/preparar', async (req: AuthRequest, res: Response) => {
  const ano = anoDaRequisicao(req.body?.ano)
  const emExecucao = estadoDoPreparo(ano)?.estado === 'EM_ANDAMENTO'
  if (!emExecucao && preparoEmExecucao()) throw new AppError('Já existe um relatório anual sendo preparado. Aguarde a conclusão.', 409)
  res.status(202).json(iniciarPreparo(ano))
})

relatorioAnualRouter.get('/status', async (req: AuthRequest, res: Response) => {
  const ano = anoDaRequisicao(req.query.ano)
  res.json(estadoDoPreparo(ano) ?? { ano, estado: 'NAO_INICIADO', total: 0, feito: 0, etapa: '' })
})

// Etapa 2: monta o documento Word a partir do conteúdo já preparado.
relatorioAnualRouter.get('/word', async (req: AuthRequest, res: Response) => {
  const ano = anoDaRequisicao(req.query.ano)
  if (estadoDoPreparo(ano)?.estado === 'EM_ANDAMENTO') throw new AppError('O relatório ainda está sendo preparado', 409)
  const dados = await carregarDadosWord(ano)
  const buffer = await montarWordAnual(dados, req.user!.name, formatDate(new Date()))
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  res.setHeader('Content-Disposition', `attachment; filename=relatorio_anual_${ano}.docx`)
  res.send(buffer)
})
