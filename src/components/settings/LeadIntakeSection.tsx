'use client'

import { useState } from 'react'
import { Copy, Globe } from 'lucide-react'

/**
 * Endereço de entrada de leads por formulário de site, Elementor ou API (paridade com o CRM antigo).
 * O endereço só é buscado quando o administrador clica em "Mostrar endereço": o token fica fora da tela até lá.
 */
export function LeadIntakeSection() {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)

  async function reveal() {
    setError('')
    try {
      const response = await fetch('/api/settings/lead-intake', { cache: 'no-store' })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Não foi possível carregar.')
      setUrl(data.url)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível carregar.')
    }
  }

  async function copy() {
    await navigator.clipboard.writeText(url)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <section className="panel space-y-4 p-[var(--space-card)]" aria-labelledby="lead-intake-title">
      <div>
        <h2 id="lead-intake-title" className="text-h2 text-fg flex items-center gap-2">
          <Globe size={18} aria-hidden="true" /> Entrada de leads do site
        </h2>
        <p className="text-body text-fg-muted">
          Use este endereço no formulário do site, no webhook do Elementor ou em qualquer sistema que envie leads. Aceita nome, e-mail, telefone ou WhatsApp, empresa, mensagem, UTMs e identificadores de clique. Quem tem o endereço consegue criar leads: não publique em lugar aberto além do próprio formulário.
        </p>
      </div>
      {url ? (
        <div className="flex flex-wrap items-center gap-2">
          <input readOnly value={url} aria-label="Endereço de entrada de leads" className="h-11 min-w-0 flex-1 rounded-xl border border-line-default bg-surface-inset px-3 text-body text-fg" onFocus={event => event.currentTarget.select()} />
          <button type="button" onClick={copy} className="focus-ring inline-flex h-11 items-center gap-2 rounded-xl border border-line-default px-4 text-sm font-semibold text-fg">
            <Copy size={16} aria-hidden="true" /> {copied ? 'Copiado' : 'Copiar'}
          </button>
        </div>
      ) : (
        <button type="button" onClick={reveal} className="focus-ring h-11 rounded-xl border border-line-default px-4 text-sm font-semibold text-fg">Mostrar endereço</button>
      )}
      {error ? <p role="alert" className="text-body text-st-negativo">{error}</p> : null}
    </section>
  )
}
