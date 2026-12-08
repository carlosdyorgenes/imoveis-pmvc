// Registro fotográfico do Relatório Anual: a IA escolhe, entre as imagens e os PDFs anexados à
// demanda, o documento mais adequado para ilustrar a ação, identificando-o por um código curto
// (D1, D2...). Aqui ficam as partes puras: montar a lista entregue à IA e traduzir o código.

export interface CandidatoRegistro {
  documentoId: string
  tipo: 'IMAGEM' | 'PDF'
  nome: string
  atividadeTitulo: string
  resumo: string | null
  criadoEm: Date
}

export const MAX_CANDIDATOS = 12

// Imagens primeiro (registro fotográfico propriamente dito), depois PDFs; dentro de cada grupo, os
// mais recentes primeiro.
export function ordenarCandidatos(lista: CandidatoRegistro[]): CandidatoRegistro[] {
  const porData = (a: CandidatoRegistro, b: CandidatoRegistro) => b.criadoEm.getTime() - a.criadoEm.getTime()
  return [...lista.filter(c => c.tipo === 'IMAGEM').sort(porData), ...lista.filter(c => c.tipo === 'PDF').sort(porData)].slice(0, MAX_CANDIDATOS)
}

export function montarSecaoRegistros(candidatos: CandidatoRegistro[]): { texto: string; porCodigo: Map<string, string> } {
  const porCodigo = new Map<string, string>()
  if (candidatos.length === 0) return { texto: '', porCodigo }
  const linhas = ['DOCUMENTOS DISPONÍVEIS PARA O REGISTRO FOTOGRÁFICO (identifique pelo código):']
  candidatos.forEach((c, i) => {
    const codigo = `D${i + 1}`
    porCodigo.set(codigo, c.documentoId)
    const tipo = c.tipo === 'IMAGEM' ? 'imagem' : 'PDF (será usada a 1ª página)'
    const conteudo = c.resumo ? c.resumo.replace(/\s+/g, ' ').trim().slice(0, 350) : 'conteúdo não lido'
    linhas.push(`- ${codigo} [${tipo}] arquivo "${c.nome}", atividade "${c.atividadeTitulo}": ${conteudo}`)
  })
  return { texto: linhas.join('\n'), porCodigo }
}

export function resolverCodigo(texto: string | undefined, porCodigo: Map<string, string>): string | null {
  const m = (texto || '').toUpperCase().match(/D\d+/)
  return m ? porCodigo.get(m[0]) ?? null : null
}

// Escolha de reserva quando a IA não indica um código válido: a imagem mais recente; sem imagem,
// o PDF mais recente.
export function escolhaPadrao(candidatos: CandidatoRegistro[]): CandidatoRegistro | null {
  return candidatos.find(c => c.tipo === 'IMAGEM') ?? candidatos[0] ?? null
}

export function legendaPadrao(c: CandidatoRegistro): string {
  const tipo = c.tipo === 'IMAGEM' ? 'Registro fotográfico' : 'Documento'
  return `${tipo} da atividade “${c.atividadeTitulo.trim()}”.`
}

// Garante a forma de legenda: primeira letra maiúscula, ponto final, sem espaços duplicados.
export function normalizarLegenda(texto: string): string {
  const limpo = texto.replace(/\s+/g, ' ').trim().replace(/^["“”']+|["“”']+$/g, '')
  if (!limpo) return ''
  const comMaiuscula = limpo.charAt(0).toUpperCase() + limpo.slice(1)
  return /[.!?]$/.test(comMaiuscula) ? comMaiuscula : `${comMaiuscula}.`
}
