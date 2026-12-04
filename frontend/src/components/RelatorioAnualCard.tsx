'use client'
import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import toast from 'react-hot-toast'
import { CalendarRange, ChevronDown, ChevronUp, FileText } from 'lucide-react'

interface ConfigAnual {
  diretoria: string
  coordenacao: string
  coordenador: string
  gerencia: string
  gerente: string
  competenciasCoordenacao: string
  competenciasGerencia: string
  vinculacaoPpa: string
}

interface EstadoPreparo {
  ano: number
  estado: 'NAO_INICIADO' | 'EM_ANDAMENTO' | 'CONCLUIDO' | 'ERRO'
  total: number
  feito: number
  etapa: string
  erro?: string
}

const espera = (ms: number) => new Promise(r => setTimeout(r, ms))

function baixar(blob: Blob, nome: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = nome
  a.click()
  URL.revokeObjectURL(url)
}

// Com responseType 'blob' o corpo do erro também vem como Blob — lê a mensagem de dentro dele.
async function mensagemDoErro(e: any, padrao: string): Promise<string> {
  const dados = e?.response?.data
  if (dados instanceof Blob) {
    try { return JSON.parse(await dados.text()).error || padrao } catch { return padrao }
  }
  return dados?.error || e?.message || padrao
}

export function RelatorioAnualCard() {
  const anoAtual = new Date().getFullYear()
  const anos = Array.from({ length: 6 }, (_, i) => anoAtual - i)
  const [ano, setAno] = useState(anoAtual)
  const [aberto, setAberto] = useState(false)
  const [form, setForm] = useState<ConfigAnual | null>(null)
  const [gerando, setGerando] = useState(false)
  const [progresso, setProgresso] = useState<EstadoPreparo | null>(null)

  const { data: config } = useQuery<ConfigAnual>({
    queryKey: ['relatorio-anual-config'],
    queryFn: () => api.get('/api/relatorios/anual/config').then(r => r.data),
  })
  useEffect(() => { if (config && !form) setForm(config) }, [config, form])

  const campo = (k: keyof ConfigAnual) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
    setForm(f => (f ? { ...f, [k]: e.target.value } : f))

  const salvar = async () => {
    if (!form) return
    try {
      await api.put('/api/relatorios/anual/config', form)
      toast.success('Dados do relatório salvos')
    } catch (e: any) { toast.error(await mensagemDoErro(e, 'Erro ao salvar os dados')) }
  }

  const gerar = async () => {
    setGerando(true)
    setProgresso(null)
    try {
      if (form) await api.put('/api/relatorios/anual/config', form)
      let estado: EstadoPreparo = (await api.post('/api/relatorios/anual/preparar', { ano })).data
      const limite = Date.now() + 30 * 60_000
      while (estado.estado === 'EM_ANDAMENTO') {
        setProgresso(estado)
        if (Date.now() > limite) throw new Error('A preparação do relatório demorou mais que o esperado. Tente novamente em instantes.')
        await espera(3000)
        estado = (await api.get('/api/relatorios/anual/status', { params: { ano } })).data
      }
      if (estado.estado === 'ERRO') {
        toast.error(estado.erro || 'Não foi possível preparar o relatório anual')
        return
      }
      const res = await api.get('/api/relatorios/anual/word', { params: { ano }, responseType: 'blob', timeout: 5 * 60_000 })
      baixar(res.data, `relatorio_anual_${ano}.docx`)
      toast.success('Relatório anual gerado!')
    } catch (e: any) {
      toast.error(await mensagemDoErro(e, 'Erro ao gerar o relatório anual'))
    } finally {
      setGerando(false)
      setProgresso(null)
    }
  }

  const percentual = progresso && progresso.total > 0 ? Math.round((progresso.feito / progresso.total) * 100) : 0

  return (
    <div className="card md:col-span-2">
      <div className="flex items-start gap-3 mb-4">
        <div className="w-10 h-10 bg-gray-100 rounded-xl flex items-center justify-center flex-shrink-0">
          <CalendarRange className="w-5 h-5 text-rose-500" />
        </div>
        <div>
          <h3 className="font-semibold text-gray-800">Relatório Anual</h3>
          <p className="text-sm text-gray-500 mt-0.5">
            Relatório Executivo das Ações e Resultados do exercício (C.I. nº 135/2026 – SEPLAG), em Word editável: panorama com indicadores e
            gráficos, ações concluídas e em andamento (uma por demanda), registros fotográficos e considerações finais. Redigido por IA a partir das
            atividades, anexos e linha do tempo — pode levar alguns minutos na primeira geração.
          </p>
        </div>
      </div>

      <div className="mb-4 p-3 bg-gray-50 rounded-lg flex flex-wrap items-center gap-3">
        <label className="text-xs font-medium text-gray-600" htmlFor="ano-anual">Ano:</label>
        <select id="ano-anual" className="input text-xs w-auto" value={ano} onChange={e => setAno(Number(e.target.value))} disabled={gerando}>
          {anos.map(a => <option key={a} value={a}>{a}</option>)}
        </select>
        <button type="button" onClick={() => setAberto(v => !v)} className="text-xs text-primary-700 hover:underline flex items-center gap-1 ml-auto">
          Dados da capa e textos de apresentação {aberto ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>
      </div>

      {aberto && form && (
        <div className="mb-4 p-3 border border-gray-100 rounded-lg space-y-3">
          <p className="text-xs text-gray-500">
            Preencha uma vez; ficam salvos. O que estiver vazio aparece destacado em amarelo no Word para você completar.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div><label className="label">Diretoria (à qual a Coordenação está subordinada)</label><input className="input" value={form.diretoria} onChange={campo('diretoria')} /></div>
            <div><label className="label">Coordenação</label><input className="input" value={form.coordenacao} onChange={campo('coordenacao')} /></div>
            <div><label className="label">Coordenador(a) — nome completo</label><input className="input" value={form.coordenador} onChange={campo('coordenador')} /></div>
            <div><label className="label">Gerência</label><input className="input" value={form.gerencia} onChange={campo('gerencia')} /></div>
            <div><label className="label">Gerente — nome completo</label><input className="input" value={form.gerente} onChange={campo('gerente')} /></div>
          </div>
          <div>
            <label className="label">Competências e atribuições da Coordenação (usado na apresentação geral)</label>
            <textarea className="input min-h-20" value={form.competenciasCoordenacao} onChange={campo('competenciasCoordenacao')} />
          </div>
          <div>
            <label className="label">Competências e atribuições da Gerência (usado na apresentação)</label>
            <textarea className="input min-h-20" value={form.competenciasGerencia} onChange={campo('competenciasGerencia')} />
          </div>
          <div>
            <label className="label">Vinculação ao PPA 2026–2029 (programas, projetos e metas), se aplicável</label>
            <textarea className="input min-h-16" value={form.vinculacaoPpa} onChange={campo('vinculacaoPpa')} />
          </div>
          <button type="button" onClick={salvar} disabled={gerando} className="btn-secondary text-xs">Salvar dados</button>
        </div>
      )}

      {gerando && (
        <div className="mb-4">
          <div className="flex justify-between text-xs text-gray-600 mb-1">
            <span>{progresso?.etapa || 'Iniciando...'}</span>
            <span>{progresso && progresso.total > 0 ? `${progresso.feito}/${progresso.total}` : ''}</span>
          </div>
          <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
            <div className="h-full bg-primary-600 transition-all" style={{ width: `${percentual}%` }} />
          </div>
        </div>
      )}

      <button onClick={gerar} disabled={gerando} className="btn-primary text-xs w-full justify-center">
        <FileText className="w-3.5 h-3.5" /> {gerando ? 'Gerando relatório anual...' : `Gerar Relatório Anual ${ano} (Word)`}
      </button>
    </div>
  )
}
