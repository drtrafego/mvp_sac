import { NextRequest, NextResponse } from 'next/server'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '@/lib/db'
import { recoveryLeads, settings } from '@/lib/db/schema'
import { AuthError, ForbiddenError, forbiddenResponse, requireCompanyRole } from '@/lib/auth'
import { getUazApiConnectionStatus } from '@/lib/whatsapp/uazapi'
import {
  fetchUazApiAddressBook,
  maskPhoneForPreview,
  UazApiContactsError,
} from '@/lib/whatsapp/uazapi-contacts'
import { canonicalUazapiPhone, phoneLookupVariants } from '@/lib/whatsapp/uazapi-phone'

// Lê a agenda do WhatsApp conectado pela UazAPI da PRÓPRIA empresa e diz o que
// seria importado. Só leitura: não grava lead e não envia mensagem. A gravação
// continua sendo feita por /api/leads/import, com o mesmo dedupe de sempre.
export const maxDuration = 60

function isUnauthorizedError(error: unknown): boolean {
  return error instanceof AuthError || (
    typeof error === 'object' && error !== null && 'status' in error && error.status === 401
  )
}

function isForbiddenError(error: unknown): boolean {
  return error instanceof ForbiddenError || (
    typeof error === 'object' && error !== null && 'status' in error && error.status === 403
  )
}

const LOOKUP_CHUNK = 1000

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const body: unknown = await req.json().catch(() => null)
    const input = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {}
    const mode = input.mode
    const startOffset = typeof input.offset === 'number' && Number.isFinite(input.offset) && input.offset > 0
      ? Math.floor(input.offset)
      : 0
    if (mode !== 'preview' && mode !== 'items') {
      return NextResponse.json({ error: 'Modo inválido: use preview ou items.' }, { status: 400 })
    }

    const [config] = await db.select().from(settings).where(eq(settings.companyId, company.id)).limit(1)
    const baseUrl = config?.uazapiBaseUrl?.trim()
    const instanceToken = config?.uazapiInstanceToken?.trim()
    if (config?.whatsappProvider !== 'uazapi' || !baseUrl || !instanceToken) {
      return NextResponse.json(
        { error: 'Esta empresa não usa UazAPI no WhatsApp. Configure o provedor em Configurações.' },
        { status: 409 },
      )
    }

    const uazapi = { baseUrl, instanceToken }
    const connection = await getUazApiConnectionStatus(uazapi)
    if (connection.state !== 'connected') {
      return NextResponse.json(
        { error: 'O WhatsApp ainda não está conectado na UazAPI. Leia o QR Code e tente de novo.' },
        { status: 409 },
      )
    }

    const book = await fetchUazApiAddressBook(uazapi, { startOffset })

    // Mesmo padrão de telefone que a importação usa, para a prévia bater com o
    // que de fato seria gravado e para o dedupe comparar números iguais.
    const byPhone = new Map<string, { phone: string; name: string | null }>()
    let numeroInvalido = book.rejected.numeroInvalido
    let duplicados = book.duplicados
    for (const contact of book.contacts) {
      // Mesma forma de telefone do webhook de entrada: a prévia, a importação e
      // a conversa que chegar depois falam do mesmo lead. Fixo não tem WhatsApp.
      const phone = canonicalUazapiPhone(contact.phone)
      if (!phone) {
        numeroInvalido++
        continue
      }
      const existing = byPhone.get(phone)
      if (existing) {
        duplicados++
        if (!existing.name && contact.name) existing.name = contact.name
        continue
      }
      byPhone.set(phone, { phone, name: contact.name })
    }

    // Lead antigo pode estar gravado com ou sem o 9 do celular brasileiro: olha as duas formas.
    const variantToPhone = new Map<string, string>()
    for (const phone of byPhone.keys()) {
      for (const variant of phoneLookupVariants(phone)) variantToPhone.set(variant, phone)
    }
    const lookups = [...variantToPhone.keys()]
    const already = new Set<string>()
    for (let i = 0; i < lookups.length; i += LOOKUP_CHUNK) {
      const chunk = lookups.slice(i, i + LOOKUP_CHUNK)
      const rows = await db
        .select({ phone: recoveryLeads.phone })
        .from(recoveryLeads)
        .where(and(eq(recoveryLeads.companyId, company.id), inArray(recoveryLeads.phone, chunk)))
      for (const row of rows) {
        const canonical = variantToPhone.get(row.phone)
        if (canonical) already.add(canonical)
      }
    }

    const novos = [...byPhone.values()].filter(contact => !already.has(contact.phone))

    if (mode === 'items') {
      // Só os que ainda não existem no SAC: quem já é lead não tem nome nem
      // origem sobrescritos pela agenda.
      return NextResponse.json({
        items: novos.map(contact => ({ phone: `+${contact.phone}`, name: contact.name ?? undefined })),
        truncated: book.truncated,
        nextOffset: book.nextOffset,
      })
    }

    return NextResponse.json({
      recebidos: book.received,
      totalNoAparelho: book.totalDeviceContacts,
      validos: byPhone.size,
      jaNoSac: byPhone.size - novos.length,
      novos: novos.length,
      descartados: {
        semTelefone: book.rejected.semTelefone,
        naoPessoa: book.rejected.naoPessoa,
        numeroInvalido,
        duplicados,
      },
      truncated: book.truncated,
      nextOffset: book.nextOffset,
      amostra: novos.slice(0, 5).map(contact => ({
        nome: contact.name,
        telefone: maskPhoneForPreview(contact.phone),
      })),
    })
  } catch (err: unknown) {
    if (isUnauthorizedError(err)) return NextResponse.json({ error: 'Não autorizado' }, { status: 401 })
    if (isForbiddenError(err)) return forbiddenResponse()
    if (err instanceof UazApiContactsError) {
      return NextResponse.json({ error: err.message }, { status: 502 })
    }
    console.error('[UazAPI Contacts Error]:', err instanceof Error ? err.message : 'erro desconhecido')
    return NextResponse.json({ error: 'Erro interno do servidor' }, { status: 500 })
  }
}
