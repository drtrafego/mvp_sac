import Link from 'next/link'
import { redirect } from 'next/navigation'
import { ArrowLeft, ShieldAlert, Workflow } from 'lucide-react'
import { AuthError, ForbiddenError, requireCompanyRole } from '@/lib/auth'
import { AutomationIdParamSchema } from '@/lib/automations/schemas'
import { PageHeader } from '@/components/ui/page-header'
import { AutomationHistory } from '@/components/automations/automation-history'

export const dynamic = 'force-dynamic'

type PageProps = {
  params: Promise<{ id: string }>
}

export default async function AutomacaoHistoricoPage({ params }: PageProps) {
  try {
    await requireCompanyRole('admin')
  } catch (error) {
    if (error instanceof ForbiddenError) {
      return (
        <div className="space-y-6">
          <PageHeader
            eyebrow="Automações"
            title="Automações de venda"
            description="Apenas administradores da empresa configuram automações."
            icon={<Workflow size={18} />}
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

  const { id: rawId } = await params
  const parsed = /^\d+$/.test(rawId) ? AutomationIdParamSchema.safeParse(rawId) : null

  if (!parsed || !parsed.success) {
    return (
      <div className="space-y-6">
        <PageHeader
          eyebrow="Automações"
          title="Automação não encontrada"
          description="Esta automação não existe ou é de outra empresa."
          icon={<Workflow size={18} />}
        />
        <section className="rounded-2xl border border-line-subtle bg-surface-raised p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <p className="text-body text-fg-muted">
            O código informado na página não corresponde a uma automação válida.
          </p>
          <Link
            href="/automacoes"
            className="focus-ring inline-flex items-center justify-center gap-2 h-11 md:h-9 px-4 rounded-[var(--r-md)] border border-line-subtle bg-surface-inset text-sm font-medium text-fg hover:bg-surface-overlay transition-colors shrink-0"
          >
            <ArrowLeft size={15} aria-hidden="true" />
            <span>Voltar para a lista</span>
          </Link>
        </section>
      </div>
    )
  }

  return <AutomationHistory automacaoId={parsed.data} />
}
