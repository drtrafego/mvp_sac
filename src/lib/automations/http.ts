import { NextResponse } from 'next/server'
import { ZodError, type z } from 'zod'
import { AuthError, ForbiddenError } from '@/lib/auth'
import { AutomationIdParamSchema } from './schemas'

export const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
} as const

export class AutomationError extends Error {
  readonly codigo: string
  readonly status: number
  readonly detalhes?: Record<string, unknown>

  constructor(
    codigo: string,
    status: number,
    mensagem: string,
    detalhes?: Record<string, unknown>,
  ) {
    super(mensagem)
    this.name = 'AutomationError'
    this.codigo = codigo
    this.status = status
    this.detalhes = detalhes
  }
}

export function jsonNoStore<T>(body: T, status = 200): NextResponse<T> {
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS })
}

export function isNextRedirectError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'digest' in error &&
    typeof (error as { digest?: unknown }).digest === 'string' &&
    (error as { digest: string }).digest.startsWith('NEXT_REDIRECT')
  )
}

export function parseAutomationIdParam(rawId: string): number {
  if (!/^\d+$/.test(rawId)) {
    throw new AutomationError('NAO_ENCONTRADA', 404, 'Automação não encontrada.')
  }
  const parsed = AutomationIdParamSchema.safeParse(rawId)
  if (!parsed.success) {
    throw new AutomationError('NAO_ENCONTRADA', 404, 'Automação não encontrada.')
  }
  return parsed.data
}

export async function readJson(request: Request): Promise<unknown>
export async function readJson<T>(request: Request, schema: z.ZodType<T>): Promise<T>
export async function readJson<T>(request: Request, schema?: z.ZodType<T>): Promise<T | unknown> {
  const contentType = request.headers.get('content-type') ?? ''
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/json') {
    throw new AutomationError('TIPO_CONTEUDO_INVALIDO', 415, 'Envie JSON.')
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    throw new AutomationError('JSON_INVALIDO', 400, 'Corpo JSON inválido.')
  }

  if (schema) {
    return schema.parse(body)
  }
  return body
}

export function automationErrorResponse(error: unknown, contextLabel = 'automacoes'): NextResponse {
  if (error instanceof AuthError || (error instanceof Error && error.name === 'AuthError')) {
    return jsonNoStore({ error: 'Não autenticado.' }, 401)
  }

  if (
    error instanceof ForbiddenError ||
    (error instanceof Error && error.name === 'ForbiddenError')
  ) {
    return jsonNoStore(
      { error: 'Apenas administradores da empresa configuram automações.' },
      403,
    )
  }

  if (error instanceof ZodError) {
    return jsonNoStore(
      { error: 'Dados inválidos.', campos: error.flatten().fieldErrors },
      400,
    )
  }

  if (error instanceof AutomationError) {
    return jsonNoStore(
      { error: error.message, codigo: error.codigo, ...(error.detalhes ?? {}) },
      error.status,
    )
  }

  if (isNextRedirectError(error)) {
    return jsonNoStore({ error: 'Não autenticado.' }, 401)
  }

  // Nunca logar a mensagem: o driver inclui a consulta e os parâmetros (nomes, textos, ids). Só tipo e código SQL.
  const sqlCode = (error as { code?: unknown; cause?: { code?: unknown } } | null)
  const code = typeof sqlCode?.cause?.code === 'string' ? sqlCode.cause.code : typeof sqlCode?.code === 'string' ? sqlCode.code : 'sem_codigo'
  console.error(contextLabel, error instanceof Error ? error.name : 'erro desconhecido', code)
  return jsonNoStore({ error: 'Não foi possível concluir. Tente de novo.' }, 500)
}
