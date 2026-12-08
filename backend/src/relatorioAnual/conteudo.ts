import crypto from 'crypto'
import { gerarTextoIA } from '../utils/ia'
import { lerCamposJson } from '../domain/relatorioAnual'
import { CATALOGO_PPA_PARA_PROMPT } from './contextoInstitucional'

export type TipoAcao = 'CONCLUIDA' | 'ANDAMENTO'

export const SEM_REGISTRO = 'Informação não registrada no sistema.'

// Campos de cada ação, na ordem e com os rótulos exigidos pela C.I. nº 135/2026 - SEPLAG.
export const CAMPOS_ACAO: Record<TipoAcao, { chave: string; rotulo: string }[]> = {
  CONCLUIDA: [
    { chave: 'contexto_objetivo', rotulo: 'Contextualização e objetivo da ação' },
    { chave: 'atividades_desenvolvidas', rotulo: 'Descrição das atividades desenvolvidas' },
    { chave: 'resultados', rotulo: 'Resultados quantitativos e qualitativos alcançados' },
    { chave: 'abrangencia', rotulo: 'Abrangência e público beneficiado' },
    { chave: 'beneficios', rotulo: 'Contribuições e benefícios gerados' },
  ],
  ANDAMENTO: [
    { chave: 'contexto_objetivo', rotulo: 'Contextualização e objetivo da ação' },
    { chave: 'atividades_realizadas', rotulo: 'Atividades e etapas já realizadas' },
    { chave: 'estagio_atual', rotulo: 'Estágio atual de execução' },
    { chave: 'resultados_parciais', rotulo: 'Resultados parciais alcançados' },
    { chave: 'etapas_pendentes', rotulo: 'Etapas pendentes e previsão de conclusão' },
    { chave: 'beneficios_esperados', rotulo: 'Resultados e benefícios esperados' },
  ],
}

const REGRAS_GERAIS = `REGRAS GERAIS
* Linguagem institucional, objetiva, clara e de caráter executivo, em português do Brasil, na terceira pessoa.
* Baseie-se SOMENTE nas informações recebidas. Não invente fatos, números, nomes, datas, metas, programas ou resultados.
* Não cite nomes de pessoas, nem os termos Interessado, Solicitante ou Responsável. Não mencione datas nem nomes de arquivos.
* Só apresente dados quantitativos (número de matrículas, lotes, áreas em metros quadrados, documentos, etc.) quando eles constarem das informações recebidas.
* Distinga as atividades executadas, as entregas realizadas e os benefícios produzidos.`

export const CHAVE_PROGRAMAS_PPA = 'programas_ppa'

const VINCULACAO_PPA = `* "programas_ppa": os códigos dos programas do PPA 2026–2029, do catálogo abaixo, aos quais a ação se vincula CLARAMENTE pelo seu objeto (por exemplo "5.6, 6.1"). Escolha apenas programas cuja descrição corresponda ao que a ação efetivamente tratou; se nenhum corresponder, use a string vazia "".

CATÁLOGO DE PROGRAMAS DO PPA 2026–2029
${CATALOGO_PPA_PARA_PROMPT}`

export const CHAVE_REGISTRO_DOC = 'registro_documento'
export const CHAVE_REGISTRO_LEGENDA = 'registro_legenda'

const REGISTRO_FOTOGRAFICO = `* "registro_documento": se a entrada trouxer "DOCUMENTOS DISPONÍVEIS PARA O REGISTRO FOTOGRÁFICO", o código (por exemplo "D2") do documento mais adequado para ilustrar esta ação no relatório. Prefira, nesta ordem: fotografias do imóvel, da área ou de vistorias; plantas, mapas, levantamentos e croquis; documentos que comprovem a entrega ou o resultado (matrícula, certidão, alvará, declaração, parecer conclusivo, ofício de resposta). Evite requerimentos, despachos de encaminhamento e documentos de conteúdo não lido. Sem documentos disponíveis, use "";
* "registro_legenda": legenda explicativa do documento escolhido, em português correto, em 1 frase de até 25 palavras, descrevendo o que o documento mostra ou comprova em relação à ação, sem citar nome de arquivo, datas ou nomes de pessoas. Sem documento escolhido, use "";`

const ENTRADA_ACAO = `A entrada descreve UMA demanda (a "ação"): suas atividades, checklist, observações, pendências externas e, quando existirem, a seção "INFORMAÇÕES COMPLEMENTARES" (fatos registrados diretamente pela gerência) e a seção "DOCUMENTOS ANEXADOS" (conteúdo já lido dos arquivos). Incorpore o que for relevante dessas fontes, de forma consolidada, sem copiar literalmente e sem repetir a mesma informação.`

export const PROMPT_ACAO: Record<TipoAcao, (ano: number) => string> = {
  CONCLUIDA: ano => `Atue como analista administrativo da Gerência de Patrimônio e redija o texto de UMA ação CONCLUÍDA no exercício de ${ano}, para o Relatório Executivo das Ações e Resultados da Secretaria Municipal de Planejamento e Gestão.

${ENTRADA_ACAO}

Responda com um objeto JSON com exatamente estas chaves (todas strings):
* "contexto_objetivo": contextualização e objetivo da ação (1 a 3 frases);
* "atividades_desenvolvidas": descrição das atividades desenvolvidas (até 5 frases, em texto corrido);
* "resultados": resultados quantitativos e qualitativos alcançados, com números apenas se constarem das informações (1 a 3 frases);
* "abrangencia": abrangência e público beneficiado, indicando o imóvel, a área, o órgão ou a unidade administrativa envolvida e quem é beneficiado, somente se decorrer das informações (1 a 2 frases);
* "beneficios": contribuições e benefícios gerados, limitados ao benefício institucional que decorre diretamente das providências registradas, sem números inventados (1 a 2 frases);
${REGISTRO_FOTOGRAFICO}
${VINCULACAO_PPA}

Quando uma chave não puder ser preenchida com base nas informações recebidas, use exatamente o texto: ${SEM_REGISTRO}

${REGRAS_GERAIS}

FORMATO: retorne SOMENTE o JSON válido, sem Markdown e sem texto antes ou depois.`,

  ANDAMENTO: ano => `Atue como analista administrativo da Gerência de Patrimônio e redija o texto de UMA ação EM ANDAMENTO no exercício de ${ano}, para o Relatório Executivo das Ações e Resultados da Secretaria Municipal de Planejamento e Gestão.

${ENTRADA_ACAO}

Responda com um objeto JSON com exatamente estas chaves (todas strings):
* "contexto_objetivo": contextualização e objetivo da ação (1 a 3 frases);
* "atividades_realizadas": atividades e etapas já realizadas (até 5 frases, em texto corrido);
* "estagio_atual": estágio atual de execução, deixando claro como a ação se encontra neste momento (1 a 3 frases);
* "resultados_parciais": resultados parciais alcançados, com números apenas se constarem das informações (1 a 2 frases);
* "etapas_pendentes": etapas pendentes e, se houver "Prazo cadastrado" na entrada, a previsão de conclusão; sem prazo cadastrado, não invente previsão (1 a 3 frases);
* "beneficios_esperados": resultados e benefícios esperados, limitados ao que decorre diretamente da finalidade da ação, sem números inventados (1 a 2 frases);
${REGISTRO_FOTOGRAFICO}
${VINCULACAO_PPA}

Quando uma chave não puder ser preenchida com base nas informações recebidas, use exatamente o texto: ${SEM_REGISTRO}

${REGRAS_GERAIS}

FORMATO: retorne SOMENTE o JSON válido, sem Markdown e sem texto antes ou depois.`,
}

export type ChaveNarrativa = 'apresentacao_gerencia' | 'panorama' | 'consideracoes_gerencia' | 'apresentacao_coordenacao' | 'consideracoes_coordenacao'

const USO_CONTEXTO = `Quando a entrada trouxer o "CONTEXTO INSTITUCIONAL", use-o para situar a Gerência e a Coordenação no planejamento da Secretaria (propósito, missão, eixo e objetivo estratégico, programas do PPA), citando a fonte pelo nome (Manual de Execução do Planejamento Estratégico da SEPLAG 2025–2028; Plano Plurianual 2026–2029). As metas e os projetos estratégicos são previstos: não os apresente como executados nem como resultados do exercício; os resultados do exercício vêm somente dos indicadores e das ações recebidos.

Separe com clareza dois planos: (1) a agenda estratégica PREVISTA (eixo, objetivo, projetos, programas do PPA) e (2) o trabalho efetivamente REGISTRADO no exercício (indicadores e ações recebidos). Não relacione o trabalho registrado aos projetos de Layoutização (layout, ergonomia, 5S, arquivos, ambientes) nem afirme que esses projetos avançaram, a menos que as ações recebidas tratem expressamente desses temas. Não use termos, programas, projetos ou expressões técnicas que não constem da entrada.

Cuidados com os números: distinga sempre demandas abertas, concluídas e em andamento (nunca diga que todas as demandas abertas foram concluídas); o tempo médio refere-se apenas às demandas concluídas. O registro no sistema começou em 2026: quando o exercício anterior não tiver dados, não afirme aumento, crescimento ou queda — diga apenas que não há base de comparação. As perspectivas para o exercício seguinte devem decorrer das ações em andamento e das pendências recebidas; os programas do PPA servem só como referência de alinhamento, sem criar compromissos, metas ou ações novas.

Estas instruções orientam a redação e nunca devem aparecer no texto: não escreva ressalvas sobre o próprio texto ou sobre o que ele deixa de afirmar (por exemplo, "sem que isso implique novas metas", "não devendo ser interpretado como resultado", "conforme as informações disponíveis"). Encerre com uma frase afirmativa sobre a situação ou as perspectivas.`

const FORMATO_TEXTO = `FORMATO: retorne SOMENTE o texto final, em parágrafos separados por uma linha em branco, sem título, sem listas, sem Markdown, sem introdução e sem explicações.`

export const PROMPT_NARRATIVA: Record<ChaveNarrativa, (ano: number) => string> = {
  apresentacao_gerencia: ano => `Redija a APRESENTAÇÃO da Gerência para o Relatório Executivo das Ações e Resultados do exercício de ${ano} da Secretaria Municipal de Planejamento e Gestão: breve contextualização da Gerência, destacando suas competências, atribuições, responsabilidades, áreas de atuação e sua contribuição para o cumprimento dos objetivos institucionais da Coordenação e da Secretaria.

Use o texto de competências informado na entrada. Se ele vier vazio, descreva a atuação somente a partir dos tipos de demanda tratados pela Gerência (sem citar leis, decretos ou atribuições formais). Escreva 2 parágrafos.

${USO_CONTEXTO}

${REGRAS_GERAIS}

${FORMATO_TEXTO}`,

  panorama: ano => `Redija a análise sintética e analítica do PANORAMA GERAL DOS RESULTADOS EM ${ano}: volume de demandas abertas e concluídas, atividades realizadas, tempo médio de conclusão, equipes envolvidas e a evolução em relação ao exercício anterior (comparar somente quando houver dados do exercício anterior diferentes de zero, informando a variação). Se a entrada trouxer um texto de vinculação ao PPA, inclua uma frase com essa vinculação. Escreva 1 a 2 parágrafos, usando apenas os números recebidos.

${USO_CONTEXTO}

${REGRAS_GERAIS}

${FORMATO_TEXTO}`,

  consideracoes_gerencia: ano => `Redija as CONSIDERAÇÕES FINAIS da Gerência para o exercício de ${ano}: avaliação geral da atuação, principais avanços, aprendizados, desafios enfrentados, oportunidades de melhoria e perspectivas de atuação para o exercício de ${ano + 1}. Os desafios devem decorrer somente dos dados recebidos (pendências externas, demandas aguardando terceiros, prazos vencidos, ações ainda em andamento). Escreva 3 parágrafos.

${USO_CONTEXTO}

${REGRAS_GERAIS}

${FORMATO_TEXTO}`,

  apresentacao_coordenacao: ano => `Redija a APRESENTAÇÃO GERAL DA COORDENAÇÃO para o Relatório Executivo das Ações e Resultados do exercício de ${ano}: contextualização da atuação da Coordenação, suas competências, áreas de responsabilidade e síntese dos principais resultados alcançados pelo conjunto de suas Gerências no exercício. Use o texto de competências informado; se vier vazio, descreva a atuação apenas a partir do trabalho evidenciado nos dados. Escreva 2 parágrafos.

${USO_CONTEXTO}

${REGRAS_GERAIS}

${FORMATO_TEXTO}`,

  consideracoes_coordenacao: ano => `Redija as CONSIDERAÇÕES FINAIS GERAIS DA COORDENAÇÃO para o exercício de ${ano}: análise integrada dos resultados alcançados, destacando as principais entregas, a contribuição das Gerências para os objetivos institucionais, os avanços promovidos, os desafios identificados e as perspectivas para o exercício de ${ano + 1}. Escreva 2 a 3 parágrafos.

${USO_CONTEXTO}

${REGRAS_GERAIS}

${FORMATO_TEXTO}`,
}

export const assinaturaDe = (prompt: string, entrada: string) =>
  crypto.createHash('sha256').update(prompt).update('\u0000').update(entrada).digest('hex')

export interface ConteudoAcao { campos: Record<string, string>; provedor: string }

// Pede o JSON da ação à IA; tenta de novo uma vez se a resposta não vier em JSON utilizável.
export async function gerarConteudoAcao(tipo: TipoAcao, ano: number, entrada: string): Promise<ConteudoAcao> {
  const chaves = [...CAMPOS_ACAO[tipo].map(c => c.chave), CHAVE_PROGRAMAS_PPA, CHAVE_REGISTRO_DOC, CHAVE_REGISTRO_LEGENDA]
  const prompt = PROMPT_ACAO[tipo](ano)
  let ultimoTexto = ''
  let provedor = 'claude'
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    const r = await gerarTextoIA(prompt, entrada, 2048)
    provedor = r.provedor
    ultimoTexto = r.texto
    const campos = lerCamposJson(r.texto, chaves)
    if (campos) return { campos, provedor }
  }
  // Sem JSON utilizável: guarda o texto como descrição das atividades, para não perder o conteúdo.
  const chaveTexto = tipo === 'CONCLUIDA' ? 'atividades_desenvolvidas' : 'atividades_realizadas'
  return { campos: { [chaveTexto]: ultimoTexto.replace(/```(?:json)?/gi, '').trim() }, provedor }
}

export async function gerarNarrativa(chave: ChaveNarrativa, ano: number, entrada: string): Promise<{ texto: string; provedor: string }> {
  const r = await gerarTextoIA(PROMPT_NARRATIVA[chave](ano), entrada, 2048)
  return { texto: r.texto.trim(), provedor: r.provedor }
}
