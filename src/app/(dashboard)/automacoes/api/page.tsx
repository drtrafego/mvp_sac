import { headers } from 'next/headers'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { ArrowLeft, KeyRound, ShieldAlert } from 'lucide-react'
import { AuthError, ForbiddenError, requireCompanyRole } from '@/lib/auth'
import { getEngineStatusForCompany } from '@/lib/automations/engine-status'
import { EventApiPanel } from '@/components/automations/event-api-panel'
import { PageHeader } from '@/components/ui/page-header'

export const dynamic = 'force-dynamic'

const DEFAULT_BASE_URL = 'https://sac.casaldotrafego.com'

function resolveBaseUrl(requestHeaders: { get(name: string): string | null }): string {
  const rawHost =
    requestHeaders.get('x-forwarded-host')?.split(',', 1)[0]?.trim() ||
    requestHeaders.get('host')?.split(',', 1)[0]?.trim() ||
    ''

  // Só host de DNS com porta opcional: o valor vai para um comando curl copiável.
  if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(rawHost)) {
    return DEFAULT_BASE_URL
  }

  const rawProto = requestHeaders
    .get('x-forwarded-proto')
    ?.split(',', 1)[0]
    ?.trim()
    .toLowerCase()
  const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https'
  return `${proto}://${rawHost}`
}

export default async function ApiEventosAutomacoesPage() {
  let company
  try {
    ;({ company } = await requireCompanyRole('admin'))
  } catch (error) {
    if (error instanceof ForbiddenError) {
      return (
        <div className="space-y-6 p-6">
          <PageHeader
            eyebrow="Automações"
            title="API de eventos"
            description="Apenas administradores da empresa configuram automações."
            icon={<KeyRound size={18} />}
          />
          <section className="rounded-2xl border border-line-subtle bg-surface-raised p-6 flex items-start gap-3">
            <ShieldAlert
              size={20}
              className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <h2 className="text-h3 text-fg font-semibold">Permissão necessária</h2>
              <p className="text-body text-fg-muted">
                Apenas administradores da empresa configuram automações.
              </p>
            </div>
          </section>
        </div>
      )
    }

    if (error instanceof AuthError) {
      redirect('/handler/sign-in')
    }

    throw error
  }

  const requestHeaders = await headers()
  const baseUrl = resolveBaseUrl(requestHeaders)
  const motor = getEngineStatusForCompany(company.id, company.slug)

  return (
    <div className="space-y-6 p-6">
      <div>
        <Link
          href="/automacoes"
          className="focus-ring inline-flex items-center gap-1.5 h-11 md:h-9 text-micro font-medium text-fg-muted hover:text-fg rounded-md px-1"
        >
          <ArrowLeft size={14} aria-hidden="true" />
          <span>Voltar para Automações de venda</span>
        </Link>
      </div>

      <PageHeader
        eyebrow="Automações"
        title="API de eventos"
        description="Envie vendas e pagamentos do seu sistema para o SAC. Cada evento entra na automação certa e para sozinho quando a pessoa paga."
        icon={<KeyRound size={18} />}
      />

      <EventApiPanel baseUrl={baseUrl} slug={company.slug} motor={motor} />
    </div>
  )
}
