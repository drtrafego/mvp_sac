import { redirect } from 'next/navigation'
import { ShieldAlert, Workflow } from 'lucide-react'
import { AuthError, ForbiddenError, requireCompanyRole } from '@/lib/auth'
import { PageHeader } from '@/components/ui/page-header'
import { AutomationList } from '@/components/automations/automation-list'

export const dynamic = 'force-dynamic'

export default async function AutomacoesPage() {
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
            <ShieldAlert size={20} className="shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <h2 className="text-h3 text-fg font-semibold">Permissão necessária</h2>
              <p className="text-body text-fg-muted">
                Apenas administradores da empresa configuram automações. Fale com um administrador
                caso precise criar ou editar um fluxo.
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

  return <AutomationList />
}
