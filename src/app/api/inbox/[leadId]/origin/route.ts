export const dynamic = 'force-dynamic'

// GET /api/inbox/:leadId/origin
// Origem do lead (anúncio, formulário, LP, Instagram ou direto) e linha do
// tempo, para a aba Detalhes do painel "Atendimento SAC". Só leitura, só dados
// já gravados (sem chamada à Graph API) e sempre escopado pela empresa da
// sessão: lead de outra empresa responde 404, igual a lead inexistente.

import { NextResponse } from 'next/server'
import { z } from 'zod'
import { db } from '@/lib/db'
import { requireCompanyRole, ForbiddenError, AuthError } from '@/lib/auth'
import { MAX_PG_INT, drizzleExecutor, loadLeadOriginDetails } from '@/lib/lead-origin-loader'

// id é integer no Postgres: acima de 2147483647 o banco recusa, então nem consulta.
const leadIdSchema = z.string().regex(/^\d{1,10}$/).transform(Number).refine(n => Number.isSafeInteger(n) && n > 0 && n <= MAX_PG_INT)

// requireCompany() faz redirect() do Next quando não há sessão: numa rota de
// API isso deve virar 401, não 500.
function isNextRedirect(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'digest' in error && String((error as { digest?: unknown }).digest).startsWith('NEXT_REDIRECT')
}

function noStoreJson(body: unknown, init?: ResponseInit): NextResponse {
  const response = NextResponse.json(body, init)
  response.headers.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
  response.headers.set('Pragma', 'no-cache')
  response.headers.set('Expires', '0')
  return response
}

type Params = { params: Promise<{ leadId: string }> }

export async function GET(_req: Request, { params }: Params): Promise<NextResponse> {
  try {
    const parsed = leadIdSchema.safeParse((await params).leadId)
    if (!parsed.success) return noStoreJson({ error: 'ID inválido' }, { status: 400 })

    const { company } = await requireCompanyRole('membro')
    const details = await loadLeadOriginDetails(drizzleExecutor(db as unknown as Parameters<typeof drizzleExecutor>[0]), company.id, parsed.data)
    if (!details) return noStoreJson({ error: 'Lead não encontrado' }, { status: 404 })
    return noStoreJson({ details })
  } catch (err: unknown) {
    if (err instanceof ForbiddenError || err instanceof AuthError) return noStoreJson({ error: err.message }, { status: err.status })
    if (isNextRedirect(err)) return noStoreJson({ error: 'Sem sessão.' }, { status: 401 })
    console.error('[inbox/origin] falha ao carregar origem do lead', err instanceof Error ? err.message : 'erro')
    return noStoreJson({ error: 'Erro ao carregar a origem do lead' }, { status: 500 })
  }
}
