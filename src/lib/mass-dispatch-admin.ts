import { NextResponse } from 'next/server'
import { AuthError, ForbiddenError, requireCompanyRole } from '@/lib/auth'

/**
 * Route handlers must turn the auth contract into an HTTP response. Keeping
 * this helper in one place also makes it hard for a new batch endpoint to
 * accidentally fall back to requireCompany() (membership-only access).
 */
export async function requireMassDispatchAdmin() {
  try {
    return { access: await requireCompanyRole('admin') as Awaited<ReturnType<typeof requireCompanyRole>> }
  } catch (error) {
    if (error instanceof AuthError || error instanceof ForbiddenError) {
      return { response: NextResponse.json({ error: error.message }, { status: error.status }) }
    }
    throw error
  }
}
