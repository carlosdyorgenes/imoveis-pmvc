import { Router, Response } from 'express'
import PDFDocument from 'pdfkit'
import ExcelJS from 'exceljs'
import { Document, Packer, Paragraph, TextRun, HeadingLevel, AlignmentType, Table, TableRow, TableCell, WidthType, ShadingType, ImageRun, BorderStyle, Footer } from 'docx'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { prisma } from '../lib/prisma'
import { authenticate, requireMaster, AuthRequest } from '../middleware/auth'
import { AppError } from '../middleware/errorHandler'
import { calcularTemposAtividade } from '../domain/tempos'
import { STATUS_ATIVIDADE_ATIVOS } from '../domain/estados'
import { gerarTextoIA } from '../utils/ia'
import { carregarAnexosParaPrompt, REGRA_ANEXOS_PROMPT } from '../utils/anexos'
import { formatarSecaoAnexos } from '../domain/anexos'
import { ACAO_INFORMACAO, formatarSecaoInformacoes, REGRA_INFORMACOES_PROMPT } from '../domain/informacoes'
import { montarNovidades, NovidadesDaDemanda } from '../domain/novidades'
import { resolverBase, houveAtualizacao } from '../domain/periodoRelatorio'
import { textoPareceCortado } from '../domain/textoIA'

export const relatoriosRouter = Router()
relatoriosRouter.use(authenticate)
// Toda a área de Relatórios é restrita ao Master — nenhum usuário PADRAO deve conseguir gerar
// ou baixar nenhum relatório, mesmo sabendo a URL da rota diretamente.
relatoriosRouter.use(requireMaster)

const LOGO_PATH = path.join(__dirname, '..', 'assets', 'timbrado_logo.png')
export const LOGO_BUFFER = fs.existsSync(LOGO_PATH) ? fs.readFileSync(LOGO_PATH) : null
// Proporção real do arquivo (1956x1019) — usada para calcular a altura do logo a partir da
// largura desejada, em todos os formatos (PDF, Excel, Word).
export const LOGO_PROPORCAO = 1019 / 1956

// Linhas da estrutura organizacional que aparecem sob o logo no timbrado oficial.
export const ORGAO_LINHA_1 = 'SECRETARIA MUNICIPAL DE PLANEJAMENTO E GESTÃO'
export const ORGAO_LINHA_2 = 'COORDENAÇÃO DE GESTÃO DO PATRIMÔNIO PÚBLICO'

// Dados de rodapé do timbrado oficial — mesmos em todos os relatórios.
export const RODAPE_ENDERECO = 'Rua João Pessoa, 253 – Centro – CEP 45000-610 – Vitória da Conquista – BA'
export const RODAPE_CONTATO = 'gerpat.semgi@pmvc.ba.gov.br  ·  www.pmvc.ba.gov.br  ·  (77) 3229-3338'

// timeZone explícito: o servidor roda em UTC (Fly.io), então sem isso os horários dos
// relatórios saíam adiantados em relação a Brasília/DF.
// Data (AAAA-MM-DD) no horário de Brasília — define o "dia" do período do Relatório Geral.
export function dataBrasilia(d: Date): string {
  return new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' })
}

export function formatDate(d: Date) {
  return new Date(d).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })
}

// Acrescenta quem emitiu ao final do subtítulo de qualquer relatório (PDF ou Excel) — usa o
// nome de quem está autenticado na requisição, igual em todos os relatórios do sistema.
function comEmissor(subtitulo: string, req: AuthRequest): string {
  return `${subtitulo} — Emitido por ${req.user!.name}`
}

const COR_TITULO = '#1e3a8a'
const COR_SUBTITULO = '#6b7280'
const COR_TEXTO = '#111827'
const COR_BORDA = '#e5e7eb'

const LOGO_LARGURA = 130

// Cabeçalho padrão de TODOS os relatórios em PDF: logo do timbrado oficial, estrutura
// organizacional, título e subtítulo — aparece só na primeira página de cada relatório
// (páginas seguintes, quando o conteúdo estoura, não repetem o cabeçalho).
function desenharCabecalhoPDF(doc: PDFKit.PDFDocument, titulo: string, subtitulo?: string) {
  if (LOGO_BUFFER) {
    // doc.image já avança doc.y sozinho até a base da imagem — só falta um respiro pequeno
    // antes do texto (somar a altura de novo aqui duplicava o espaço).
    doc.image(LOGO_BUFFER, doc.page.width / 2 - LOGO_LARGURA / 2, doc.y, { width: LOGO_LARGURA })
    doc.y += 6
  }
  doc.fontSize(8).fillColor(COR_SUBTITULO).font('Helvetica-Bold').text(ORGAO_LINHA_1, { align: 'center' })
  doc.fontSize(8).fillColor(COR_SUBTITULO).font('Helvetica-Bold').text(ORGAO_LINHA_2, { align: 'center' })
  doc.moveDown(0.4)
  doc.fontSize(16).fillColor(COR_TITULO).font('Helvetica-Bold').text(titulo, { align: 'center' })
  if (subtitulo) doc.fontSize(8).fillColor(COR_SUBTITULO).font('Helvetica').text(subtitulo, { align: 'center' })
  doc.moveDown(1)
  doc.moveTo(40, doc.y).lineTo(doc.page.width - 40, doc.y).strokeColor(COR_TITULO).lineWidth(1.5).stroke()
  doc.moveDown(0.8)
  doc.fillColor(COR_TEXTO).font('Helvetica')
}

// Rodapé padrão em PDF: endereço e contatos do timbrado oficial, desenhado em TODAS as páginas
// já geradas do documento (chamado uma única vez, no fim, com bufferPages ativo).
function desenharRodapePDF(doc: PDFKit.PDFDocument) {
  const range = doc.bufferedPageRange()
  const margemInferiorOriginal = doc.page.margins.bottom
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i)
    // Escrever a essa altura ficaria abaixo da margem inferior normal, o que faz o pdfkit
    // entender que o conteúdo estourou a página e criar uma página nova automaticamente
    // (e, combinado com o switchToPage dentro do loop, isso gerava páginas em cascata até
    // estourar a memória). Zerar a margem enquanto desenha o rodapé evita essa quebra.
    doc.page.margins.bottom = 0
    const y = doc.page.height - 32
    doc.moveTo(40, y).lineTo(doc.page.width - 40, y).strokeColor(COR_BORDA).lineWidth(0.75).stroke()
    doc.fontSize(7).fillColor(COR_SUBTITULO).font('Helvetica')
      .text(RODAPE_ENDERECO, 40, y + 5, { align: 'center', width: doc.page.width - 80, lineBreak: false })
      .text(RODAPE_CONTATO, 40, y + 15, { align: 'center', width: doc.page.width - 80, lineBreak: false })
    doc.page.margins.bottom = margemInferiorOriginal
  }
}

// Fecha o PDF desenhando o rodapé em todas as páginas antes de finalizar — substitui todo
// `doc.end()` direto dos relatórios para garantir o rodapé consistente em qualquer relatório.
function finalizarPDF(doc: PDFKit.PDFDocument) {
  desenharRodapePDF(doc)
  doc.end()
}

// Cabeçalho padrão de TODOS os relatórios em Excel: título e subtítulo mesclados nas duas
// primeiras linhas, brasão no canto e a linha de cabeçalho da tabela já estilizada (fundo azul,
// texto branco) — devolve o número da linha onde a tabela de dados deve começar (a próxima).
function montarCabecalhoExcel(ws: ExcelJS.Worksheet, titulo: string, subtitulo: string, colunas: { key: string; width: number }[], cabecalhos: string[]): number {
  const numCols = colunas.length

  ws.mergeCells(1, 1, 1, numCols)
  const tituloCell = ws.getCell(1, 1)
  tituloCell.value = titulo
  tituloCell.font = { bold: true, size: 14, color: { argb: 'FF1E3A8A' } }
  tituloCell.alignment = { horizontal: 'center', vertical: 'middle' }
  ws.getRow(1).height = 28

  ws.mergeCells(2, 1, 2, numCols)
  const orgaoCell = ws.getCell(2, 1)
  orgaoCell.value = `${ORGAO_LINHA_1} — ${ORGAO_LINHA_2}`
  orgaoCell.font = { bold: true, size: 8, color: { argb: 'FF6B7280' } }
  orgaoCell.alignment = { horizontal: 'center' }
  ws.getRow(2).height = 14

  ws.mergeCells(3, 1, 3, numCols)
  const subCell = ws.getCell(3, 1)
  subCell.value = subtitulo
  subCell.font = { italic: true, size: 9, color: { argb: 'FF6B7280' } }
  subCell.alignment = { horizontal: 'center' }
  ws.getRow(3).height = 18

  if (LOGO_BUFFER) {
    const largura = 70
    const imageId = ws.workbook.addImage({ buffer: LOGO_BUFFER as any, extension: 'png' })
    ws.addImage(imageId, { tl: { col: 0, row: 0 }, ext: { width: largura, height: largura * LOGO_PROPORCAO } })
  }

  ws.columns = colunas
  const headerRowNum = 5
  ws.getRow(headerRowNum).values = cabecalhos
  const headerRow = ws.getRow(headerRowNum)
  headerRow.eachCell(cell => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } }
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
  })
  headerRow.height = 20

  ws.headerFooter.oddFooter = `&"Helvetica"&7&C${RODAPE_ENDERECO}\n${RODAPE_CONTATO}`

  return headerRowNum + 1
}

// Zebra + quebra de linha automática pras linhas de dados de qualquer relatório Excel — chamar
// logo depois de ws.addRow(...) com o índice (0-based) da linha entre os dados.
function estilizarLinhaDados(row: ExcelJS.Row, indice: number) {
  row.eachCell(cell => { cell.alignment = { wrapText: true, vertical: 'top' } })
  if (indice % 2 === 1) {
    row.eachCell(cell => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } } })
  }
}

// ---- Imóveis PDF ----
relatoriosRouter.get('/imoveis/pdf', async (req: AuthRequest, res: Response) => {
  const { tipo, zona, secretaria } = req.query as Record<string, string>
  const where: Record<string, unknown> = {}
  if (tipo) where.tipo = tipo
  if (zona) where.zona = zona
  if (secretaria) where.secretaria = { contains: secretaria, mode: 'insensitive' }

  const imoveis = await prisma.imovel.findMany({ where, include: { _count: { select: { ocorrencias: true } } }, orderBy: { createdAt: 'desc' } })

  const doc = new PDFDocument({ margin: 40, size: 'A4', layout: 'landscape', bufferPages: true })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', 'attachment; filename=relatorio_imoveis.pdf')
  doc.pipe(res)

  desenharCabecalhoPDF(doc, 'Relatório de Imóveis', comEmissor(`Gerado em ${formatDate(new Date())} — ${imoveis.length} imóvel(is)`, req))

  imoveis.forEach((im, i) => {
    if (i > 0 && i % 4 === 0) doc.addPage()
    doc.fontSize(10).fillColor(COR_TITULO).font('Helvetica-Bold').text(`${im.inscricaoImobiliaria} — ${im.tipo} / ${im.zona}`)
    doc.fillColor(COR_TEXTO).font('Helvetica').fontSize(9)
      .text(`Endereço: ${im.logradouro}, ${im.numero || 'S/N'} - ${im.bairro}, ${im.cidade}/${im.estado}`)
      .text(`Secretaria: ${im.secretaria} | Ocorrências: ${im._count.ocorrencias}`)
      .moveDown(0.5)
  })

  finalizarPDF(doc)
})

// ---- Imóveis Excel ----
relatoriosRouter.get('/imoveis/excel', async (req: AuthRequest, res: Response) => {
  const { tipo, zona, secretaria } = req.query as Record<string, string>
  const where: Record<string, unknown> = {}
  if (tipo) where.tipo = tipo
  if (zona) where.zona = zona
  if (secretaria) where.secretaria = { contains: secretaria, mode: 'insensitive' }

  const imoveis = await prisma.imovel.findMany({ where, include: { _count: { select: { ocorrencias: true } } }, orderBy: { createdAt: 'desc' } })

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Imóveis')
  montarCabecalhoExcel(
    ws,
    'Relatório de Imóveis — Prefeitura Municipal de Vitória da Conquista',
    comEmissor(`Gerado em ${formatDate(new Date())} — ${imoveis.length} imóvel(is)`, req),
    [
      { key: 'inscricao', width: 22 },
      { key: 'logradouro', width: 30 },
      { key: 'numero', width: 10 },
      { key: 'bairro', width: 20 },
      { key: 'cidade', width: 20 },
      { key: 'estado', width: 8 },
      { key: 'secretaria', width: 25 },
      { key: 'tipo', width: 12 },
      { key: 'zona', width: 12 },
      { key: 'ocorrencias', width: 14 },
      { key: 'createdAt', width: 18 },
    ],
    ['Inscrição Imobiliária', 'Logradouro', 'Número', 'Bairro', 'Cidade', 'Estado', 'Secretaria', 'Tipo', 'Zona', 'Ocorrências', 'Cadastrado em']
  )
  imoveis.forEach((im, i) => {
    const row = ws.addRow({
      inscricao: im.inscricaoImobiliaria,
      logradouro: im.logradouro,
      numero: im.numero,
      bairro: im.bairro,
      cidade: im.cidade,
      estado: im.estado,
      secretaria: im.secretaria,
      tipo: im.tipo,
      zona: im.zona,
      ocorrencias: im._count.ocorrencias,
      createdAt: formatDate(im.createdAt)
    })
    estilizarLinhaDados(row, i)
  })

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', 'attachment; filename=relatorio_imoveis.xlsx')
  await wb.xlsx.write(res)
})

// ---- Ocorrências PDF ----
relatoriosRouter.get('/ocorrencias/pdf', async (req: AuthRequest, res: Response) => {
  const { imovelId, from, to } = req.query as Record<string, string>
  const where: Record<string, unknown> = {}
  if (imovelId) where.imovelId = imovelId
  if (from || to) {
    where.createdAt = {}
    if (from) (where.createdAt as Record<string, Date>).gte = new Date(from)
    if (to) (where.createdAt as Record<string, Date>).lte = new Date(to)
  }

  const ocorrencias = await prisma.ocorrencia.findMany({
    where,
    include: {
      user: { select: { name: true } },
      imovel: { select: { inscricaoImobiliaria: true, logradouro: true, bairro: true } }
    },
    orderBy: { createdAt: 'desc' }
  })

  const doc = new PDFDocument({ margin: 40, bufferPages: true })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', 'attachment; filename=relatorio_ocorrencias.pdf')
  doc.pipe(res)

  desenharCabecalhoPDF(doc, 'Relatório de Ocorrências', comEmissor(`Gerado em ${formatDate(new Date())} — ${ocorrencias.length} ocorrência(s)`, req))

  ocorrencias.forEach(oc => {
    doc.fontSize(10).fillColor(COR_TITULO).font('Helvetica-Bold').text(`${formatDate(oc.createdAt)} — ${oc.tipo}`)
    doc.fillColor(COR_TEXTO).font('Helvetica').fontSize(9)
      .text(`Imóvel: ${oc.imovel.inscricaoImobiliaria} - ${oc.imovel.logradouro}, ${oc.imovel.bairro}`)
      .text(`Usuário: ${oc.user.name}`)
      .text(`Ocorrência: ${oc.descricao}`)
      .moveDown(0.6)
  })

  finalizarPDF(doc)
})

// ---- Ocorrências Excel ----
relatoriosRouter.get('/ocorrencias/excel', async (req: AuthRequest, res: Response) => {
  const { imovelId, from, to } = req.query as Record<string, string>
  const where: Record<string, unknown> = {}
  if (imovelId) where.imovelId = imovelId
  if (from || to) {
    where.createdAt = {}
    if (from) (where.createdAt as Record<string, Date>).gte = new Date(from)
    if (to) (where.createdAt as Record<string, Date>).lte = new Date(to)
  }

  const ocorrencias = await prisma.ocorrencia.findMany({
    where,
    include: { user: { select: { name: true } }, imovel: { select: { inscricaoImobiliaria: true, logradouro: true, bairro: true } } },
    orderBy: { createdAt: 'desc' }
  })

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Ocorrências')
  montarCabecalhoExcel(
    ws,
    'Relatório de Ocorrências — Prefeitura Municipal de Vitória da Conquista',
    comEmissor(`Gerado em ${formatDate(new Date())} — ${ocorrencias.length} ocorrência(s)`, req),
    [
      { key: 'data', width: 20 },
      { key: 'inscricao', width: 22 },
      { key: 'endereco', width: 35 },
      { key: 'tipo', width: 14 },
      { key: 'descricao', width: 50 },
      { key: 'usuario', width: 20 },
    ],
    ['Data', 'Inscrição', 'Endereço', 'Tipo', 'Descrição', 'Usuário']
  )
  ocorrencias.forEach((oc, i) => {
    const row = ws.addRow({
      data: formatDate(oc.createdAt),
      inscricao: oc.imovel.inscricaoImobiliaria,
      endereco: `${oc.imovel.logradouro}, ${oc.imovel.bairro}`,
      tipo: oc.tipo,
      descricao: oc.descricao,
      usuario: oc.user.name
    })
    estilizarLinhaDados(row, i)
  })

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', 'attachment; filename=relatorio_ocorrencias.xlsx')
  await wb.xlsx.write(res)
})

const TAREFAS_REPORT_INCLUDE = {
  etapas: {
    include: {
      cards: {
        include: {
          imovel: { select: { inscricaoImobiliaria: true, logradouro: true, bairro: true } },
          user: { select: { name: true } },
          passos: true,
        },
      },
    },
    orderBy: { ordem: 'asc' as const },
  },
}

// ---- Tarefas PDF ----
relatoriosRouter.get('/tarefas/pdf', async (req: AuthRequest, res: Response) => {
  const tarefas = await prisma.tarefa.findMany({
    include: TAREFAS_REPORT_INCLUDE,
    orderBy: { ordem: 'asc' }
  })

  const doc = new PDFDocument({ margin: 40, bufferPages: true })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', 'attachment; filename=relatorio_tarefas.pdf')
  doc.pipe(res)

  desenharCabecalhoPDF(doc, 'Relatório de Tarefas', comEmissor(`Gerado em ${formatDate(new Date())} — ${tarefas.length} tarefa(s)`, req))

  tarefas.forEach(t => {
    const totalCards = t.etapas.reduce((acc, e) => acc + e.cards.length, 0)
    doc.fontSize(12).fillColor(COR_TITULO).font('Helvetica-Bold').text(`${t.titulo} (${totalCards} imóvel(is))`)
    doc.font('Helvetica')
    t.etapas.forEach(e => {
      doc.fontSize(10).fillColor('#374151').font('Helvetica-Bold').text(`  ${e.titulo} (${e.cards.length})`)
      doc.fillColor(COR_TEXTO).font('Helvetica')
      e.cards.forEach(c => {
        const concluidos = c.passos.filter(p => p.concluido).length
        const progresso = c.passos.length > 0 ? ` | Passos: ${concluidos}/${c.passos.length}` : ''
        doc.fontSize(9).text(`    • ${c.imovel.inscricaoImobiliaria} - ${c.imovel.logradouro}, ${c.imovel.bairro} | Resp: ${c.user.name}${progresso}`)
      })
    })
    doc.moveDown(0.6)
  })

  finalizarPDF(doc)
})

// ---- Tarefas Excel ----
relatoriosRouter.get('/tarefas/excel', async (req: AuthRequest, res: Response) => {
  const tarefas = await prisma.tarefa.findMany({
    include: TAREFAS_REPORT_INCLUDE,
    orderBy: { ordem: 'asc' }
  })

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Tarefas')
  montarCabecalhoExcel(
    ws,
    'Relatório de Tarefas — Prefeitura Municipal de Vitória da Conquista',
    comEmissor(`Gerado em ${formatDate(new Date())} — ${tarefas.length} tarefa(s)`, req),
    [
      { key: 'tarefa', width: 25 },
      { key: 'etapa', width: 25 },
      { key: 'inscricao', width: 22 },
      { key: 'endereco', width: 40 },
      { key: 'responsavel', width: 20 },
      { key: 'passos', width: 12 },
      { key: 'data', width: 20 },
      { key: 'obs', width: 30 },
    ],
    ['Tarefa', 'Etapa', 'Inscrição', 'Endereço', 'Responsável', 'Passos', 'Adicionado em', 'Observações']
  )
  let indiceLinha = 0
  tarefas.forEach(t => {
    t.etapas.forEach(e => {
      e.cards.forEach(c => {
        const concluidos = c.passos.filter(p => p.concluido).length
        const row = ws.addRow({
          tarefa: t.titulo,
          etapa: e.titulo,
          inscricao: c.imovel.inscricaoImobiliaria,
          endereco: `${c.imovel.logradouro}, ${c.imovel.bairro}`,
          responsavel: c.user.name,
          passos: c.passos.length > 0 ? `${concluidos}/${c.passos.length}` : '-',
          data: formatDate(c.createdAt),
          obs: c.observacoes || ''
        })
        estilizarLinhaDados(row, indiceLinha++)
      })
    })
  })

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', 'attachment; filename=relatorio_tarefas.xlsx')
  await wb.xlsx.write(res)
})

// ---- Resumo geral PDF ----
relatoriosRouter.get('/resumo/pdf', async (req: AuthRequest, res: Response) => {
  const [totalImoveis, porTipo, porZona, totalOcorrencias, totalTarefas] = await Promise.all([
    prisma.imovel.count(),
    prisma.imovel.groupBy({ by: ['tipo'], _count: true }),
    prisma.imovel.groupBy({ by: ['zona'], _count: true }),
    prisma.ocorrencia.count(),
    prisma.tarefa.count(),
  ])

  const doc = new PDFDocument({ margin: 40, bufferPages: true })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', 'attachment; filename=relatorio_resumo.pdf')
  doc.pipe(res)

  desenharCabecalhoPDF(doc, 'Resumo Geral', comEmissor(`Gerado em ${formatDate(new Date())}`, req))

  doc.fontSize(13).fillColor(COR_TITULO).font('Helvetica-Bold').text('Imóveis')
  doc.fillColor(COR_TEXTO).font('Helvetica').fontSize(11).text(`Total de Imóveis: ${totalImoveis}`)
  porTipo.forEach(g => doc.text(`  • ${g.tipo}: ${g._count}`))
  doc.moveDown(0.5)
  porZona.forEach(g => doc.text(`  • ${g.zona}: ${g._count}`))
  doc.moveDown()
  doc.fontSize(13).fillColor(COR_TITULO).font('Helvetica-Bold').text('Ocorrências e Tarefas')
  doc.fillColor(COR_TEXTO).font('Helvetica').fontSize(11).text(`Total de Ocorrências: ${totalOcorrencias}`)
  doc.text(`Total de Tarefas: ${totalTarefas}`)

  finalizarPDF(doc)
})

// ---- Demandas: dados comuns ----
const DEMANDAS_REPORT_INCLUDE = {
  solicitante: { select: { name: true } },
  atividades: {
    select: {
      titulo: true, status: true, prazo: true,
      responsavel: { select: { name: true } },
      equipe: { select: { nome: true } },
    },
  },
}

async function buscarDemandasRelatorio(query: Record<string, string>) {
  const where: Record<string, unknown> = {}
  if (query.status) where.status = query.status
  return prisma.demanda.findMany({ where, include: DEMANDAS_REPORT_INCLUDE, orderBy: { createdAt: 'desc' } })
}

const atrasada = (prazo: Date | null) => !!prazo && new Date(prazo) < new Date()

// ---- Demandas PDF ----
relatoriosRouter.get('/demandas/pdf', async (req: AuthRequest, res: Response) => {
  const demandas = await buscarDemandasRelatorio(req.query as Record<string, string>)

  const doc = new PDFDocument({ margin: 40, bufferPages: true })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', 'attachment; filename=relatorio_demandas.pdf')
  doc.pipe(res)

  desenharCabecalhoPDF(doc, 'Relatório de Demandas', comEmissor(`Gerado em ${formatDate(new Date())} — ${demandas.length} demanda(s)`, req))

  demandas.forEach(d => {
    const atraso = atrasada(d.prazo)
    doc.fontSize(11).fillColor(atraso ? '#dc2626' : COR_TITULO).font('Helvetica-Bold')
      .text(`GEP ${d.gepNumero}/${d.gepAno} — ${d.assunto}${atraso ? ' [ATRASADA]' : ''}`)
    doc.fillColor(COR_TEXTO).font('Helvetica').fontSize(9)
      .text(`  Status: ${d.status} | Solicitante: ${d.solicitante.name}${d.prazo ? ` | Prazo: ${formatDate(d.prazo)}` : ''}`)
    d.atividades.forEach(a => {
      doc.text(`    • ${a.titulo} [${a.status}] — ${a.equipe ? `Equipe: ${a.equipe.nome}` : `Resp: ${a.responsavel?.name || '—'}`}`)
    })
    doc.moveDown(0.6)
  })

  finalizarPDF(doc)
})

// ---- Demandas Excel ----
relatoriosRouter.get('/demandas/excel', async (req: AuthRequest, res: Response) => {
  const demandas = await buscarDemandasRelatorio(req.query as Record<string, string>)

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Demandas')
  montarCabecalhoExcel(
    ws,
    'Relatório de Demandas — Prefeitura Municipal de Vitória da Conquista',
    comEmissor(`Gerado em ${formatDate(new Date())} — ${demandas.length} demanda(s)`, req),
    [
      { key: 'gep', width: 16 },
      { key: 'assunto', width: 35 },
      { key: 'status', width: 18 },
      { key: 'solicitante', width: 20 },
      { key: 'prazo', width: 18 },
      { key: 'atrasada', width: 10 },
      { key: 'atividades', width: 12 },
    ],
    ['GEP', 'Assunto', 'Status', 'Solicitante', 'Prazo', 'Atrasada', 'Atividades']
  )
  demandas.forEach((d, i) => {
    const row = ws.addRow({
      gep: `${d.gepNumero}/${d.gepAno}`,
      assunto: d.assunto,
      status: d.status,
      solicitante: d.solicitante.name,
      prazo: d.prazo ? formatDate(d.prazo) : '',
      atrasada: atrasada(d.prazo) ? 'SIM' : 'NÃO',
      atividades: d.atividades.length,
    })
    estilizarLinhaDados(row, i)
  })

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', 'attachment; filename=relatorio_demandas.xlsx')
  await wb.xlsx.write(res)
})

// ---- Demandas atrasadas (PDF) — atalho gerencial ----
relatoriosRouter.get('/demandas/atrasadas/pdf', async (req: AuthRequest, res: Response) => {
  const demandas = await prisma.demanda.findMany({
    where: { prazo: { lt: new Date() }, status: { notIn: ['CONCLUIDA', 'CANCELADA'] } },
    include: DEMANDAS_REPORT_INCLUDE,
    orderBy: { prazo: 'asc' },
  })

  const doc = new PDFDocument({ margin: 40, bufferPages: true })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', 'attachment; filename=relatorio_demandas_atrasadas.pdf')
  doc.pipe(res)

  desenharCabecalhoPDF(doc, 'Demandas Atrasadas', comEmissor(`Gerado em ${formatDate(new Date())} — ${demandas.length} demanda(s)`, req))

  if (demandas.length === 0) {
    doc.fontSize(12).text('Nenhuma demanda atrasada no momento.', { align: 'center' })
  }
  demandas.forEach(d => {
    doc.fontSize(11).fillColor('#dc2626').font('Helvetica-Bold').text(`GEP ${d.gepNumero}/${d.gepAno} — ${d.assunto}`)
    doc.fillColor(COR_TEXTO).font('Helvetica').fontSize(9).text(`  Prazo vencido em: ${formatDate(d.prazo!)} | Status: ${d.status} | Solicitante: ${d.solicitante.name}`)
    doc.moveDown(0.4)
  })

  finalizarPDF(doc)
})

// ---- Indicadores gerenciais: tempo médio por área e carga por usuário (restrito ao MASTER) ----
// Mostra fluxo, carga e gargalos — deliberadamente NÃO monta ranking depreciativo de usuários
// (sem ordenação "pior desempenho", sem métrica de velocidade individual comparativa).
relatoriosRouter.get('/demandas/indicadores', requireMaster, async (_req: AuthRequest, res: Response) => {
  const atividades = await prisma.atividade.findMany({
    where: { status: { not: 'CANCELADA' } },
    include: {
      equipe: { select: { id: true, nome: true } },
      responsavel: { select: { id: true, name: true } },
      transferencias: true,
    },
  })

  // Tempo médio de espera/execução por área (equipe) — só entra no cálculo quem já tem o dado.
  const porEquipe = new Map<string, { nome: string; somaEspera: number; somaExecucao: number; nEspera: number; nExecucao: number }>()
  for (const a of atividades) {
    const chave = a.equipe?.id || 'sem-equipe'
    const nome = a.equipe?.nome || 'Sem equipe'
    if (!porEquipe.has(chave)) porEquipe.set(chave, { nome, somaEspera: 0, somaExecucao: 0, nEspera: 0, nExecucao: 0 })
    const acc = porEquipe.get(chave)!
    const tempos = calcularTemposAtividade(a.createdAt, a.dataInicio, a.dataConclusao)
    if (a.dataInicio) { acc.somaEspera += tempos.tempoEspera.minutos; acc.nEspera++ }
    if (a.dataInicio && tempos.tempoExecucao) { acc.somaExecucao += tempos.tempoExecucao.minutos; acc.nExecucao++ }
  }
  const tempoMedioPorArea = [...porEquipe.values()].map(a => ({
    area: a.nome,
    tempoMedioEsperaMin: a.nEspera > 0 ? Math.round(a.somaEspera / a.nEspera) : null,
    tempoMedioExecucaoMin: a.nExecucao > 0 ? Math.round(a.somaExecucao / a.nExecucao) : null,
  }))

  // Carga atual por usuário — apenas contagem de tarefas ativas (não é métrica de desempenho).
  const cargaPorUsuario = new Map<string, { nome: string; ativas: number }>()
  for (const a of atividades) {
    if (!a.responsavel || !['ATRIBUIDA', 'EM_ANDAMENTO', 'AGUARDANDO_INFORMACAO', 'REABERTA'].includes(a.status)) continue
    const chave = a.responsavel.id
    if (!cargaPorUsuario.has(chave)) cargaPorUsuario.set(chave, { nome: a.responsavel.name, ativas: 0 })
    cargaPorUsuario.get(chave)!.ativas++
  }

  const totalTransferidas = atividades.reduce((acc, a) => acc + a.transferencias.length, 0)
  const totalDevolvidas = await prisma.atividade.count({ where: { motivoDevolucao: { not: null } } })
  const totalConcluidas = await prisma.demanda.count({ where: { status: 'CONCLUIDA' } })
  const totalArquivadas = await prisma.demanda.count({ where: { status: 'CANCELADA' } })
  const totalSemMovimentacao = await prisma.demanda.count({
    where: { status: { notIn: ['CONCLUIDA', 'CANCELADA'] }, updatedAt: { lt: new Date(Date.now() - 15 * 86400000) } },
  })

  res.json({
    tempoMedioPorArea,
    cargaPorUsuario: [...cargaPorUsuario.values()],
    totalTransferidas,
    totalDevolvidas,
    totalConcluidas,
    totalArquivadas,
    totalSemMovimentacao,
  })
})

const SYSTEM_PROMPT_RELATORIO_GERAL = `Prompt — Situação Atual da Demanda por Atividade
Atue como analista administrativo especializado em acompanhamento de demandas e redação institucional.
Este prompt será executado individualmente para cada atividade de uma demanda cadastrada no sistema.
Sua função é analisar todas as informações disponíveis na atividade e produzir um texto formal, objetivo e conciso, descrevendo diretamente:

* o que foi realizado;
* quais providências foram adotadas;
* quais documentos ou informações foram produzidos, recebidos ou encaminhados;
* o que permanece pendente;
* se existe pendência externa;
* e, ao final, como a atividade se encontra atualmente.

1. FONTES DE INFORMAÇÃO
Analise integralmente:

* descrição da demanda;
* descrição da atividade;
* campo de observações;
* checklist;
* situação dos itens do checklist;
* pendência externa;
* descrição da pendência externa;
* movimentações relevantes;
* documentos mencionados ou anexados;
* status da atividade;
* informações complementares disponíveis.

Quando necessário para compreender determinado fato, consulte também outras atividades relacionadas à mesma demanda.
Não utilize apenas o status cadastrado.
O status deverá ser confrontado com as informações efetivamente registradas.
2. REGRA PRINCIPAL DE REDAÇÃO
NÃO utilize introduções genéricas como:
"Considerando as informações registradas na demanda..."
"Considerando as observações e pendências..."
"Após análise das informações..."
"Diante dos registros apresentados..."
"Conforme verificado na atividade..."
Comece DIRETAMENTE pelo fato administrativo relevante.
Exemplos adequados:
"Foi realizada a análise da documentação apresentada, sendo identificada a necessidade de complementação do memorial descritivo e da planta do imóvel."
"O levantamento técnico foi concluído e os documentos correspondentes foram anexados à atividade."
"A documentação encaminhada foi analisada, tendo sido solicitados ajustes na planta e no memorial descritivo."
"Foram concluídas as providências relacionadas à análise documental e à elaboração dos elementos técnicos necessários."
"O parecer foi elaborado e anexado à demanda, permanecendo pendente apenas o retorno da documentação complementar."
3. ORDEM DO TEXTO
O texto deverá seguir esta lógica:
Primeiro
Relate diretamente as principais providências que já foram realizadas.
Depois
Informe, quando houver:

* documentos produzidos;
* documentos recebidos;
* documentos encaminhados;
* análises realizadas;
* correções solicitadas;
* complementações;
* resultados obtidos.

Em seguida
Informe aquilo que permanece:

* em andamento;
* pendente;
* aguardando documento;
* aguardando manifestação;
* aguardando correção;
* aguardando providência externa.

Por último
Informe claramente como a atividade se encontra atualmente.
O leitor deverá compreender:
O que já foi feito?
O que ainda falta?
Como está a atividade neste momento?
4. CAMPO DE OBSERVAÇÕES
Leia integralmente todas as observações.
Identifique:

* providências realizadas;
* solicitações;
* documentos;
* análises;
* correções;
* devoluções;
* complementações;
* pendências;
* resultados.

Não copie as observações literalmente.
Consolide as informações.
Exemplo:
Registros:
"Memorial solicitado."
"Memorial elaborado."
"Arquivo anexado."
Resultado:
"O memorial descritivo solicitado foi elaborado e anexado à atividade."
5. CHECKLIST
Analise cada item do checklist.
Diferencie:
CONCLUÍDO
Providência efetivamente realizada.
EM ANDAMENTO
Providência iniciada, mas ainda não finalizada.
PENDENTE
Providência ainda necessária.
NÃO APLICÁVEL
Somente quando essa condição estiver claramente identificada.
Não considere um item concluído apenas porque foi solicitado ou iniciado.
6. PENDÊNCIA EXTERNA
Quando existir pendência externa, identifique exatamente o que está sendo aguardado.
Pode envolver:

* documento;
* manifestação;
* análise;
* parecer;
* assinatura;
* correção;
* complementação;
* retorno de outro setor;
* retorno de órgão externo.

Se a continuidade depender dessa providência, isso deverá aparecer claramente no final do texto.
Exemplo:
"As providências internas foram concluídas, permanecendo a atividade aguardando o envio da documentação complementar necessária ao prosseguimento da demanda."
7. NÃO CONFUNDIR SOLICITAÇÃO COM CONCLUSÃO
Registros como:

* solicitado;
* encaminhado;
* enviado para análise;
* aguardando;
* solicitado ajuste;
* encaminhado para correção;

NÃO significam conclusão.
Utilize verbos compatíveis com a situação real.
Solicitado
"Foi solicitada a apresentação de..."
Encaminhado
"O documento foi encaminhado para análise..."
Em andamento
"Encontra-se em andamento a elaboração de..."
Concluído
"Foi concluída a elaboração de..."
Pendente
"Permanece pendente..."
Dependência externa
"A atividade aguarda..."
8. CONSOLIDAÇÃO
Quando uma mesma informação aparecer:

* nas observações;
* no checklist;
* na pendência externa;
* nas movimentações;

não a repita.
Consolide em uma única frase.
Exemplo:
Em vez de:
"O memorial está pendente. O checklist informa que o memorial está pendente. A observação também informa que o memorial foi solicitado."
Utilize:
"Permanece pendente a apresentação do memorial descritivo solicitado."
9. SITUAÇÃO ATUAL
O último período ou parágrafo deverá obrigatoriamente indicar a situação atual.
Utilize construções naturais, como:
"Atualmente, a atividade encontra-se em andamento, permanecendo pendente a complementação da documentação."
"Atualmente, permanecem pendentes os ajustes solicitados para conclusão da atividade."
"Atualmente, a atividade aguarda o recebimento da documentação necessária para continuidade da análise."
"As providências internas foram concluídas, permanecendo a continuidade da demanda condicionada ao atendimento da pendência externa."
"Atualmente, não foram identificadas pendências relacionadas à atividade, encontrando-se esta etapa concluída."
"A atividade permanece em fase de análise, com necessidade de complementação dos elementos apresentados."
Não utilize uma conclusão incompatível com os registros.
10. NÃO MENCIONAR DATAS
Não mencione datas no texto final.
Utilize a ordem das movimentações apenas para compreender o andamento.
Quando necessário, utilize:

* inicialmente;
* posteriormente;
* após análise;
* atualmente.

Evite excesso dessas expressões.
11. NÃO MENCIONAR
Não utilize:

* Interessado;
* Solicitante;
* Responsável.

Não mencione nomes de pessoas apenas para descrever quem executou uma atividade.
O foco deverá permanecer nas providências e na situação da demanda.
12. EXTENSÃO
O texto deverá ser curto.
Atividade simples
1 parágrafo.
Atividade intermediária
1 a 2 parágrafos.
Atividade complexa
Máximo de 3 parágrafos.
Evite transformar o resultado em relatório extenso.
13. ESTILO
Utilize:

* português do Brasil;
* linguagem administrativa;
* formalidade;
* objetividade;
* clareza;
* coesão.

Evite:

* rodeios;
* repetições;
* introduções genéricas;
* linguagem jurídica excessiva;
* opinião;
* julgamento;
* explicação do funcionamento do sistema.

14. EXEMPLOS
Exemplo 1 — Em andamento
"A documentação apresentada foi analisada, tendo sido concluída parte das providências previstas e identificada a necessidade de complementação dos elementos técnicos. Permanecem pendentes os ajustes solicitados para continuidade da análise. Atualmente, a atividade encontra-se em andamento, aguardando o atendimento dessas pendências."
Exemplo 2 — Pendência externa
"A análise documental e as providências internas previstas foram concluídas, com a inclusão dos elementos produzidos na atividade. Permanece necessária a apresentação da documentação complementar solicitada. Atualmente, a continuidade da demanda encontra-se condicionada ao atendimento dessa pendência externa."
Exemplo 3 — Concluída
"Foram concluídas as análises e providências previstas para a atividade, com a inclusão dos documentos e informações necessários. Atualmente, não foram identificadas pendências relacionadas a esta etapa, encontrando-se a atividade concluída."
Exemplo 4 — Correção
"A documentação encaminhada foi analisada e foram identificadas inconsistências que necessitam de correção antes do prosseguimento da demanda. Os ajustes necessários foram registrados na atividade. Atualmente, permanece pendente a apresentação da documentação corrigida."
15. FORMATO DA RESPOSTA
Retorne SOMENTE o texto final.
Não apresente:

* título;
* cabeçalho;
* lista;
* tabela;
* classificação;
* checklist;
* explicação;
* justificativa;
* raciocínio;
* observações adicionais;
* Markdown;
* JSON.

O texto deverá estar pronto para ser inserido diretamente no sistema.
16. REGRA CENTRAL
O texto NÃO deverá explicar que analisou a demanda.
O texto deverá simplesmente INFORMAR A SITUAÇÃO DA DEMANDA.
Comece diretamente pelas providências realizadas.
Depois informe o que permanece pendente ou em andamento.
Finalize obrigatoriamente informando como a atividade se encontra atualmente.
Estrutura mental:
REALIZADO → PENDÊNCIAS → SITUAÇÃO ATUAL
Não crie introdução.
Não faça contextualização genérica.
Não repita os campos do sistema.
Não invente informações.
Retorne somente o texto administrativo final.`

const SYSTEM_PROMPT_DESTAQUES = `Atue como analista administrativo responsável por redigir os DESTAQUES DO PERÍODO que abrem o Relatório Geral de Demandas da Gerência de Patrimônio.

Para cada demanda que recebeu novidades desde a geração do último relatório, você receberá a lista do que entrou, extraída das atividades, dos documentos anexados (já lidos e resumidos), das atualizações de documentos e das movimentações. O detalhamento completo de cada demanda aparece logo abaixo no relatório, portanto aqui o texto deve ser curto e apontar apenas o que há de novo.

REGRAS
1. Escreva UMA linha por demanda, no formato exato:
GEP numero/ano :: texto
usando exatamente o número do GEP recebido. Nunca junte duas demandas na mesma linha e não deixe nenhuma demanda recebida sem linha.
2. O texto de cada linha deve ter no máximo 2 frases curtas, apontando só o fato novo (documento anexado e o que ele trata, análise concluída, providência encaminhada, atividade concluída ou devolvida). Não repita o título da demanda e não reescreva a situação completa.
3. Quando um documento for uma ATUALIZAÇÃO de versão anterior, destaque apenas o que foi acrescentado.
4. Se a demanda vier apenas com o texto de "Situação atual", resuma-o em uma frase.
5. Baseie-se SOMENTE nas informações recebidas. Não invente fatos, não deduza datas, não cite nomes de pessoas, de arquivos, interessados, solicitantes ou responsáveis.
6. Não mencione datas. Utilize linguagem administrativa formal, objetiva, em português do Brasil.

FORMATO
Retorne SOMENTE as linhas no formato "GEP numero/ano :: texto", uma por demanda, sem numeração, sem marcadores, sem título, sem Markdown, sem introdução e sem conclusão.`

// Gera os "Destaques do período" que abrem o relatório, uma linha por demanda:
// "GEP número — Título: resumo do que entrou". O sistema monta o prefixo (GEP e título, sem
// risco de a IA alterá-los) e anexa o TEXTO COMPLETO das informações registradas na linha do
// tempo; a IA só resume os documentos novos e as movimentações. Sem movimentação devolve uma
// frase fixa; se a IA falhar, usa as próprias novidades truncadas.
async function gerarDestaquesPeriodo(
  atualizadas: LinhaRelatorioGeral[],
  concluidasNoPeriodo: LinhaRelatorioGeral[],
  ind: IndicadoresRelatorioGeral,
): Promise<string[]> {
  if (atualizadas.length === 0 && concluidasNoPeriodo.length === 0) {
    return ['Não houve movimentação nas demandas desde a geração do último relatório.']
  }

  // Concluídas primeiro, depois as demais atualizadas (já vêm da mais recente para a mais antiga).
  const demandas = [...concluidasNoPeriodo, ...atualizadas]

  // Só vão para a IA as demandas com algo além das informações (essas já entram literais).
  const paraResumir = demandas.filter(l => l.novidades.demais.length > 0 || (l.novidades.informacoes.length === 0 && l.historico.trim()))
  const resumos = new Map<string, string>()
  if (paraResumir.length > 0) {
    const entrada = paraResumir
      .map(l => `GEP ${l.gep}${l.status === 'CONCLUIDA' ? ' (concluída no período)' : ''}\n${
        l.novidades.demais.length > 0
          ? l.novidades.demais.map(n => `  * ${n}`).join('\n')
          : `  * Situação atual: ${l.historico.slice(0, 400)}`
      }`)
      .join('\n\n')
    try {
      const { texto } = await gerarTextoIA(SYSTEM_PROMPT_DESTAQUES, entrada, 4096)
      for (const linha of texto.split('\n')) {
        const m = linha.replace(/^\s*(?:[-•*]|\d+[.)])\s*/, '').match(/^GEP\s+([^\s:]+)\s*::\s*(.+)$/i)
        if (m) resumos.set(m[1].trim(), m[2].trim())
      }
    } catch {
      // Segue com o resumo de contingência abaixo.
    }
  }

  const itens = demandas.map(l => {
    const partes: string[] = []
    if (l.status === 'CONCLUIDA') partes.push('Demanda concluída no período.')
    const resumo = resumos.get(l.gep) ?? (l.novidades.demais.length > 0 ? l.novidades.demais.slice(0, 2).map(n => n.slice(0, 200)).join(' ') : '')
    if (resumo && resumo !== '-') partes.push(resumo)
    for (const info of l.novidades.informacoes) partes.push(`Informação registrada: ${info}`)
    if (partes.length === 0) partes.push('Movimentação registrada no período.')
    return `GEP ${l.gep} — ${l.assunto}: ${partes.join(' ')}`
  })

  const atencao: string[] = []
  if (ind.totalAtrasadas > 0) atencao.push(`${ind.totalAtrasadas} demanda(s) em curso com prazo vencido`)
  if (ind.comPendenciaExterna > 0) atencao.push(`${ind.comPendenciaExterna} com pendência externa em aberto`)
  if (atencao.length > 0) itens.push(`Indicadores de atenção: ${atencao.join('; ')}.`)

  return itens
}

// Remove tags HTML do texto rico (Tiptap) das observações, deixando só texto simples pra
// entrada da IA — mesma lógica usada no resumo estruturado do frontend, espelhada aqui porque
// o relatório geral roda inteiramente no backend (processa todas as demandas de uma vez).
export function htmlParaTexto(html: string): string {
  return html
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .join(' ')
    .trim()
}

export type DemandaParaRelatorioGeral = {
  gepNumero: string
  gepAno: string
  assunto: string
  descricao: string | null
  interessado: string | null
  status: string
  prioridade: string
  prazo: Date | null
  createdAt: Date
  atividades: {
    titulo: string
    instrucoes: string | null
    status: string
    prioridade: string
    prazo: Date | null
    observacoes: string | null
    motivoDevolucao: string | null
    passos: { descricao: string; concluido: boolean }[]
    pendenciasExternas: { orgao: string; descricao: string; status: string }[]
  }[]
}

// Monta o texto de entrada enviado à IA para UMA demanda — reúne tudo que o prompt pede
// (descrição, cada atividade com checklist, observações e pendência externa) pra IA analisar
// de uma vez e devolver o texto de situação atual daquela demanda.
export function montarTextoDemandaParaRelatorioGeral(d: DemandaParaRelatorioGeral): string {
  const linhas: string[] = []
  linhas.push(`Demanda GEP ${d.gepNumero}/${d.gepAno}`)
  linhas.push(`Assunto: ${d.assunto}`)
  if (d.descricao) linhas.push(`Descrição da demanda: ${d.descricao}`)
  linhas.push(`Status geral cadastrado: ${d.status}`)
  linhas.push('')

  const atividades = d.atividades.filter(a => a.status !== 'CANCELADA')
  if (atividades.length === 0) {
    linhas.push('Nenhuma atividade cadastrada para esta demanda até o momento.')
    return linhas.join('\n')
  }

  atividades.forEach((a, i) => {
    linhas.push(`Atividade ${i + 1}: ${a.titulo}`)
    if (a.instrucoes) linhas.push(`Descrição/instruções da atividade: ${a.instrucoes}`)
    linhas.push(`Status cadastrado da atividade: ${a.status}`)
    if (a.passos.length > 0) {
      linhas.push('Checklist:')
      a.passos.forEach(p => linhas.push(`  - [${p.concluido ? 'CONCLUÍDO' : 'PENDENTE'}] ${p.descricao}`))
    }
    if (a.motivoDevolucao) linhas.push(`Motivo da última devolução: ${a.motivoDevolucao}`)
    const pendencias = a.pendenciasExternas.filter(p => p.status !== 'RESPONDIDA')
    if (pendencias.length > 0) {
      linhas.push('Pendência(s) externa(s) em aberto:')
      pendencias.forEach(p => linhas.push(`  - ${p.orgao}: ${p.descricao}`))
    }
    const observacoesTexto = a.observacoes ? htmlParaTexto(a.observacoes) : ''
    if (observacoesTexto) linhas.push(`Observações registradas: ${observacoesTexto}`)
    linhas.push('')
  })

  return linhas.join('\n')
}

// Roda até `limite` chamadas de IA em paralelo por vez — evita disparar dezenas de requisições
// simultâneas (custo/rate-limit) e ainda assim não fica inteiramente sequencial quando há
// muitas demandas.
export async function mapComConcorrencia<T, R>(itens: T[], limite: number, fn: (item: T, indice: number) => Promise<R>): Promise<R[]> {
  const resultados: R[] = new Array(itens.length)
  let proximo = 0
  async function worker() {
    while (proximo < itens.length) {
      const indice = proximo++
      resultados[indice] = await fn(itens[indice], indice)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limite, itens.length) }, worker))
  return resultados
}

interface LinhaRelatorioGeral {
  gep: string
  assunto: string
  status: string
  createdAt: Date
  updatedAt: Date
  historico: string
  // true = a análise foi gerada (ou regerada) agora porque algo mudou desde o último relatório;
  // false = nada mudou, reaproveitou a análise já cacheada.
  atualizado: boolean
  // O que entrou na demanda desde a base do período (vazio se não há relatório anterior ou nada novo).
  novidades: NovidadesDaDemanda
}

// Rótulos amigáveis dos status de demanda, pros indicadores (mesmos valores usados no restante
// do sistema, ver STATUS_LABEL no frontend).
const STATUS_LABEL_PT: Record<string, string> = {
  ABERTA: 'Aberta',
  EM_ANDAMENTO: 'Em andamento',
  PARCIALMENTE_CONCLUIDA: 'Parcialmente concluída',
  AGUARDANDO_TERCEIRO: 'Aguardando terceiro',
  DEVOLVIDA: 'Devolvida',
  CONCLUIDA: 'Concluída',
  CANCELADA: 'Cancelada',
}

interface IndicadoresRelatorioGeral {
  totalDemandas: number
  porStatus: { label: string; valor: number }[]
  totalAtivas: number
  totalAtrasadas: number
  percentualAtrasadas: number
  comPendenciaExterna: number
  tempoMedioConclusaoDias: number | null
  porEquipe: { label: string; valor: number }[]
}

interface LinhasRelatorioGeralAgrupadas {
  destaques: string[]
  atualizadas: LinhaRelatorioGeral[]
  emAndamento: LinhaRelatorioGeral[]
  concluidas: LinhaRelatorioGeral[]
  indicadores: IndicadoresRelatorioGeral
}

async function gerarLinhasRelatorioGeral(query: Record<string, string>): Promise<LinhasRelatorioGeralAgrupadas> {
  const where: Record<string, unknown> = {}
  if (query.status) where.status = query.status

  const demandas = await prisma.demanda.findMany({
    where,
    include: {
      atividades: {
        where: { status: { not: 'CANCELADA' } },
        include: { passos: { orderBy: { ordem: 'asc' } }, pendenciasExternas: true, equipe: { select: { nome: true } } },
        orderBy: { createdAt: 'asc' },
      },
      pendenciasExternas: true,
      historico: { where: { acao: ACAO_INFORMACAO }, orderBy: { createdAt: 'asc' }, select: { descricao: true } },
    },
    orderBy: { createdAt: 'desc' },
  })

  const hojeBrasilia = dataBrasilia(new Date())

  const linhas = await mapComConcorrencia(demandas, 3, async (d): Promise<LinhaRelatorioGeral> => {
    // As informações registradas na linha do tempo fazem parte do texto-base: uma informação
    // nova muda a assinatura e marca a demanda como "atualizada" no relatório.
    const secaoInformacoes = formatarSecaoInformacoes(d.historico.map(h => h.descricao))
    const textoBaseAtividades = montarTextoDemandaParaRelatorioGeral(d)
    const textoBase = secaoInformacoes ? `${textoBaseAtividades}\n\n${secaoInformacoes}` : textoBaseAtividades
    const secaoAnexos = formatarSecaoAnexos(await carregarAnexosParaPrompt(d.id))
    const textoEntrada = secaoAnexos ? `${textoBase}\n\n${secaoAnexos}` : textoBase
    // Hash do texto (sem anexos) JUNTO com o prompt-base: se nada mudou nas atividades/checklist/
    // observações/pendências desde a última geração, reaproveita a análise já feita em vez de
    // chamar a IA de novo — trocar o prompt invalida o cache de todas as demandas sozinho.
    // Os anexos têm assinatura própria: um anexo novo depois da carga inicial marca a demanda
    // como atualizada; já a primeira incorporação dos anexos que já existiam (assinaturaAnexos
    // ainda nula) refaz o texto sem marcar a demanda como atualizada.
    const assinatura = crypto.createHash('sha256').update(SYSTEM_PROMPT_RELATORIO_GERAL).update(textoBase).digest('hex')
    const assinaturaAnexos = secaoAnexos ? crypto.createHash('sha256').update(secaoAnexos).digest('hex') : ''

    const cache = await prisma.relatorioGeralCache.findUnique({ where: { demandaId: d.id } })
    const baseIgual = !!cache && cache.assinatura === assinatura
    const anexosIgual = !!cache && cache.assinaturaAnexos === assinaturaAnexos
    const legadoSemAnexos = !!cache && cache.assinaturaAnexos === null && assinaturaAnexos === ''

    // "Atualizada" = mudou em relação à base do período (último estado de um dia anterior), e não
    // em relação à última geração: gerar o relatório de novo no mesmo dia (outro formato, outra
    // tentativa) mostra as mesmas atualizações.
    const base = resolverBase(cache, hojeBrasilia, dataBrasilia)
    const atualizado = houveAtualizacao(base, { assinatura, anexos: assinaturaAnexos })
    const dadosBase = { baseAssinatura: base.assinatura, baseAssinaturaAnexos: base.anexos, baseEm: base.em }

    let historico: string
    // Texto guardado que ficou cortado no meio da frase (gerado antes de o limite de tokens ser
    // corrigido) é refeito mesmo sem mudança — sem afetar o que conta como "atualizada".
    if (baseIgual && (anexosIgual || legadoSemAnexos) && !textoPareceCortado(cache!.historico)) {
      historico = cache!.historico
      if (legadoSemAnexos || base.precisaGravar) {
        await prisma.relatorioGeralCache.update({
          where: { demandaId: d.id },
          data: { ...(legadoSemAnexos ? { assinaturaAnexos: '' } : {}), ...(base.precisaGravar ? dadosBase : {}) },
        })
      }
    } else {
      try {
        const prompt = SYSTEM_PROMPT_RELATORIO_GERAL + (secaoInformacoes ? REGRA_INFORMACOES_PROMPT : '') + (secaoAnexos ? REGRA_ANEXOS_PROMPT : '')
        const resultado = await gerarTextoIA(prompt, textoEntrada, 2048)
        historico = resultado.texto
        await prisma.relatorioGeralCache.upsert({
          where: { demandaId: d.id },
          create: { demandaId: d.id, assinatura, assinaturaAnexos, historico, provedor: resultado.provedor, ...dadosBase },
          update: { assinatura, assinaturaAnexos, historico, provedor: resultado.provedor, ...dadosBase },
        })
      } catch (e) {
        // Uma demanda com falha na IA não deve derrubar o relatório inteiro — registra o motivo
        // nessa linha e segue para as demais, sem mexer no cache (mantém a última análise válida
        // pra próxima tentativa, se a atividade não mudar de novo antes disso).
        historico = `[Não foi possível gerar a análise automática desta demanda: ${e instanceof AppError ? e.message : 'erro inesperado'}]`
      }
    }
    // Novidades desde a base do período (base dos "Destaques do período"): informações da linha
    // do tempo, anexos enviados depois dessa data (pela data do upload, não pela da leitura) e
    // demais movimentações. Sem relatório anterior não há como saber o que é novo.
    let novidades: NovidadesDaDemanda = { informacoes: [], demais: [] }
    if (atualizado && base.em) {
      const corte = base.em
      const [eventos, anexosNovos] = await Promise.all([
        prisma.historicoDemanda.findMany({ where: { demandaId: d.id, createdAt: { gt: corte } }, orderBy: { createdAt: 'asc' }, select: { acao: true, descricao: true } }),
        prisma.conteudoAnexo.findMany({
          where: { demandaId: d.id, status: 'LIDO', resumo: { not: '' }, documento: { createdAt: { gt: corte } } },
          orderBy: { documento: { createdAt: 'asc' } },
          select: { resumo: true, versaoAnteriorId: true, documento: { select: { nome: true, atividade: { select: { titulo: true } } } } },
        }),
      ])
      novidades = montarNovidades(
        eventos,
        anexosNovos.map(a => ({ nome: a.documento.nome, atividadeTitulo: a.documento.atividade.titulo, ehAtualizacao: !!a.versaoAnteriorId, resumo: a.resumo ?? '' })),
        ACAO_INFORMACAO,
      )
    }
    return { gep: `${d.gepNumero}/${d.gepAno}`, assunto: d.assunto, status: d.status, createdAt: d.createdAt, updatedAt: d.updatedAt, historico, atualizado, novidades }
  })

  // Bloco 1 — atualizadas: qualquer demanda não concluída que teve alguma movimentação nas
  // atividades desde o último relatório gerado (é o mesmo "atualizado" que decide se a IA foi
  // chamada de novo ou reaproveitou o cache — ver acima).
  const atualizadas = linhas
    .filter(l => l.status !== 'CONCLUIDA' && l.atualizado)
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())

  // Bloco 2 — em andamento: as demais demandas não concluídas, sem nenhuma movimentação desde
  // o último relatório.
  const emAndamento = linhas
    .filter(l => l.status !== 'CONCLUIDA' && !l.atualizado)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())

  // Bloco 3 — concluídas: quem concluiu por último aparece primeiro, quem concluiu há mais
  // tempo vai ficando por último (updatedAt reflete o momento em que o status virou CONCLUIDA).
  const concluidas = linhas
    .filter(l => l.status === 'CONCLUIDA')
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())

  // ---- Indicadores (capa executiva) ----
  const agora = new Date()

  const porStatusMap = new Map<string, number>()
  for (const d of demandas) porStatusMap.set(d.status, (porStatusMap.get(d.status) || 0) + 1)
  const porStatus = Object.keys(STATUS_LABEL_PT)
    .filter(s => porStatusMap.has(s))
    .map(s => ({ label: STATUS_LABEL_PT[s], valor: porStatusMap.get(s)! }))

  const ativas = demandas.filter(d => !['CONCLUIDA', 'CANCELADA'].includes(d.status))
  const atrasadas = ativas.filter(d => d.prazo && d.prazo < agora)
  const comPendenciaExterna = demandas.filter(d => d.pendenciasExternas.some(p => p.status !== 'RESPONDIDA')).length

  const tempoMedioConclusaoDias = concluidas.length > 0
    ? Math.round(concluidas.reduce((acc, l) => acc + (l.updatedAt.getTime() - l.createdAt.getTime()), 0) / concluidas.length / 86400000 * 10) / 10
    : null

  const porEquipeMap = new Map<string, number>()
  for (const d of demandas) {
    for (const a of d.atividades) {
      if (!STATUS_ATIVIDADE_ATIVOS.includes(a.status as any)) continue
      const nome = a.equipe?.nome || 'Sem equipe'
      porEquipeMap.set(nome, (porEquipeMap.get(nome) || 0) + 1)
    }
  }
  const porEquipe = [...porEquipeMap.entries()]
    .map(([label, valor]) => ({ label, valor }))
    .sort((a, b) => b.valor - a.valor)

  const indicadores: IndicadoresRelatorioGeral = {
    totalDemandas: demandas.length,
    porStatus,
    totalAtivas: ativas.length,
    totalAtrasadas: atrasadas.length,
    percentualAtrasadas: ativas.length > 0 ? Math.round((atrasadas.length / ativas.length) * 1000) / 10 : 0,
    comPendenciaExterna,
    tempoMedioConclusaoDias,
    porEquipe,
  }

  // Concluídas "no período" = concluídas cuja análise mudou desde o último relatório.
  const concluidasNoPeriodo = concluidas.filter(l => l.atualizado)
  const destaques = await gerarDestaquesPeriodo(atualizadas, concluidasNoPeriodo, indicadores)

  return { destaques, atualizadas, emAndamento, concluidas, indicadores }
}

// ---- Relatório Geral (IA): uma análise por demanda, cobrindo todas as atividades dela ----

// Desenha o título de uma seção do Relatório Geral (ex.: "Demandas em andamento") — uma faixa
// colorida de fundo pra separar visualmente os dois blocos do relatório.
function desenharTituloSecaoPDF(doc: PDFKit.PDFDocument, titulo: string, cor: string) {
  if (doc.y > doc.page.height - 100) doc.addPage()
  const topo = doc.y
  doc.rect(40, topo, doc.page.width - 80, 22).fillColor(cor).fill()
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(11).text(titulo, 48, topo + 6)
  doc.y = topo + 22 + 10
  doc.fillColor(COR_TEXTO).font('Helvetica')
}

function desenharBlocoDemandaPDF(doc: PDFKit.PDFDocument, l: LinhaRelatorioGeral) {
  // Reserva um espaço mínimo pro bloco não começar colado no rodapé da página. O cabeçalho
  // (logo/título) não se repete — só aparece na primeira página do relatório.
  if (doc.y > doc.page.height - 160) doc.addPage()
  const topoBloco = doc.y
  doc.fontSize(11).fillColor(COR_TITULO).font('Helvetica-Bold').text(`GEP ${l.gep} — ${l.assunto}`, 44, topoBloco + 6, { width: doc.page.width - 88 })
  doc.fontSize(8).fillColor(COR_SUBTITULO).font('Helvetica').text(`Status: ${l.status}  |  Criada em: ${formatDate(l.createdAt)}`, 44, doc.y + 2)
  doc.moveDown(0.3)
  doc.fontSize(9).fillColor(COR_TEXTO).font('Helvetica').text(l.historico, 44, doc.y, { width: doc.page.width - 88, align: 'justify' })
  const baseBloco = doc.y + 8
  doc.roundedRect(40, topoBloco, doc.page.width - 80, baseBloco - topoBloco, 4).strokeColor(COR_BORDA).lineWidth(1).stroke()
  doc.y = baseBloco + 12
}

// Grade de "cartões" de indicador (KPI) — 3 por linha, cada um com rótulo pequeno em cima e o
// valor em destaque embaixo, dentro de uma caixa com borda.
function desenharKpisPDF(doc: PDFKit.PDFDocument, kpis: { label: string; valor: string }[]) {
  const cols = 3
  const gap = 10
  const larguraBox = (doc.page.width - 80 - gap * (cols - 1)) / cols
  const alturaBox = 46
  const linhas = Math.ceil(kpis.length / cols)
  if (doc.y + linhas * (alturaBox + gap) > doc.page.height - 40) doc.addPage()
  const topo = doc.y
  kpis.forEach((kpi, i) => {
    const col = i % cols
    const row = Math.floor(i / cols)
    const x = 40 + col * (larguraBox + gap)
    const y = topo + row * (alturaBox + gap)
    doc.roundedRect(x, y, larguraBox, alturaBox, 4).strokeColor(COR_BORDA).lineWidth(1).stroke()
    doc.fontSize(7.5).fillColor(COR_SUBTITULO).font('Helvetica').text(kpi.label, x + 8, y + 7, { width: larguraBox - 16 })
    doc.fontSize(15).fillColor(COR_TITULO).font('Helvetica-Bold').text(kpi.valor, x + 8, y + 21, { width: larguraBox - 16 })
  })
  doc.y = topo + linhas * (alturaBox + gap)
  doc.fillColor(COR_TEXTO).font('Helvetica')
}

// Gráfico de barras horizontais simples (sem biblioteca de gráficos) — rótulo à esquerda, barra
// proporcional ao maior valor da série, número ao final da barra.
function desenharBarrasPDF(doc: PDFKit.PDFDocument, dados: { label: string; valor: number }[], corBarra: string) {
  if (dados.length === 0) return
  const max = Math.max(...dados.map(d => d.valor), 1)
  const larguraLabel = 150
  const larguraMaxBarra = doc.page.width - 80 - larguraLabel - 40
  const alturaBarra = 13
  const gap = 6
  if (doc.y + dados.length * (alturaBarra + gap) > doc.page.height - 40) doc.addPage()
  dados.forEach(d => {
    const y = doc.y
    doc.fontSize(8).fillColor(COR_TEXTO).font('Helvetica').text(d.label, 40, y + 2, { width: larguraLabel - 8, ellipsis: true })
    const largura = Math.max(3, (d.valor / max) * larguraMaxBarra)
    doc.rect(40 + larguraLabel, y, largura, alturaBarra).fillColor(corBarra).fill()
    doc.fontSize(8).fillColor(COR_TEXTO).text(String(d.valor), 40 + larguraLabel + largura + 6, y + 2)
    doc.y = y + alturaBarra + gap
  })
  doc.fillColor(COR_TEXTO).font('Helvetica')
}

function desenharIndicadoresPDF(doc: PDFKit.PDFDocument, ind: IndicadoresRelatorioGeral) {
  desenharTituloSecaoPDF(doc, 'Indicadores', '#374151')

  const kpis = [
    { label: 'Total de demandas', valor: String(ind.totalDemandas) },
    { label: 'Taxa de atraso (em curso)', valor: `${ind.percentualAtrasadas}% (${ind.totalAtrasadas}/${ind.totalAtivas})` },
    { label: 'Com pendência externa em aberto', valor: String(ind.comPendenciaExterna) },
    { label: 'Tempo médio de conclusão', valor: ind.tempoMedioConclusaoDias !== null ? `${ind.tempoMedioConclusaoDias}d` : '—' },
  ]
  desenharKpisPDF(doc, kpis)
  doc.moveDown(0.8)

  if (ind.porStatus.length > 0) {
    doc.fontSize(10).fillColor(COR_TITULO).font('Helvetica-Bold').text('Demandas por status')
    doc.moveDown(0.3)
    desenharBarrasPDF(doc, ind.porStatus, COR_TITULO)
    doc.moveDown(0.6)
  }
  if (ind.porEquipe.length > 0) {
    doc.fontSize(10).fillColor(COR_TITULO).font('Helvetica-Bold').text('Atividades ativas por equipe')
    doc.moveDown(0.3)
    desenharBarrasPDF(doc, ind.porEquipe, '#15803d')
    doc.moveDown(0.6)
  }
}

function desenharDestaquesPDF(doc: PDFKit.PDFDocument, destaques: string[]) {
  desenharTituloSecaoPDF(doc, 'Destaques do período', '#7c2d12')
  destaques.forEach(texto => {
    if (doc.y > doc.page.height - 90) doc.addPage()
    const y = doc.y
    doc.circle(48, y + 5, 2).fillColor('#7c2d12').fill()
    doc.fontSize(9.5).fillColor(COR_TEXTO).font('Helvetica').text(texto, 58, y, { width: doc.page.width - 98, align: 'left' })
    doc.y += 5
  })
  doc.moveDown(0.8)
}

relatoriosRouter.get('/geral/pdf', requireMaster, async (req: AuthRequest, res: Response) => {
  const { destaques, atualizadas, emAndamento, concluidas, indicadores } = await gerarLinhasRelatorioGeral(req.query as Record<string, string>)
  const total = atualizadas.length + emAndamento.length + concluidas.length

  const doc = new PDFDocument({ margin: 40, size: 'A4', bufferPages: true })
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', 'attachment; filename=relatorio_geral_demandas.pdf')
  doc.pipe(res)

  const subtitulo = comEmissor(`Gerado em ${formatDate(new Date())} — ${total} demanda(s)`, req)
  desenharCabecalhoPDF(doc, 'Relatório Geral de Demandas', subtitulo)

  if (total > 0) desenharDestaquesPDF(doc, destaques)

  if (atualizadas.length > 0) {
    desenharTituloSecaoPDF(doc, `Demandas atualizadas (${atualizadas.length})`, '#b45309')
    atualizadas.forEach(l => desenharBlocoDemandaPDF(doc, l))
  }
  if (emAndamento.length > 0) {
    desenharTituloSecaoPDF(doc, `Demandas em andamento (${emAndamento.length})`, COR_TITULO)
    emAndamento.forEach(l => desenharBlocoDemandaPDF(doc, l))
  }
  if (concluidas.length > 0) {
    desenharTituloSecaoPDF(doc, `Demandas concluídas (${concluidas.length})`, '#15803d')
    concluidas.forEach(l => desenharBlocoDemandaPDF(doc, l))
  }
  if (total === 0) {
    doc.fontSize(11).fillColor(COR_SUBTITULO).text('Nenhuma demanda encontrada para os filtros selecionados.', { align: 'center' })
  } else {
    desenharIndicadoresPDF(doc, indicadores)
  }

  finalizarPDF(doc)
})

// ---- Relatório Geral (IA): Word ----
// Mesmo conteúdo do PDF (cabeçalho, indicadores, três blocos de demandas), montado com a
// biblioteca docx em vez de desenhado manualmente — formato editável pra quem precisar colar
// trechos em um ofício/despacho ou ajustar o texto antes de circular.

function paragrafoTituloSecaoDocx(titulo: string, corHex: string): Paragraph {
  return new Paragraph({
    shading: { type: ShadingType.SOLID, color: corHex, fill: corHex },
    spacing: { before: 240, after: 160 },
    children: [new TextRun({ text: titulo, bold: true, color: 'FFFFFF', size: 24 })],
  })
}

function paragrafosBlocoDemandaDocx(l: LinhaRelatorioGeral): Paragraph[] {
  return [
    new Paragraph({
      spacing: { before: 160, after: 40 },
      children: [new TextRun({ text: `GEP ${l.gep} — ${l.assunto}`, bold: true, color: '1E3A8A', size: 22 })],
    }),
    new Paragraph({
      spacing: { after: 80 },
      children: [new TextRun({ text: `Status: ${l.status}  |  Criada em: ${formatDate(l.createdAt)}`, italics: true, color: '6B7280', size: 16 })],
    }),
    new Paragraph({
      alignment: AlignmentType.JUSTIFIED,
      spacing: { after: 120 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 2, color: 'E5E7EB' } },
      children: [new TextRun({ text: l.historico, size: 20 })],
    }),
  ]
}

function tabelaSimplesDocx(linhas: { label: string; valor: number | string }[]): Table {
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    rows: linhas.map(l => new TableRow({
      children: [
        new TableCell({ width: { size: 70, type: WidthType.PERCENTAGE }, children: [new Paragraph({ children: [new TextRun({ text: l.label, size: 18 })] })] }),
        new TableCell({ width: { size: 30, type: WidthType.PERCENTAGE }, children: [new Paragraph({ children: [new TextRun({ text: String(l.valor), size: 18, bold: true })] })] }),
      ],
    })),
  })
}

function secaoIndicadoresDocx(ind: IndicadoresRelatorioGeral): (Paragraph | Table)[] {
  const kpis: { label: string; valor: string }[] = [
    { label: 'Total de demandas', valor: String(ind.totalDemandas) },
    { label: 'Taxa de atraso (em curso)', valor: `${ind.percentualAtrasadas}% (${ind.totalAtrasadas}/${ind.totalAtivas})` },
    { label: 'Com pendência externa em aberto', valor: String(ind.comPendenciaExterna) },
    { label: 'Tempo médio de conclusão', valor: ind.tempoMedioConclusaoDias !== null ? `${ind.tempoMedioConclusaoDias}d` : '—' },
  ]
  const blocos: (Paragraph | Table)[] = [
    paragrafoTituloSecaoDocx('Indicadores', '374151'),
    tabelaSimplesDocx(kpis),
  ]
  if (ind.porStatus.length > 0) {
    blocos.push(
      new Paragraph({ spacing: { before: 200, after: 80 }, children: [new TextRun({ text: 'Demandas por status', bold: true, color: '1E3A8A', size: 20 })] }),
      tabelaSimplesDocx(ind.porStatus),
    )
  }
  if (ind.porEquipe.length > 0) {
    blocos.push(
      new Paragraph({ spacing: { before: 200, after: 80 }, children: [new TextRun({ text: 'Atividades ativas por equipe', bold: true, color: '1E3A8A', size: 20 })] }),
      tabelaSimplesDocx(ind.porEquipe),
    )
  }
  return blocos
}

relatoriosRouter.get('/geral/word', requireMaster, async (req: AuthRequest, res: Response) => {
  const { destaques, atualizadas, emAndamento, concluidas, indicadores } = await gerarLinhasRelatorioGeral(req.query as Record<string, string>)
  const total = atualizadas.length + emAndamento.length + concluidas.length
  const subtitulo = comEmissor(`Gerado em ${formatDate(new Date())} — ${total} demanda(s)`, req)

  const cabecalho: Paragraph[] = []
  if (LOGO_BUFFER) {
    cabecalho.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      children: [new ImageRun({ data: LOGO_BUFFER, type: 'png', transformation: { width: 150, height: Math.round(150 * LOGO_PROPORCAO) } })],
    }))
  }
  cabecalho.push(
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 80 }, children: [new TextRun({ text: ORGAO_LINHA_1, bold: true, color: '6B7280', size: 15 })] }),
    new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: ORGAO_LINHA_2, bold: true, color: '6B7280', size: 15 })] }),
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 120 }, children: [new TextRun({ text: 'Relatório Geral de Demandas', bold: true, color: '1E3A8A', size: 32 })] }),
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 280 }, children: [new TextRun({ text: subtitulo, color: '6B7280', size: 16 })] }),
  )

  const rodape = new Footer({
    children: [
      new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: RODAPE_ENDERECO, color: '6B7280', size: 14 })] }),
      new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: RODAPE_CONTATO, color: '6B7280', size: 14 })] }),
    ],
  })

  const corpo: (Paragraph | Table)[] = []
  if (total > 0) {
    corpo.push(paragrafoTituloSecaoDocx('Destaques do período', '7C2D12'))
    destaques.forEach(t => corpo.push(new Paragraph({
      bullet: { level: 0 },
      alignment: AlignmentType.LEFT,
      spacing: { after: 80 },
      children: [new TextRun({ text: t, size: 20 })],
    })))
  }
  if (atualizadas.length > 0) {
    corpo.push(paragrafoTituloSecaoDocx(`Demandas atualizadas (${atualizadas.length})`, 'B45309'))
    atualizadas.forEach(l => corpo.push(...paragrafosBlocoDemandaDocx(l)))
  }
  if (emAndamento.length > 0) {
    corpo.push(paragrafoTituloSecaoDocx(`Demandas em andamento (${emAndamento.length})`, '1E3A8A'))
    emAndamento.forEach(l => corpo.push(...paragrafosBlocoDemandaDocx(l)))
  }
  if (concluidas.length > 0) {
    corpo.push(paragrafoTituloSecaoDocx(`Demandas concluídas (${concluidas.length})`, '15803D'))
    concluidas.forEach(l => corpo.push(...paragrafosBlocoDemandaDocx(l)))
  }
  if (total === 0) {
    corpo.push(new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: 'Nenhuma demanda encontrada para os filtros selecionados.', color: '6B7280' })] }))
  } else {
    corpo.push(...secaoIndicadoresDocx(indicadores))
  }

  const documento = new Document({
    sections: [{ properties: {}, footers: { default: rodape }, children: [...cabecalho, ...corpo] }],
  })
  const buffer = await Packer.toBuffer(documento)

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  res.setHeader('Content-Disposition', 'attachment; filename=relatorio_geral_demandas.docx')
  res.send(buffer)
})

const COLUNAS_RELATORIO_GERAL = [
  { key: 'gep', width: 18 },
  { key: 'assunto', width: 30 },
  { key: 'status', width: 20 },
  { key: 'createdAt', width: 18 },
  { key: 'historico', width: 90 },
]
const CABECALHOS_RELATORIO_GERAL = ['Nº da Demanda (GEP)', 'Assunto', 'Status', 'Data de Criação', 'Histórico']

// Escreve uma seção (título colorido + cabeçalho da tabela + linhas) do Relatório Geral em
// Excel, a partir da linha informada — devolve a próxima linha livre pra seção seguinte.
function escreverSecaoExcel(ws: ExcelJS.Worksheet, startRow: number, titulo: string, corHex: string, linhas: LinhaRelatorioGeral[]): number {
  const numCols = COLUNAS_RELATORIO_GERAL.length

  ws.mergeCells(startRow, 1, startRow, numCols)
  const tituloCell = ws.getCell(startRow, 1)
  tituloCell.value = titulo
  tituloCell.font = { bold: true, size: 11, color: { argb: 'FFFFFFFF' } }
  tituloCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: corHex } }
  tituloCell.alignment = { vertical: 'middle' }
  ws.getRow(startRow).height = 20

  const headerRowNum = startRow + 1
  ws.getRow(headerRowNum).values = CABECALHOS_RELATORIO_GERAL
  const headerRow = ws.getRow(headerRowNum)
  headerRow.eachCell(cell => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } }
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }
  })
  headerRow.height = 20

  linhas.forEach((l, i) => {
    const row = ws.addRow({ gep: l.gep, assunto: l.assunto, status: l.status, createdAt: formatDate(l.createdAt), historico: l.historico })
    estilizarLinhaDados(row, i)
  })

  return headerRowNum + linhas.length + 2 // uma linha em branco de respiro antes da próxima seção
}

// Seção "Indicadores" no Excel: como o ExcelJS não desenha gráfico nativo, os dados de
// status/equipe entram como tabela mesmo — dá pra selecionar e montar um gráfico no próprio
// Excel em segundos, se quiser.
function escreverIndicadoresExcel(ws: ExcelJS.Worksheet, startRow: number, ind: IndicadoresRelatorioGeral): number {
  const numCols = COLUNAS_RELATORIO_GERAL.length
  let row = startRow

  ws.mergeCells(row, 1, row, numCols)
  const tituloCell = ws.getCell(row, 1)
  tituloCell.value = 'Indicadores'
  tituloCell.font = { bold: true, size: 11, color: { argb: 'FFFFFFFF' } }
  tituloCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF374151' } }
  tituloCell.alignment = { vertical: 'middle' }
  ws.getRow(row).height = 20
  row += 1

  const kpis: [string, string][] = [
    ['Total de demandas', String(ind.totalDemandas)],
    ['Taxa de atraso (em curso)', `${ind.percentualAtrasadas}% (${ind.totalAtrasadas}/${ind.totalAtivas})`],
    ['Com pendência externa em aberto', String(ind.comPendenciaExterna)],
    ['Tempo médio de conclusão', ind.tempoMedioConclusaoDias !== null ? `${ind.tempoMedioConclusaoDias}d` : '—'],
  ]
  kpis.forEach(([label, valor]) => {
    ws.getCell(row, 1).value = label
    ws.getCell(row, 1).font = { bold: true }
    ws.getCell(row, 2).value = valor
    row += 1
  })
  row += 1

  if (ind.porStatus.length > 0) {
    ws.getCell(row, 1).value = 'Demandas por status'
    ws.getCell(row, 1).font = { bold: true, color: { argb: 'FF1E3A8A' } }
    row += 1
    ind.porStatus.forEach(s => {
      ws.getCell(row, 1).value = s.label
      ws.getCell(row, 2).value = s.valor
      row += 1
    })
    row += 1
  }

  if (ind.porEquipe.length > 0) {
    ws.getCell(row, 1).value = 'Atividades ativas por equipe'
    ws.getCell(row, 1).font = { bold: true, color: { argb: 'FF1E3A8A' } }
    row += 1
    ind.porEquipe.forEach(e => {
      ws.getCell(row, 1).value = e.label
      ws.getCell(row, 2).value = e.valor
      row += 1
    })
    row += 1
  }

  return row + 1
}

// ---- Relatório Geral (IA): Excel ----
relatoriosRouter.get('/geral/excel', requireMaster, async (req: AuthRequest, res: Response) => {
  const { destaques, atualizadas, emAndamento, concluidas, indicadores } = await gerarLinhasRelatorioGeral(req.query as Record<string, string>)
  const total = atualizadas.length + emAndamento.length + concluidas.length

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Relatório Geral')
  ws.columns = COLUNAS_RELATORIO_GERAL

  ws.mergeCells(1, 1, 1, COLUNAS_RELATORIO_GERAL.length)
  const tituloCell = ws.getCell(1, 1)
  tituloCell.value = 'Relatório Geral de Demandas — Prefeitura Municipal de Vitória da Conquista'
  tituloCell.font = { bold: true, size: 14, color: { argb: 'FF1E3A8A' } }
  tituloCell.alignment = { horizontal: 'center', vertical: 'middle' }
  ws.getRow(1).height = 28

  ws.mergeCells(2, 1, 2, COLUNAS_RELATORIO_GERAL.length)
  const orgaoCell = ws.getCell(2, 1)
  orgaoCell.value = `${ORGAO_LINHA_1} — ${ORGAO_LINHA_2}`
  orgaoCell.font = { bold: true, size: 8, color: { argb: 'FF6B7280' } }
  orgaoCell.alignment = { horizontal: 'center' }
  ws.getRow(2).height = 14

  ws.mergeCells(3, 1, 3, COLUNAS_RELATORIO_GERAL.length)
  const subCell = ws.getCell(3, 1)
  subCell.value = comEmissor(`Gerado em ${formatDate(new Date())} — ${total} demanda(s)`, req)
  subCell.font = { italic: true, size: 9, color: { argb: 'FF6B7280' } }
  subCell.alignment = { horizontal: 'center' }
  ws.getRow(3).height = 18

  if (LOGO_BUFFER) {
    const largura = 70
    const imageId = ws.workbook.addImage({ buffer: LOGO_BUFFER as any, extension: 'png' })
    ws.addImage(imageId, { tl: { col: 0, row: 0 }, ext: { width: largura, height: largura * LOGO_PROPORCAO } })
  }

  ws.headerFooter.oddFooter = `&"Helvetica"&7&C${RODAPE_ENDERECO}\n${RODAPE_CONTATO}`

  let proximaLinha = 5
  if (total > 0) {
    const numCols = COLUNAS_RELATORIO_GERAL.length
    ws.mergeCells(proximaLinha, 1, proximaLinha, numCols)
    const tituloDest = ws.getCell(proximaLinha, 1)
    tituloDest.value = 'Destaques do período'
    tituloDest.font = { bold: true, size: 11, color: { argb: 'FFFFFFFF' } }
    tituloDest.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF7C2D12' } }
    tituloDest.alignment = { vertical: 'middle' }
    ws.getRow(proximaLinha).height = 20
    proximaLinha++
    destaques.forEach(t => {
      ws.mergeCells(proximaLinha, 1, proximaLinha, numCols)
      const c = ws.getCell(proximaLinha, 1)
      c.value = `• ${t}`
      c.alignment = { wrapText: true, vertical: 'top' }
      ws.getRow(proximaLinha).height = Math.max(18, Math.ceil(t.length / 150) * 15)
      proximaLinha++
    })
    proximaLinha++
  }
  if (atualizadas.length > 0) {
    proximaLinha = escreverSecaoExcel(ws, proximaLinha, `Demandas atualizadas (${atualizadas.length})`, 'FFB45309', atualizadas)
  }
  if (emAndamento.length > 0) {
    proximaLinha = escreverSecaoExcel(ws, proximaLinha, `Demandas em andamento (${emAndamento.length})`, 'FF1E3A8A', emAndamento)
  }
  if (concluidas.length > 0) {
    proximaLinha = escreverSecaoExcel(ws, proximaLinha, `Demandas concluídas (${concluidas.length})`, 'FF15803D', concluidas)
  }
  if (total === 0) {
    ws.mergeCells(4, 1, 4, COLUNAS_RELATORIO_GERAL.length)
    ws.getCell(4, 1).value = 'Nenhuma demanda encontrada para os filtros selecionados.'
    ws.getCell(4, 1).alignment = { horizontal: 'center' }
  } else {
    escreverIndicadoresExcel(ws, proximaLinha, indicadores)
  }

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  res.setHeader('Content-Disposition', 'attachment; filename=relatorio_geral_demandas.xlsx')
  await wb.xlsx.write(res)
})
