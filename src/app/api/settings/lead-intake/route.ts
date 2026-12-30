// Endereço e token da entrada pública de leads da empresa (só admin da empresa vê).
// O token é derivado do segredo de webhook e da empresa (lib/lead-intake.ts): nada fica guardado.
import { NextRequest, NextResponse } from 'next/server'
import { AuthError, ForbiddenError, forbiddenResponse, requireCompanyRole } from '@/lib/auth'
import { leadIntakeSecret, leadIntakeToken } from '@/lib/lead-intake'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const secret = leadIntakeSecret()
    if (!secret) return NextResponse.json({ error: 'Segredo de webhook não configurado no servidor.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } })
    const base = `${req.nextUrl.origin}/api/webhooks/leads/${company.slug}`
    return NextResponse.json(
      { url: `${base}?token=${leadIntakeToken(company.id, secret)}`, endpoint: base },
      { headers: { 'Cache-Control': 'no-store' } },
    )
  } catch (error) {
    if (error instanceof AuthError) return NextResponse.json({ error: 'Não autenticado' }, { status: 401 })
    if (error instanceof ForbiddenError) return forbiddenResponse(error.message)
    throw error
  }
}
