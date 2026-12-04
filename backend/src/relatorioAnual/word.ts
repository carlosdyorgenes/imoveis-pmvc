import {
  AlignmentType, BorderStyle, Document, Footer, HeadingLevel, ImageRun, Packer, Paragraph, ShadingType, Tab, Table, TableCell,
  TableRow, TextRun, WidthType,
} from 'docx'
import { ajustarImagem, variacaoPercentual } from '../domain/relatorioAnual'
import { LOGO_BUFFER, LOGO_PROPORCAO, ORGAO_LINHA_1, ORGAO_LINHA_2, RODAPE_CONTATO, RODAPE_ENDERECO } from '../routes/relatorios.routes'
import { CAMPOS_ACAO, CHAVE_PROGRAMAS_PPA, SEM_REGISTRO, TipoAcao } from './conteudo'
import { FONTE_MANUAL, FONTE_PPA, METAS_EIXO_2, PROGRAMAS_PPA, PROJETOS_GERENCIA_BENS_IMOVEIS, programasDosCodigos } from './contextoInstitucional'
import type { AcaoWord, DadosWord } from './job'

const AZUL = '1E3A8A'
const CINZA = '6B7280'
const TEXTO = '111827'
const BORDA = 'D1D5DB'
const FONTE_SISTEMA = 'Sistema de Controle de Imóveis PMVC'

const PAGINA_LARGURA_PX = 480
const IMAGEM_MAX_LARGURA = 420
const IMAGEM_MAX_ALTURA = 300

const run = (text: string, extra: Partial<ConstructorParameters<typeof TextRun>[0]> = {}) => new TextRun({ text, size: 22, color: TEXTO, font: 'Calibri', ...(extra as object) })

function pendente(texto: string): TextRun {
  return new TextRun({ text: `[${texto}]`, size: 22, font: 'Calibri', highlight: 'yellow' })
}

function paragrafos(texto: string): Paragraph[] {
  return texto.split(/\n\s*\n|\n/).map(t => t.trim()).filter(Boolean).map(t =>
    new Paragraph({ alignment: AlignmentType.JUSTIFIED, spacing: { after: 120, line: 276 }, children: [run(t)] }))
}

function tituloSecao(texto: string): Paragraph {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1,
    keepNext: true,
    spacing: { before: 360, after: 120 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: AZUL, space: 2 } },
    children: [new TextRun({ text: texto, bold: true, size: 26, color: AZUL, font: 'Calibri' })],
  })
}

function tituloItem(texto: string): Paragraph {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    keepNext: true,
    spacing: { before: 280, after: 100 },
    children: [new TextRun({ text: texto, bold: true, size: 24, color: AZUL, font: 'Calibri' })],
  })
}

function tituloAcao(numero: string, a: AcaoWord): Paragraph[] {
  return [
    new Paragraph({
      heading: HeadingLevel.HEADING_3,
      keepNext: true,
      spacing: { before: 300, after: 40 },
      children: [new TextRun({ text: `${numero}. ${a.assunto}`, bold: true, size: 22, color: AZUL, font: 'Calibri' })],
    }),
    new Paragraph({ keepNext: true, spacing: { after: 100 }, children: [run(`Processo GEP nº ${a.gepNumero}/${a.gepAno}`, { size: 18, color: CINZA, italics: true })] }),
  ]
}

function rotulado(rotulo: string, texto: string): Paragraph[] {
  return [
    new Paragraph({ keepNext: true, spacing: { before: 80, after: 20 }, children: [run(rotulo, { bold: true, size: 21 })] }),
    ...paragrafos(texto || SEM_REGISTRO),
  ]
}

function fonte(texto: string): Paragraph {
  return new Paragraph({ spacing: { before: 40, after: 120 }, children: [run(texto, { size: 17, color: CINZA, italics: true })] })
}

function blocoFotografico(a: AcaoWord): Paragraph[] {
  const saida: Paragraph[] = [new Paragraph({ keepNext: true, spacing: { before: 80, after: 40 }, children: [run('Registros fotográficos', { bold: true, size: 21 })] })]
  if (a.imagens.length === 0) {
    saida.push(new Paragraph({
      spacing: { before: 40, after: 100 },
      border: {
        top: { style: BorderStyle.DASHED, size: 6, color: BORDA, space: 6 }, bottom: { style: BorderStyle.DASHED, size: 6, color: BORDA, space: 6 },
        left: { style: BorderStyle.DASHED, size: 6, color: BORDA, space: 6 }, right: { style: BorderStyle.DASHED, size: 6, color: BORDA, space: 6 },
      },
      alignment: AlignmentType.CENTER,
      children: [pendente('inserir registro fotográfico desta ação')],
    }))
    saida.push(new Paragraph({ spacing: { after: 100 }, alignment: AlignmentType.CENTER, children: [pendente('Legenda explicativa da imagem')] }))
    return saida
  }
  a.imagens.forEach((img, i) => {
    const t = ajustarImagem(img.largura, img.altura, IMAGEM_MAX_LARGURA, IMAGEM_MAX_ALTURA)
    saida.push(new Paragraph({
      alignment: AlignmentType.CENTER, keepNext: true, spacing: { before: 60, after: 40 },
      children: [new ImageRun({ data: img.dados, type: img.tipo, transformation: { width: t.largura, height: t.altura } })],
    }))
    saida.push(new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 120 }, children: [run(`Figura ${i + 1} — ${img.legenda}`, { size: 18, color: CINZA, italics: true })] }))
  })
  return saida
}

// Programas do PPA a que a ação se vincula (a IA só escolhe códigos do catálogo; o nome vem do catálogo).
function vinculacaoPpa(a: AcaoWord): Paragraph[] {
  const programas = programasDosCodigos(a.campos[CHAVE_PROGRAMAS_PPA])
  if (programas.length === 0) return []
  return rotulado('Vinculação ao PPA 2026–2029', programas.map(p => `Programa ${p.codigo} – ${p.nome}.`).join(' '))
}

function blocosAcoes(tipo: TipoAcao, prefixo: string, acoes: AcaoWord[], ano: number): Paragraph[] {
  if (acoes.length === 0) {
    return [new Paragraph({ spacing: { after: 120 }, children: [run(tipo === 'CONCLUIDA' ? `Não há ações concluídas registradas no sistema para o exercício de ${ano}.` : `Não há ações em andamento registradas no sistema para o exercício de ${ano}.`, { italics: true, color: CINZA })] })]
  }
  return acoes.flatMap((a, i) => [
    ...tituloAcao(`${prefixo}.${i + 1}`, a),
    ...CAMPOS_ACAO[tipo].flatMap(c => rotulado(c.rotulo, a.campos[c.chave] ?? SEM_REGISTRO)),
    ...vinculacaoPpa(a),
    ...blocoFotografico(a),
    fonte(`Fonte: ${FONTE_SISTEMA} (processo GEP ${a.gepNumero}/${a.gepAno}). Período de referência: exercício de ${ano}.`),
  ])
}

function celula(texto: string, opcoes: { largura: number; negrito?: boolean; fundo?: string; cor?: string; alinhar?: (typeof AlignmentType)[keyof typeof AlignmentType] }): TableCell {
  return new TableCell({
    width: { size: opcoes.largura, type: WidthType.PERCENTAGE },
    shading: opcoes.fundo ? { type: ShadingType.CLEAR, color: 'auto', fill: opcoes.fundo } : undefined,
    margins: { top: 50, bottom: 50, left: 100, right: 100 },
    children: [new Paragraph({ alignment: opcoes.alinhar, children: [run(texto, { size: 19, bold: opcoes.negrito, color: opcoes.cor ?? TEXTO })] })],
  })
}

const bordasTabela = {
  top: { style: BorderStyle.SINGLE, size: 4, color: BORDA }, bottom: { style: BorderStyle.SINGLE, size: 4, color: BORDA },
  left: { style: BorderStyle.SINGLE, size: 4, color: BORDA }, right: { style: BorderStyle.SINGLE, size: 4, color: BORDA },
  insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: BORDA }, insideVertical: { style: BorderStyle.SINGLE, size: 4, color: BORDA },
}

function formatarVariacao(atual: number, anterior: number): string {
  const v = variacaoPercentual(atual, anterior)
  if (v === null) return anterior === 0 && atual === 0 ? '—' : 'sem base'
  return `${v > 0 ? '+' : ''}${v.toLocaleString('pt-BR')}%`
}

function tabelaIndicadores(d: DadosWord): Table {
  const { atual: a, anterior: b, ano } = d
  const tempo = (v: number | null) => (v === null ? '—' : `${v.toLocaleString('pt-BR')} dias`)
  const linhas: [string, string, string, string][] = [
    ['Demandas abertas no ano', String(a.demandasAbertas), String(b.demandasAbertas), formatarVariacao(a.demandasAbertas, b.demandasAbertas)],
    ['Demandas concluídas no ano', String(a.demandasConcluidas), String(b.demandasConcluidas), formatarVariacao(a.demandasConcluidas, b.demandasConcluidas)],
    ['Demandas em andamento', String(a.demandasEmAndamento), String(b.demandasEmAndamento), formatarVariacao(a.demandasEmAndamento, b.demandasEmAndamento)],
    ['Demandas canceladas (abertas no ano)', String(a.demandasCanceladas), String(b.demandasCanceladas), formatarVariacao(a.demandasCanceladas, b.demandasCanceladas)],
    ['Atividades criadas', String(a.atividadesCriadas), String(b.atividadesCriadas), formatarVariacao(a.atividadesCriadas, b.atividadesCriadas)],
    ['Atividades concluídas', String(a.atividadesConcluidas), String(b.atividadesConcluidas), formatarVariacao(a.atividadesConcluidas, b.atividadesConcluidas)],
    ['Tempo médio de conclusão das demandas', tempo(a.tempoMedioConclusaoDias), tempo(b.tempoMedioConclusaoDias), '—'],
  ]
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: bordasTabela,
    rows: [
      new TableRow({ tableHeader: true, children: [
        celula('Indicador', { largura: 46, negrito: true, fundo: AZUL, cor: 'FFFFFF' }),
        celula(String(ano), { largura: 18, negrito: true, fundo: AZUL, cor: 'FFFFFF', alinhar: AlignmentType.CENTER }),
        celula(String(ano - 1), { largura: 18, negrito: true, fundo: AZUL, cor: 'FFFFFF', alinhar: AlignmentType.CENTER }),
        celula('Variação', { largura: 18, negrito: true, fundo: AZUL, cor: 'FFFFFF', alinhar: AlignmentType.CENTER }),
      ] }),
      ...linhas.map((l, i) => new TableRow({ children: [
        celula(l[0], { largura: 46, fundo: i % 2 ? 'F9FAFB' : undefined }),
        celula(l[1], { largura: 18, negrito: true, alinhar: AlignmentType.CENTER, fundo: i % 2 ? 'F9FAFB' : undefined }),
        celula(l[2], { largura: 18, alinhar: AlignmentType.CENTER, fundo: i % 2 ? 'F9FAFB' : undefined }),
        celula(l[3], { largura: 18, alinhar: AlignmentType.CENTER, fundo: i % 2 ? 'F9FAFB' : undefined }),
      ] })),
    ],
  })
}

const BLOCO = '█'
function barra(valor: number, maximo: number, cor: string): TextRun[] {
  const n = maximo > 0 ? Math.max(valor > 0 ? 1 : 0, Math.round((valor / maximo) * 22)) : 0
  return [new TextRun({ text: BLOCO.repeat(n), size: 18, color: cor, font: 'Calibri' }), new TextRun({ text: ` ${valor}`, size: 18, color: TEXTO, font: 'Calibri' })]
}

// Gráfico de barras horizontais feito com blocos coloridos em tabela — funciona em qualquer
// versão do Word e continua editável.
function graficoMensal(d: DadosWord): Table {
  const serie = d.atual.serieMensal
  const maximo = Math.max(1, ...serie.flatMap(s => [s.abertas, s.concluidas]))
  const cab = (t: string) => celula(t, { largura: t === 'Mês' ? 20 : 40, negrito: true, fundo: AZUL, cor: 'FFFFFF' })
  const cel = (largura: number, filhos: TextRun[]) => new TableCell({ width: { size: largura, type: WidthType.PERCENTAGE }, margins: { top: 30, bottom: 30, left: 100, right: 100 }, children: [new Paragraph({ children: filhos })] })
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: bordasTabela,
    rows: [
      new TableRow({ tableHeader: true, children: [cab('Mês'), cab('Demandas abertas'), cab('Demandas concluídas')] }),
      ...serie.map(s => new TableRow({ children: [
        cel(20, [run(s.mes, { size: 18 })]),
        cel(40, barra(s.abertas, maximo, '2563EB')),
        cel(40, barra(s.concluidas, maximo, '15803D')),
      ] })),
    ],
  })
}

function graficoEquipes(d: DadosWord): Paragraph[] {
  const dados = d.atual.porEquipe
  if (dados.length === 0) return [new Paragraph({ children: [run('Nenhuma atividade concluída no exercício.', { italics: true, color: CINZA })] })]
  const maximo = Math.max(1, ...dados.map(x => x.valor))
  return dados.map(x => new Paragraph({
    spacing: { after: 40 },
    tabStops: [{ type: 'left' as never, position: 2600 }],
    children: [run(x.label, { size: 18 }), new TextRun({ children: [new Tab()] }), ...barra(x.valor, maximo, AZUL)],
  }))
}

function celulaPendente(texto: string, largura: number): TableCell {
  return new TableCell({
    width: { size: largura, type: WidthType.PERCENTAGE },
    margins: { top: 50, bottom: 50, left: 100, right: 100 },
    children: [new Paragraph({ children: [pendente(texto)] })],
  })
}

// Alinhamento ao planejamento institucional: metas previstas no Manual × resultados do exercício
// (a preencher, pois o sistema não registra esses indicadores) e ações do ano por programa do PPA.
function alinhamentoPlanejamento(d: DadosWord): (Paragraph | Table)[] {
  const { ano } = d
  const saida: (Paragraph | Table)[] = [
    new Paragraph({ heading: HeadingLevel.HEADING_3, keepNext: true, spacing: { before: 280, after: 80 }, children: [new TextRun({ text: 'Alinhamento ao planejamento institucional', bold: true, size: 22, color: AZUL, font: 'Calibri' })] }),
    ...paragrafos(`No ${FONTE_MANUAL}, o Eixo 2 – Infraestrutura Adequada tem como responsável a Coordenação de Gestão do Patrimônio e como objetivo garantir ambiente físico funcional, seguro e bem ocupado. Resultados-chave previstos: ${METAS_EIXO_2.map(m => m.replace(/\.$/, '')).join('; ')}. Entregável mínimo previsto para 2027: diagnóstico físico das unidades.`),
    ...paragrafos('A Gerência de Bens Imóveis integra o objetivo estratégico “Layoutização” (perspectiva Processos e Controles), voltado a ambientes otimizados, ergonômicos, eficientes e alinhados aos fluxos de processos, com os projetos e metas previstos no Quadro 3.'),
    new Paragraph({ keepNext: true, spacing: { before: 160, after: 80 }, children: [run(`Quadro 3 — Metas previstas no Planejamento Estratégico e resultados alcançados em ${ano}`, { bold: true, size: 20 })] }),
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      borders: bordasTabela,
      rows: [
        new TableRow({ tableHeader: true, children: [
          celula('Projeto estratégico', { largura: 36, negrito: true, fundo: AZUL, cor: 'FFFFFF' }),
          celula('Meta prevista', { largura: 36, negrito: true, fundo: AZUL, cor: 'FFFFFF' }),
          celula(`Resultado alcançado em ${ano}`, { largura: 28, negrito: true, fundo: AZUL, cor: 'FFFFFF' }),
        ] }),
        ...PROJETOS_GERENCIA_BENS_IMOVEIS.map((p, i) => new TableRow({ children: [
          celula(p.nome, { largura: 36, fundo: i % 2 ? 'F9FAFB' : undefined }),
          celula(p.meta, { largura: 36, fundo: i % 2 ? 'F9FAFB' : undefined }),
          celulaPendente('informar o resultado alcançado', 28),
        ] })),
      ],
    }),
    fonte(`Fonte: ${FONTE_MANUAL} (Eixo 2, p. 10; projetos de Layoutização, pp. 62–67). Metas previstas; os resultados do exercício não são registrados no sistema e devem ser informados pela Gerência.`),
  ]

  const todas = [...d.concluidas, ...d.emAndamento]
  const porPrograma = PROGRAMAS_PPA
    .map(p => ({ p, acoes: todas.filter(a => programasDosCodigos(a.campos[CHAVE_PROGRAMAS_PPA]).some(x => x.codigo === p.codigo)) }))
    .filter(x => x.acoes.length > 0)
    .sort((a, b) => b.acoes.length - a.acoes.length)

  saida.push(new Paragraph({ keepNext: true, spacing: { before: 200, after: 80 }, children: [run(`Quadro 4 — Ações do exercício de ${ano} e programas do PPA 2026–2029 a que se vinculam`, { bold: true, size: 20 })] }))
  if (porPrograma.length === 0) {
    saida.push(new Paragraph({ children: [run('Nenhuma ação do exercício foi vinculada a programa do PPA.', { italics: true, color: CINZA })] }))
  } else {
    saida.push(new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      borders: bordasTabela,
      rows: [
        new TableRow({ tableHeader: true, children: [
          celula('Programa do PPA 2026–2029', { largura: 38, negrito: true, fundo: AZUL, cor: 'FFFFFF' }),
          celula('Ações', { largura: 10, negrito: true, fundo: AZUL, cor: 'FFFFFF', alinhar: AlignmentType.CENTER }),
          celula('Processos (GEP)', { largura: 52, negrito: true, fundo: AZUL, cor: 'FFFFFF' }),
        ] }),
        ...porPrograma.map(({ p, acoes }, i) => new TableRow({ children: [
          celula(`${p.codigo} – ${p.nome}`, { largura: 38, fundo: i % 2 ? 'F9FAFB' : undefined }),
          celula(String(acoes.length), { largura: 10, negrito: true, alinhar: AlignmentType.CENTER, fundo: i % 2 ? 'F9FAFB' : undefined }),
          celula(acoes.map(a => `${a.gepNumero}/${a.gepAno}`).join('; '), { largura: 52, fundo: i % 2 ? 'F9FAFB' : undefined }),
        ] })),
      ],
    }))
  }
  saida.push(fonte(`Fonte: ${FONTE_PPA}; vinculação indicada para cada ação pelo seu objeto (uma ação pode se vincular a mais de um programa).`))
  return saida
}

function rotuloValor(rotulo: string, valor: string, vazio: string): Paragraph {
  return new Paragraph({ spacing: { after: 60 }, children: [run(`${rotulo}: `, { bold: true }), valor ? run(valor) : pendente(vazio)] })
}

export async function montarWordAnual(d: DadosWord, emitidoPor: string, emitidoEm: string): Promise<Buffer> {
  const { config, ano } = d
  const periodo = `01/01/${ano} a 31/12/${ano}`

  const cabecalho: Paragraph[] = []
  if (LOGO_BUFFER) {
    cabecalho.push(new Paragraph({ alignment: AlignmentType.CENTER, children: [new ImageRun({ data: LOGO_BUFFER, type: 'png', transformation: { width: 150, height: Math.round(150 * LOGO_PROPORCAO) } })] }))
  }
  cabecalho.push(
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 80 }, children: [new TextRun({ text: ORGAO_LINHA_1, bold: true, color: CINZA, size: 15 })] }),
    new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: ORGAO_LINHA_2, bold: true, color: CINZA, size: 15 })] }),
  )

  const capa: Paragraph[] = [
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { before: 360, after: 60 }, children: [new TextRun({ text: config.coordenacao.toUpperCase(), bold: true, size: 34, color: AZUL, font: 'Calibri' })] }),
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 60 }, children: [new TextRun({ text: `Relatório Executivo das Ações e Resultados — Exercício ${ano}`, bold: true, size: 26, color: TEXTO, font: 'Calibri' })] }),
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 240 }, children: [new TextRun({ text: config.gerencia.toUpperCase(), bold: true, size: 24, color: CINZA, font: 'Calibri' })] }),
    rotuloValor('DIRETORIA', config.diretoria, 'informar a Diretoria — o Manual Executivo vincula o eixo de Infraestrutura à Diretoria Executiva de Gestão de Pessoas; confirmar'),
    rotuloValor('COORDENAÇÃO', config.coordenacao, 'informar a Coordenação'),
    rotuloValor('Coordenador(a)', config.coordenador, 'informar o nome completo do(a) Coordenador(a)'),
  ]

  const corpo: (Paragraph | Table)[] = [
    tituloSecao('APRESENTAÇÃO GERAL DA COORDENAÇÃO'),
    ...paragrafos(d.narrativas.apresentacao_coordenacao),

    tituloSecao(config.gerencia.toUpperCase()),
    rotuloValor('Gerente', config.gerente, 'informar o nome completo do(a) Gerente'),

    tituloItem('1. Apresentação'),
    ...paragrafos(d.narrativas.apresentacao_gerencia),

    tituloItem(`2. Panorama Geral dos Resultados em ${ano}`),
    ...paragrafos(d.narrativas.panorama),
    ...(config.vinculacaoPpa ? [new Paragraph({ spacing: { after: 120 }, children: [run('Vinculação ao PPA 2026–2029: ', { bold: true }), run(config.vinculacaoPpa)] })] : []),
    new Paragraph({ keepNext: true, spacing: { before: 160, after: 80 }, children: [run(`Tabela 1 — Indicadores do exercício de ${ano}, com comparativo ao exercício anterior`, { bold: true, size: 20 })] }),
    tabelaIndicadores(d),
    fonte(`Fonte: ${FONTE_SISTEMA}. Período de referência: ${periodo}; comparativo: exercício de ${ano - 1}.`),
    new Paragraph({ keepNext: true, spacing: { before: 200, after: 80 }, children: [run(`Gráfico 1 — Demandas abertas e concluídas por mês, ${ano}`, { bold: true, size: 20 })] }),
    graficoMensal(d),
    fonte(`Fonte: ${FONTE_SISTEMA}. Período de referência: ${periodo}.`),
    new Paragraph({ keepNext: true, spacing: { before: 200, after: 80 }, children: [run(`Gráfico 2 — Atividades concluídas por equipe, ${ano}`, { bold: true, size: 20 })] }),
    ...graficoEquipes(d),
    fonte(`Fonte: ${FONTE_SISTEMA}. Período de referência: ${periodo}.`),

    ...alinhamentoPlanejamento(d),

    tituloItem('3. Ações Concluídas'),
    new Paragraph({ spacing: { after: 100 }, children: [run(`Ações, projetos, iniciativas e atividades concluídas durante o exercício de ${ano}. Cada ação corresponde a um processo (GEP) tratado pela Gerência.`, { color: CINZA, size: 20 })] }),
    ...blocosAcoes('CONCLUIDA', '3', d.concluidas, ano),

    tituloItem('4. Ações em Andamento'),
    new Paragraph({ spacing: { after: 100 }, children: [run(`Ações, projetos e iniciativas iniciadas ou desenvolvidas durante o exercício de ${ano} que ainda se encontram em execução. Situação na data de emissão do relatório.`, { color: CINZA, size: 20 })] }),
    ...blocosAcoes('ANDAMENTO', '4', d.emAndamento, ano),

    tituloItem('5. Considerações Finais'),
    ...paragrafos(d.narrativas.consideracoes_gerencia),

    tituloSecao('CONSIDERAÇÕES FINAIS GERAIS DA COORDENAÇÃO'),
    ...paragrafos(d.narrativas.consideracoes_coordenacao),

    new Paragraph({ spacing: { before: 360 }, border: { top: { style: BorderStyle.SINGLE, size: 4, color: BORDA, space: 6 } }, children: [run(`Documento gerado pelo ${FONTE_SISTEMA} em ${emitidoEm}, por ${emitidoPor}. Texto elaborado a partir dos registros do sistema (atividades, anexos e linha do tempo); revisar e complementar antes do encaminhamento.`, { size: 17, color: CINZA, italics: true })] }),
  ]

  const rodape = new Footer({
    children: [
      new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: RODAPE_ENDERECO, color: CINZA, size: 14 })] }),
      new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: RODAPE_CONTATO, color: CINZA, size: 14 })] }),
    ],
  })

  void PAGINA_LARGURA_PX
  const doc = new Document({
    creator: FONTE_SISTEMA,
    title: `${config.coordenacao} — Relatório Executivo das Ações e Resultados ${ano}`,
    sections: [{ properties: {}, footers: { default: rodape }, children: [...cabecalho, ...capa, ...corpo] }],
  })
  return Packer.toBuffer(doc)
}
