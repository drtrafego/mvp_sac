'use client'

import { useState } from 'react'
import { Users } from 'lucide-react'

type Preview = {
  recebidos: number
  totalNoAparelho: number | null
  validos: number
  jaNoSac: number
  novos: number
  descartados: { semTelefone: number; naoPessoa: number; numeroInvalido: number; duplicados: number }
  truncated: boolean
  nextOffset: number | null
  amostra: Array<{ nome: string | null; telefone: string }>
}

type ImportResult = { inserted: number; updated: number; skipped: number; total: number }

const IMPORT_CHUNK = 300
const AGENDA_TAG = 'agenda-whatsapp'

async function readError(res: Response, fallback: string): Promise<string> {
  const data: unknown = await res.json().catch(() => null)
  if (data && typeof data === 'object' && 'error' in data && typeof (data as { error: unknown }).error === 'string') {
    return (data as { error: string }).error
  }
  return fallback
}

// Puxa a agenda do WhatsApp conectado pela UazAPI. Mostra primeiro o que entraria
// (só números) e só grava depois do clique de confirmação. Não envia mensagem.
export function UazapiContactsImport() {
  const [busy, setBusy] = useState<'preview' | 'import' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [result, setResult] = useState<ImportResult | null>(null)
  // Onde a leitura da agenda começa. Agendas muito grandes são lidas em partes.
  const [offset, setOffset] = useState(0)
  const [nextOffset, setNextOffset] = useState<number | null>(null)
  const [partial, setPartial] = useState(false)

  async function loadPreview(fromOffset = 0) {
    setBusy('preview')
    setError(null)
    setResult(null)
    try {
      const res = await fetch('/api/uazapi/contacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'preview', offset: fromOffset }),
      })
      if (!res.ok) throw new Error(await readError(res, 'Não consegui ler a agenda agora.'))
      const data = (await res.json()) as Preview
      setOffset(fromOffset)
      setNextOffset(data.truncated ? data.nextOffset : null)
      setPartial(false)
      setPreview(data)
    } catch (err) {
      setPreview(null)
      setError(err instanceof Error ? err.message : 'Não consegui ler a agenda agora.')
    } finally {
      setBusy(null)
    }
  }

  async function runImport() {
    setBusy('import')
    setError(null)
    try {
      const listRes = await fetch('/api/uazapi/contacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'items', offset }),
      })
      if (!listRes.ok) throw new Error(await readError(listRes, 'Não consegui ler a agenda agora.'))
      const { items, truncated, nextOffset: itemsNext } = (await listRes.json()) as {
        items: Array<{ phone: string; name?: string }>
        truncated?: boolean
        nextOffset?: number | null
      }

      const total: ImportResult = { inserted: 0, updated: 0, skipped: 0, total: items.length }
      for (let i = 0; i < items.length; i += IMPORT_CHUNK) {
        const res = await fetch('/api/leads/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: items.slice(i, i + IMPORT_CHUNK),
            defaultSource: 'agenda_whatsapp',
            fileName: 'agenda-whatsapp-uazapi',
            tag: AGENDA_TAG,
          }),
        })
        if (!res.ok) throw new Error(await readError(res, 'A importação parou no meio. Rode de novo: quem já entrou não duplica.'))
        const part = (await res.json()) as Partial<ImportResult>
        total.inserted += part.inserted ?? 0
        total.updated += part.updated ?? 0
        total.skipped += part.skipped ?? 0
      }
      setResult(total)
      // O ponto de continuação é o da leitura que de fato gravou, não o da prévia.
      setNextOffset(truncated ? itemsNext ?? null : null)
      setPartial(Boolean(truncated))
      setPreview(null)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'A importação falhou.'
      // O que já entrou não conta como novo: refaz a prévia para o número não ficar velho.
      await loadPreview(offset)
      setError(message)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="card bg-surface-raised border border-line-subtle p-5 rounded-2xl space-y-3">
      <div className="flex items-center gap-2">
        <div className="p-2 rounded-xl bg-surface-inset border border-line-subtle">
          <Users size={18} className="text-fg-muted" />
        </div>
        <div>
          <h3 className="text-h3 text-fg font-bold">Contatos da agenda do WhatsApp</h3>
          <p className="text-micro text-fg-subtle">
            Traz para o SAC os contatos salvos no celular conectado pela UazAPI. Só lê: nenhuma mensagem é enviada.
          </p>
        </div>
      </div>

      {error && <p role="alert" className="text-micro text-brand-ink">{error}</p>}

      {result && (
        <p className="text-micro text-emerald-400">
          Pronto: {result.inserted} contatos novos entraram com a etiqueta &ldquo;{AGENDA_TAG}&rdquo;
          {result.skipped > 0 ? ` (${result.skipped} ficaram de fora)` : ''}. Nenhuma mensagem foi enviada.
          {nextOffset === null && partial ? ' A leitura da agenda ficou parcial: rode de novo mais tarde para conferir o resto.' : ''}
        </p>
      )}

      {preview && (
        <div className="space-y-2 text-micro">
          <div className="flex justify-between"><span className="text-fg-subtle">Contatos lidos na agenda:</span><span className="num font-bold text-fg">{preview.recebidos}</span></div>
          <div className="flex justify-between"><span className="text-fg-subtle">Números válidos:</span><span className="num font-bold text-fg">{preview.validos}</span></div>
          <div className="flex justify-between"><span className="text-fg-subtle">Já estão no SAC:</span><span className="num font-bold text-fg">{preview.jaNoSac}</span></div>
          <div className="flex justify-between"><span className="text-fg-subtle">Novos para importar:</span><span className="num font-bold text-emerald-400">{preview.novos}</span></div>
          {(preview.descartados.semTelefone + preview.descartados.naoPessoa + preview.descartados.numeroInvalido + preview.descartados.duplicados) > 0 && (
            <p className="text-fg-subtle">
              Deixados de fora: {preview.descartados.semTelefone} sem número visível, {preview.descartados.naoPessoa} que não são pessoas (grupos/canais), {preview.descartados.numeroInvalido} com número inválido, {preview.descartados.duplicados} repetidos.
            </p>
          )}
          {preview.truncated && <p className="text-brand-ink">{preview.nextOffset !== null ? 'A agenda é grande e foi lida só até aqui. Importe esta parte e depois clique em “Ler a próxima parte da agenda” para continuar de onde parou.' : 'A leitura parou antes do fim da agenda e não consegui continuar daqui. Tente de novo mais tarde.'}</p>}
          {preview.amostra.length > 0 && (
            <ul className="text-fg-subtle list-disc pl-4">
              {preview.amostra.map((contact, index) => (
                <li key={index}>{contact.nome ?? 'Sem nome'} · {contact.telefone}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <button
          type="button"
          onClick={() => loadPreview(0)}
          disabled={busy !== null}
          className="w-full text-center text-micro font-semibold py-2 rounded-xl bg-surface-inset text-fg-muted hover:text-fg hover:bg-surface-raised border border-line-subtle transition-all disabled:opacity-60"
        >
          {busy === 'preview' ? 'Lendo a agenda…' : 'Ver contatos da agenda'}
        </button>
        {nextOffset !== null && !(preview && preview.novos > 0) && (
          <button
            type="button"
            onClick={() => loadPreview(nextOffset)}
            disabled={busy !== null}
            className="w-full text-center text-micro font-semibold py-2 rounded-xl bg-surface-inset text-fg-muted hover:text-fg hover:bg-surface-raised border border-line-subtle transition-all disabled:opacity-60"
          >
            Ler a próxima parte da agenda
          </button>
        )}
        {preview && preview.novos > 0 && (
          <button
            type="button"
            onClick={runImport}
            disabled={busy !== null}
            className="w-full text-center text-micro font-semibold py-2 rounded-xl bg-emerald-500/10 text-emerald-400 hover:bg-emerald-500/20 border border-emerald-500/30 transition-all disabled:opacity-60"
          >
            {busy === 'import' ? 'Importando…' : `Importar ${preview.novos} contatos novos`}
          </button>
        )}
      </div>
    </div>
  )
}
