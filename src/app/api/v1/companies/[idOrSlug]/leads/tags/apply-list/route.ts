export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/lib/db'
import { leadTags, recoveryLeads, sacAuditEvents } from '@/lib/db/schema'
import { authenticateAgentRequest } from '@/lib/agent-auth'
import { MAX_TAG_LENGTH, normalizeTag } from '@/lib/lead-tags'
import { isOptOutTag } from '@/lib/opt-out-tag'
import { getAutomationPhoneVariants } from '@/lib/automations/policy'
import { normalizeImportedPhone } from '@/lib/import-phone'
import { createImportedLead } from '@/lib/lead-import-create'

type Params = { params: Promise<{ idOrSlug: string }> }

const MAX_LIST_ITEMS = 5000
const QUERY_CHUNK_SIZE = 500
const SIMPLE_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

const ApplyTagListSchema = z.object({
  tag: z
    .string()
    .trim()
    .min(1, 'Informe uma tag válida.')
    .max(MAX_TAG_LENGTH, `A tag deve ter no máximo ${MAX_TAG_LENGTH} caracteres.`)
    .transform(normalizeTag),
  phones: z.array(z.string()).optional(),
  emails: z.array(z.string()).optional(),
  createMissing: z.boolean().optional().default(false),
  source: z.string().trim().min(1).max(120).optional(),
  dryRun: z.boolean().optional().default(true),
}).superRefine((data, ctx) => {
  if (!data.tag) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['tag'], message: 'Informe uma tag válida.' })
  }
  const total = (data.phones?.length ?? 0) + (data.emails?.length ?? 0)
  if (total < 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['phones'],
      message: 'Informe ao menos um telefone em phones ou um e-mail em emails.',
    })
  }
  if (total > MAX_LIST_ITEMS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['phones'],
      message: `O limite é de ${MAX_LIST_ITEMS} itens somados entre phones e emails.`,
    })
  }
})

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

/**
 * Reaproveita `getAutomationPhoneVariants` (baseada em `phoneLookupVariants`,
 * usada no webhook do WhatsApp) e inclui a forma sem o prefixo 55 quando a
 * variante brasileira tem 12 ou 13 dígitos, garantindo casamento com e sem 55
 * e com e sem o nono dígito nas duas direções.
 */
function buildPhoneMatchVariants(raw: string): string[] {
  const base = getAutomationPhoneVariants(raw)
  const all = new Set<string>(base)
  for (const form of base) {
    if (form.startsWith('55') && (form.length === 12 || form.length === 13)) {
      all.add(form.slice(2))
    }
  }
  return [...all]
}

function parseListPhone(raw: string): { canonical: string; variants: string[]; raw: string } | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const digits = trimmed.replace(/\D/g, '')
  if (digits.length < 8 || digits.length > 15) return null

  const imported = normalizeImportedPhone(trimmed)
  const canonical = imported.ok
    ? imported.phone
    : (() => {
        const withPlus = normalizeImportedPhone(`+${digits}`)
        return withPlus.ok ? withPlus.phone : digits
      })()

  const variants = Array.from(new Set([
    ...buildPhoneMatchVariants(trimmed),
    ...buildPhoneMatchVariants(canonical),
  ]))
  if (variants.length === 0) return null
  return { canonical, variants, raw: trimmed }
}

function parseListEmail(raw: string): { normalized: string; raw: string } | null {
  const trimmed = raw.trim()
  const normalized = trimmed.toLowerCase()
  if (!normalized || normalized.length > 254 || !SIMPLE_EMAIL_REGEX.test(normalized)) return null
  return { normalized, raw: trimmed }
}

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { idOrSlug } = await params
  const { error, context } = await authenticateAgentRequest(req, idOrSlug)
  if (error || !context) return error!

  const rawBody: unknown = await req.json().catch(() => null)
  const parsed = ApplyTagListSchema.safeParse(rawBody)
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]
    return NextResponse.json(
      { error: firstIssue?.message || 'Payload inválido.', issues: parsed.error.issues },
      { status: 400 },
    )
  }

  const { tag, phones = [], emails = [], createMissing, dryRun } = parsed.data
  if (isOptOutTag(normalizeTag(tag))) {
    return NextResponse.json(
      {
        error:
          'Este endpoint não realiza opt-out. A tag informada é reservada para opt-out e exige o fluxo real de opt-out (que atualiza o consentimento e pausa o bot).',
      },
      { status: 400 },
    )
  }
  const source = parsed.data.source ?? `lista:${tag}`
  const createdBy = `lista:${context.agentId}`
  const companyId = context.company.id

  const recebidos = phones.length + emails.length
  let invalidos = 0
  let duplicados = 0

  const seenPhones = new Set<string>()
  const uniquePhones: Array<{ canonical: string; variants: string[]; raw: string }> = []
  for (const item of phones) {
    const entry = parseListPhone(item)
    if (!entry) {
      invalidos++
      continue
    }
    if (seenPhones.has(entry.canonical)) {
      duplicados++
      continue
    }
    seenPhones.add(entry.canonical)
    uniquePhones.push(entry)
  }

  const seenEmails = new Set<string>()
  const uniqueEmails: Array<{ normalized: string; raw: string }> = []
  for (const item of emails) {
    const entry = parseListEmail(item)
    if (!entry) {
      invalidos++
      continue
    }
    if (seenEmails.has(entry.normalized)) {
      duplicados++
      continue
    }
    seenEmails.add(entry.normalized)
    uniqueEmails.push(entry)
  }

  // 1. Busca em lote os leads existentes na empresa por telefone (com todas as formas)
  const leadsByPhoneDigits = new Map<string, Set<number>>()
  const allPhoneVariants = Array.from(new Set(uniquePhones.flatMap(entry => entry.variants)))
  for (const chunk of chunkArray(allPhoneVariants, QUERY_CHUNK_SIZE)) {
    const phoneFormsSql = sql.join(chunk.map(form => sql`${form}`), sql`, `)
    const rows = await db
      .select({ id: recoveryLeads.id, phone: recoveryLeads.phone })
      .from(recoveryLeads)
      .where(and(
        eq(recoveryLeads.companyId, companyId),
        sql`regexp_replace(${recoveryLeads.phone}, '[^0-9]', '', 'g') IN (${phoneFormsSql})`,
      ))
    for (const row of rows) {
      const digits = row.phone.replace(/\D/g, '')
      if (!digits) continue
      const set = leadsByPhoneDigits.get(digits) ?? new Set<number>()
      set.add(row.id)
      leadsByPhoneDigits.set(digits, set)
    }
  }

  // 2. Busca em lote os leads existentes na empresa por e-mail em minúsculo
  const leadsByEmail = new Map<string, Set<number>>()
  const allEmailValues = uniqueEmails.map(entry => entry.normalized)
  for (const chunk of chunkArray(allEmailValues, QUERY_CHUNK_SIZE)) {
    const emailsSql = sql.join(chunk.map(value => sql`${value}`), sql`, `)
    const emailPhonesSql = sql.join(chunk.map(value => sql`${`email:${value}`}`), sql`, `)
    const rows = await db
      .select({ id: recoveryLeads.id, email: recoveryLeads.email, phone: recoveryLeads.phone })
      .from(recoveryLeads)
      .where(and(
        eq(recoveryLeads.companyId, companyId),
        or(
          sql`lower(${recoveryLeads.email}) IN (${emailsSql})`,
          sql`lower(${recoveryLeads.phone}) IN (${emailPhonesSql})`,
        ),
      ))
    for (const row of rows) {
      const emailKey = row.email?.trim().toLowerCase()
      if (emailKey) {
        const set = leadsByEmail.get(emailKey) ?? new Set<number>()
        set.add(row.id)
        leadsByEmail.set(emailKey, set)
      }
      if (row.phone.toLowerCase().startsWith('email:')) {
        const phoneEmailKey = row.phone.slice('email:'.length).trim().toLowerCase()
        if (phoneEmailKey) {
          const set = leadsByEmail.get(phoneEmailKey) ?? new Set<number>()
          set.add(row.id)
          leadsByEmail.set(phoneEmailKey, set)
        }
      }
    }
  }

  // 3. Classifica itens encontrados vs faltantes
  let encontrados = 0
  const matchedLeadIds = new Set<number>()
  const missingPhones: Array<{ canonical: string; raw: string }> = []
  const missingEmails: Array<{ normalized: string; raw: string }> = []

  for (const entry of uniquePhones) {
    const ids = new Set<number>()
    for (const form of entry.variants) {
      const found = leadsByPhoneDigits.get(form)
      if (found) {
        for (const id of found) ids.add(id)
      }
    }
    if (ids.size > 0) {
      encontrados++
      for (const id of ids) matchedLeadIds.add(id)
    } else {
      missingPhones.push({ canonical: entry.canonical, raw: entry.raw })
    }
  }

  for (const entry of uniqueEmails) {
    const found = leadsByEmail.get(entry.normalized)
    if (found && found.size > 0) {
      encontrados++
      for (const id of found) matchedLeadIds.add(id)
    } else {
      missingEmails.push(entry)
    }
  }

  let tagsNovas = 0
  let tagsJaExistentes = 0
  let leadsCriados = 0
  let semLead = 0
  const semLeadLista: string[] = []

  const foundIdsList = [...matchedLeadIds]

  if (dryRun) {
    // dryRun=true: NUNCA escreve nada no banco; apenas calcula o que seria aplicado.
    const existingTagLeadIds = new Set<number>()
    for (const chunk of chunkArray(foundIdsList, QUERY_CHUNK_SIZE)) {
      const existingRows = await db
        .select({ leadId: leadTags.leadId })
        .from(leadTags)
        .where(and(
          inArray(leadTags.leadId, chunk),
          eq(leadTags.tag, tag),
          isNull(leadTags.scopeChannel),
        ))
      for (const row of existingRows) existingTagLeadIds.add(row.leadId)
    }

    for (const id of foundIdsList) {
      if (existingTagLeadIds.has(id)) tagsJaExistentes++
      else tagsNovas++
    }

    const totalMissing = missingPhones.length + missingEmails.length
    if (createMissing) {
      leadsCriados = totalMissing
      tagsNovas += totalMissing
    } else {
      semLead = totalMissing
    }
  } else {
    // Aplica tag nos leads encontrados (idempotente via ON CONFLICT DO NOTHING).
    for (const chunk of chunkArray(foundIdsList, QUERY_CHUNK_SIZE)) {
      const insertedRows = await db
        .insert(leadTags)
        .values(chunk.map(leadId => ({
          leadId,
          tag,
          scopeChannel: null,
          createdBy,
        })))
        .onConflictDoNothing()
        .returning({ leadId: leadTags.leadId })
      tagsNovas += insertedRows.length
      tagsJaExistentes += chunk.length - insertedRows.length
    }

    if (createMissing) {
      for (const item of missingPhones) {
        const created = await createImportedLead({
          companyId,
          phone: item.canonical,
          channel: 'whatsapp',
          platform: 'import_planilha',
          eventType: 'atendimento',
          trackingSource: source,
          status: 'pending',
        })
        leadsCriados++
        const insertedRows = await db
          .insert(leadTags)
          .values({ leadId: created.id, tag, scopeChannel: null, createdBy })
          .onConflictDoNothing()
          .returning({ leadId: leadTags.leadId })
        if (insertedRows.length > 0) tagsNovas++
        else tagsJaExistentes++
      }

      for (const item of missingEmails) {
        const created = await createImportedLead({
          companyId,
          phone: `email:${item.normalized}`,
          email: item.normalized,
          channel: 'email',
          platform: 'import_planilha',
          eventType: 'atendimento',
          trackingSource: source,
          status: 'pending',
        })
        leadsCriados++
        const insertedRows = await db
          .insert(leadTags)
          .values({ leadId: created.id, tag, scopeChannel: null, createdBy })
          .onConflictDoNothing()
          .returning({ leadId: leadTags.leadId })
        if (insertedRows.length > 0) tagsNovas++
        else tagsJaExistentes++
      }
    } else {
      for (const item of missingPhones) {
        semLead++
        semLeadLista.push(item.raw)
      }
      for (const item of missingEmails) {
        semLead++
        semLeadLista.push(item.raw)
      }
    }

    // Auditoria sem PII: apenas contagens e metadados da operação.
    await db.insert(sacAuditEvents).values({
      companyId,
      leadId: null,
      type: 'lead_tags_list_applied',
      actorType: context.isAgentApiKey ? 'agent' : 'human',
      actorId: context.agentId,
      actorName: context.agentName,
      referenceType: 'tag_list',
      referenceId: tag,
      payload: {
        tag,
        source,
        createMissing,
        counts: {
          recebidos,
          invalidos,
          duplicados,
          encontrados,
          tagsNovas,
          tagsJaExistentes,
          leadsCriados,
          semLead,
        },
      },
    })
  }

  const counts = {
    recebidos,
    invalidos,
    duplicados,
    encontrados,
    tagsNovas,
    tagsJaExistentes,
    leadsCriados,
    semLead,
  }

  return NextResponse.json({
    ok: true,
    dryRun,
    tag,
    source,
    createMissing,
    company: { id: context.company.id, slug: context.company.slug },
    counts,
    ...(dryRun ? {} : { semLeadLista }),
  })
}
