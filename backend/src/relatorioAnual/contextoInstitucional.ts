// Conteúdo institucional extraído de documentos oficiais, usado para contextualizar o Relatório
// Anual e vincular as ações ao planejamento. Só entra aqui o que consta literalmente nos
// documentos; nada é atribuído como "resultado" — são metas e diretrizes previstas.
//
// Fontes:
//  - Manual de Execução do Planejamento Estratégico – SEPLAG 2025–2028 (Manual Executivo, Diretores)
//  - Plano Plurianual (PPA) 2026–2029 do Município de Vitória da Conquista

export const FONTE_MANUAL = 'Manual de Execução do Planejamento Estratégico – SEPLAG 2025–2028'
export const FONTE_PPA = 'Plano Plurianual (PPA) 2026–2029 do Município de Vitória da Conquista'

export interface ProgramaPpa {
  codigo: string
  nome: string
  tema: string
  resumo: string
}

// Programas do PPA que se relacionam ao trabalho da Gerência (regularização, registro e cadastro
// de áreas públicas, gestão de processos). Os números e nomes são os do próprio PPA.
export const PROGRAMAS_PPA: ProgramaPpa[] = [
  {
    codigo: '5.6', nome: 'Território Legal', tema: 'Cooperação e Paz Social',
    resumo: 'Segurança jurídica e regularização fundiária: mapeamento técnico e jurídico de territórios em situação irregular, articulação com cartórios e órgãos de justiça e entrega de títulos. Inclui as diretrizes de legalizar moradias em ocupações consolidadas (até 2029) e de criar o Cadastro Único Fundiário Municipal, com banco de dados georreferenciado e mapeamento de áreas irregulares (até 2028).',
  },
  {
    codigo: '1.11', nome: 'Habita Conquista', tema: 'Inclusão e direitos',
    resumo: 'Direito à moradia e à permanência segura no território: produção habitacional, regularização fundiária (tratada como prioridade), urbanização e locação social; inclui as iniciativas Morar Legal, Doação de Lotes para Famílias de Baixa Renda, Lote Cidadão e Regularização Fundiária REURB Social.',
  },
  {
    codigo: '6.1', nome: 'Equilíbrio Fiscal', tema: 'Governança e Geração de Valor Público',
    resumo: 'Sustentabilidade fiscal e melhor arrecadação própria; inclui a iniciativa Recadastra Conquista (atualizar o cadastro imobiliário e mobiliário) e a diretriz de atualização cadastral.',
  },
  {
    codigo: '6.7', nome: 'Planejamento Integrado de Alto Desempenho', tema: 'Governança e Geração de Valor Público',
    resumo: 'Gestão por resultados, painéis de desempenho e integração entre áreas; inclui o Processo Eletrônico SEI, a Unidade de Modelagem de Processos, a Campanha contra o Desperdício, o PMVC Sustentável e a modernização física de estruturas administrativas.',
  },
  {
    codigo: '6.10', nome: 'Conquista Conforme', tema: 'Governança e Geração de Valor Público',
    resumo: 'Integridade, controle, auditoria e conformidade no uso dos recursos públicos; inclui a normatização de processos administrativos.',
  },
]

const porCodigo = new Map(PROGRAMAS_PPA.map(p => [p.codigo, p]))

// Lê os códigos de programa devolvidos pela IA ("5.6, 6.1" ou "5.6 6.1") e devolve só os que
// existem no catálogo, sem repetir.
export function programasDosCodigos(texto: string | undefined): ProgramaPpa[] {
  if (!texto) return []
  const achados = texto.match(/\d{1,2}\.\d{1,2}/g) ?? []
  const vistos = new Set<string>()
  const lista: ProgramaPpa[] = []
  for (const c of achados) {
    const p = porCodigo.get(c)
    if (p && !vistos.has(c)) { vistos.add(c); lista.push(p) }
  }
  return lista
}

export const CATALOGO_PPA_PARA_PROMPT = PROGRAMAS_PPA.map(p => `* ${p.codigo} – ${p.nome}: ${p.resumo}`).join('\n')

export interface ProjetoEstrategico {
  nome: string
  meta: string
}

// Projetos da Gerência de Bens Imóveis (objetivo estratégico "Layoutização") e a meta prevista
// de cada um, como no Manual (Parte V, projetos 40 a 47).
export const PROJETOS_GERENCIA_BENS_IMOVEIS: ProjetoEstrategico[] = [
  { nome: 'Layout 360° – reestruturação física e funcional baseada em processos', meta: 'Mapear e redesenhar 100% das áreas críticas até 2027.' },
  { nome: 'Ergonomia Preventiva – adequação física e de postos de trabalho', meta: 'Adequar 80% dos postos críticos até 2028.' },
  { nome: 'Fluxo Limpo – organização física e redução de desperdícios (Lean 5S)', meta: 'Realizar 12 auditorias 5S por ano e atingir Índice 5S de 85 pontos até 2027.' },
  { nome: 'Layout Seguro – prevenção de riscos e conformidade normativa', meta: 'Reduzir 40% dos riscos físicos até 2027 e certificar 100% das áreas críticas até 2028.' },
  { nome: 'Ambientes Inteligentes – tecnologia a serviço do layout', meta: 'Modernizar 100% das salas de decisão até 2028.' },
  { nome: 'Organograma Físico – alinhamento entre estrutura organizacional e espaços', meta: 'Implementar setorização em 100% das áreas de atendimento e reduzir 30% do tráfego interno até 2028.' },
  { nome: 'Arquivos Zero – repositório digital e limpeza de espaços', meta: 'Digitalizar 100% dos documentos obrigatórios e reduzir 80% do volume físico de arquivos até 2028.' },
  { nome: 'Layoutização Contínua – governança do layout', meta: 'Realizar 4 auditorias anuais e elevar o Índice de Layoutização para 85 pontos ou mais até 2028.' },
]

export const METAS_EIXO_2 = [
  'Concluir o diagnóstico físico de 100% das unidades em 2027.',
  'Resolver 90% ou mais dos chamados de infraestrutura dentro do SLA.',
  'Reorganizar (layout) ao menos 1 unidade-piloto até 2026.',
]

// Texto entregue à IA nas apresentações, no panorama e nas considerações finais.
export const CONTEXTO_INSTITUCIONAL = `CONTEXTO INSTITUCIONAL (fontes oficiais — use para contextualizar; as metas e projetos abaixo são PREVISTOS, não afirme que foram executados nem atribua a eles resultados que não constem dos dados do exercício)

[${FONTE_MANUAL}]
- Propósito da SEPLAG: garantir o funcionamento da máquina administrativa, cuidando do planejamento, da gestão de pessoas, patrimônio, logística e inovação nos processos internos.
- Missão da SEPLAG: potencializar a gestão de pessoas, bens, produtos e serviços para viabilizar as políticas públicas do Município, em apoio às demais Secretarias, e em confluência com o planejamento, a modernização, a padronização e a garantia da eficiência, por meio de relações humanizadas, participativas, transversais, transparentes, em um ambiente saudável.
- Visão da SEPLAG: ser reconhecida, na região Nordeste, pela excelência na gestão de pessoas e de recursos públicos, fundamentada na conformidade legal, na otimização de gastos e na valorização dos servidores até 2028.
- Pilares: compromisso com a verdade; bem-estar para estar bem; entusiasmo pelo que faz; senso de pertencimento; operações efetivas e eficazes; celeridade com segurança; conformidade normativa; ética organizacional.
- Responsabilidades: as Diretorias respondem pela Governança; as Coordenações são donas do objetivo de entrega; as Gerências executam as iniciativas.
- Eixo 2 – Infraestrutura Adequada (grupo de Governança sob a Diretoria Executiva de Gestão de Pessoas; Coordenação responsável: Coordenação de Gestão do Patrimônio): objetivo "garantir ambiente físico funcional, seguro e bem ocupado". Resultados-chave: ${METAS_EIXO_2.join(' ')} Entregável mínimo (2027): diagnóstico físico das unidades. Vinculado ao ODS 16.
- Projetos estratégicos do eixo na Coordenação (Gerência de Manutenção): Infra 360°, SEPLAG Connect, Infra Segura (manutenção preventiva e gestão patrimonial), Salas Híbridas e Ambientes Multiuso, Acessibilidade Total, SEPLAG Verde e Mapa de Infraestrutura.
- Gerência de Bens Imóveis (objetivo estratégico "Layoutização", perspectiva Processos e Controles — ambientes otimizados, ergonômicos, eficientes e alinhados aos fluxos de processos): ${PROJETOS_GERENCIA_BENS_IMOVEIS.map(p => p.nome.split(' – ')[0]).join('; ')}.
- Eixo 9 – Redução das Despesas: o Patrimônio participa com o descarte e o reaproveitamento de bens (projeto Descarte & Recuperação – Patrimônio Eficiente, na Gerência de Bens Móveis e Veículos).

[${FONTE_PPA}]
${PROGRAMAS_PPA.map(p => `- Programa ${p.codigo} – ${p.nome} (${p.tema}): ${p.resumo}`).join('\n')}
- Observação: o Manual indica o programa 6.5 do PPA como âncora do eixo de infraestrutura; no PPA 2026–2029 o programa de planejamento e gestão de alto desempenho consta como 6.7.`
