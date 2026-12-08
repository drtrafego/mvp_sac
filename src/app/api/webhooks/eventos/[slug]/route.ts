// Rota pública da API de eventos das Automações de venda (fatia 8).
// Autenticação por chave Bearer por empresa (hash + slug em instrução única).
// Nunca consulta companies antes de autenticar e devolve 401 idêntico em todos os casos de falha.
import type { NextRequest, NextResponse } from 'next/server'
import {
  API_EVENT_ALLOWED_LOG_HEADERS,
  API_EVENT_MAX_BODY_BYTES,
  API_EVENT_RATE_LIMIT_PER_MINUTE,
} from '@/lib/automations/api-events/constants'
import { parseApiEventBody } from '@/lib/automations/api-events/contract'
import { processApiEvent } from '@/lib/automations/api-events/process-event'
import { authenticateApiEventToken } from '@/lib/automations/api-events/repository'
import { hashApiEventToken, parseBearerToken } from '@/lib/automations/api-events/token'
import { getEngineStatusForCompany } from '@/lib/automations/engine-status'
import { jsonNoStore } from '@/lib/automations/http'

export const dynamic = 'force-dynamic'

function unauthorizedResponse(): NextResponse {
  return jsonNoStore({ error: 'Não autorizado.', codigo: 'NAO_AUTORIZADO' }, 401)
}

function extractSafeLogHeaders(headers: Headers): Record<string, string> {
  const safe: Record<string, string> = {}
  for (const name of API_EVENT_ALLOWED_LOG_HEADERS) {
    const value = headers.get(name)
    if (value) safe[name] = value
  }
  return safe
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
): Promise<NextResponse> {
  // 1. Cabeçalho Authorization: Bearer <chave>.
  const token = parseBearerToken(req.headers.get('authorization'))
  if (!token) {
    return unauthorizedResponse()
  }

  try {
    // 2. Autenticação atômica por hash + slug da URL e contagem na janela de limite.
    const { slug } = await params
    const tokenHash = hashApiEventToken(token)
    const auth = await authenticateApiEventToken(tokenHash, slug)
    if (!auth) {
      return unauthorizedResponse()
    }

    // 3. Limite de chamadas por minuto por chave.
    if (auth.rateCount > API_EVENT_RATE_LIMIT_PER_MINUTE) {
      const response = jsonNoStore(
        { error: 'Muitas chamadas. Tente de novo em instantes.', codigo: 'LIMITE_EXCEDIDO' },
        429,
      )
      response.headers.set('Retry-After', '60')
      return response
    }

    // 4. Empresa fora do motor por decisão fixa (AUTOMATION_EXCLUDED_COMPANY_SLUGS, hoje vazia).
    if (getEngineStatusForCompany(auth.companyId, auth.companySlug) === 'excluida') {
      return jsonNoStore(
        { error: 'Esta empresa não usa a API de eventos.', codigo: 'EMPRESA_FORA_DO_MOTOR' },
        403,
      )
    }

    // 5. content-type application/json (ignora charset).
    const contentType = req.headers.get('content-type') ?? ''
    const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase()
    if (mediaType !== 'application/json') {
      return jsonNoStore(
        {
          error: 'Envie o corpo em JSON (content-type application/json).',
          codigo: 'TIPO_CONTEUDO_INVALIDO',
        },
        415,
      )
    }

    // 6. Tamanho máximo de 64 KB (confere content-length antes de ler o corpo).
    const contentLengthHeader = req.headers.get('content-length')
    if (contentLengthHeader !== null) {
      const declaredLength = Number(contentLengthHeader)
      if (Number.isFinite(declaredLength) && declaredLength > API_EVENT_MAX_BODY_BYTES) {
        return jsonNoStore(
          { error: 'Corpo grande demais (máximo 64 KB).', codigo: 'CORPO_GRANDE' },
          413,
        )
      }
    }

    const rawText = await req.text()
    if (Buffer.byteLength(rawText, 'utf8') > API_EVENT_MAX_BODY_BYTES) {
      return jsonNoStore(
        { error: 'Corpo grande demais (máximo 64 KB).', codigo: 'CORPO_GRANDE' },
        413,
      )
    }

    // 7. Parse do JSON.
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(rawText)
    } catch {
      return jsonNoStore({ error: 'Corpo JSON inválido.', codigo: 'JSON_INVALIDO' }, 400)
    }

    // 8. Validação pelo contrato Zod estrito.
    const now = new Date()
    const validation = parseApiEventBody(parsedJson, now)
    if (!validation.ok) {
      return jsonNoStore(
        { error: 'Dados inválidos.', codigo: 'DADOS_INVALIDOS', campos: validation.campos },
        422,
      )
    }

    // 9. Orquestração de lead, catálogo, paradas e motor.
    const result = await processApiEvent({
      company: { id: auth.companyId, slug: auth.companySlug },
      input: validation.data,
      exigeConsentimento: auth.exigeConsentimento,
      safeHeaders: extractSafeLogHeaders(req.headers),
      now,
    })

    // 10. Resposta fechada 200 sem dados pessoais nem segredos.
    return jsonNoStore(result, 200)
  } catch (error) {
    // Loga somente nome do erro e código SQL: nunca mensagem do driver, params, chave ou PII.
    const errObj = error as { code?: unknown; cause?: { code?: unknown } } | null
    const code =
      typeof errObj?.cause?.code === 'string'
        ? errObj.cause.code
        : typeof errObj?.code === 'string'
          ? errObj.code
          : 'sem_codigo'
    const name = error instanceof Error ? error.name : 'erro_desconhecido'
    console.error('[api-eventos]', 'erro interno na rota publica', name, code)
    return jsonNoStore(
      { error: 'Não foi possível concluir. Tente de novo.', codigo: 'ERRO_INTERNO' },
      500,
    )
  }
}
