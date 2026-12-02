import { PageHeader } from '@/components/ui/page-header'
import { AuthError, ForbiddenError, requireCompanyRole } from '@/lib/auth'
import { Send } from 'lucide-react'

export const dynamic = 'force-dynamic'

export default async function MassDispatchLayout({ children }: { children: React.ReactNode }) {
  try {
    await requireCompanyRole('admin')
    return children
  } catch (error) {
    if (error instanceof AuthError || error instanceof ForbiddenError) {
      return (
        <div className="max-w-[880px]">
          <PageHeader
            icon={<Send size={22} />}
            title="Disparo em Massa (CSV)"
            description="Somente o Super Admin ou um Admin da empresa pode preparar e revisar lotes de disparo."
          />
        </div>
      )
    }
    throw error
  }
}
