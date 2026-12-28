import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { companies, companyMembers, newLeadEmailLimits, recoveryLeads, settings } from '@/lib/db/schema'
import { sendBrevoEmail } from '@/lib/email/brevo'
import { parseNotificationEmail } from '@/lib/notification-email'
import { sacSqlRows } from '@/lib/sac-pending-rules'

const MAX_LEAD_AGE_MS = 24 * 60 * 60 * 1000
const MAX_INDIVIDUAL = 5
const MAX_PER_HOUR = 20
const DEFAULT_AGENCY_EMAILS = 'dr.trafego@gmail.com,amandafelixgolden@gmail.com,amandaferreirafelixsilva@gmail.com'

type NotifyTarget = { to: { email: string }[]; companyName: string }

function validAddress(email: string | null | undefined): string | null {
  try {
    return email && !email.includes(',') ? parseNotificationEmail(email) ?? null : null
  } catch {
    return null
  }
}

export async function resolveNotifyTarget(companyId: number, dbClient = db): Promise<NotifyTarget | null> {
  try {
    const [company] = await dbClient.select({
      name: companies.name,
      ownerId: companies.stackAuthUserId,
      configured: settings.notificationEmail,
      disabled: settings.newLeadNotificationsDisabled,
    }).from(companies)
      .leftJoin(settings, and(eq(settings.companyId, companies.id), eq(settings.companyId, companyId)))
      .where(eq(companies.id, companyId))
    if (!company) return null
    // Pedido do Gastão (28/12/2026): empresa com bot respondendo sozinho não
    // precisa do aviso de "novo lead" (ex.: AutonomIA/Nina).
    if (company.disabled) return null

    const configured = parseNotificationEmail(company.configured)
    if (configured) {
      const unique = new Map(configured.split(', ').map(email => [email.toLowerCase(), { email }]))
      return { to: [...unique.values()], companyName: company.name }
    }

    const members = await dbClient.select({
      email: companyMembers.email, role: companyMembers.role, status: companyMembers.status,
      userId: companyMembers.stackAuthUserId,
    }).from(companyMembers)
      .where(and(eq(companyMembers.companyId, companyId), inArray(companyMembers.status, ['ativo', 'pending'])))
      .orderBy(companyMembers.id)

    const internal = new Set((process.env.AGENCY_INTERNAL_EMAILS ?? DEFAULT_AGENCY_EMAILS)
      .split(',').map(email => email.trim().toLowerCase()).filter(Boolean))
    const candidates = members.flatMap(member => {
      const email = validAddress(member.email)
      if (!email) return []
      const owner = company.ownerId !== null && member.userId === company.ownerId
      return [{ email, rank: owner ? 0 : member.role === 'admin' ? 1 : 2, pending: member.status === 'pending' }]
    })

    // O SAC guarda o ID do proprietário em companies. O e-mail pode existir só no Stack.
    if (company.ownerId && !candidates.some(candidate => candidate.rank === 0)) {
      try {
        const { stackServerApp } = await import('@/stack')
        const owner = await stackServerApp?.getUser(company.ownerId)
        const email = validAddress(owner?.primaryEmail)
        if (email) candidates.push({ email, rank: 0, pending: false })
      } catch {
        console.warn('[notify-lead] Falha ao consultar proprietário', { companyId })
      }
    }

    candidates.sort((a, b) => Number(internal.has(a.email.toLowerCase())) - Number(internal.has(b.email.toLowerCase()))
      || a.rank - b.rank || Number(a.pending) - Number(b.pending))
    const recipient = candidates[0]
    return recipient ? { to: [{ email: recipient.email }], companyName: company.name } : null
  } catch {
    console.warn('[notify-lead] Falha ao resolver destinatário', { companyId })
    return null
  }
}

type ClaimedLead = {
  id: number
  name: string | null
  email: string | null
  phone: string
  channel: string | null
  source: string | null
  campaign: string | null
  term: string | null
  formData: Record<string, unknown> | null
  digest: boolean
}

async function claimNotifications(dbClient: typeof db, companyId: number, ids: number[], forceDigest: boolean) {
  const lock = sql`SELECT pg_advisory_xact_lock(${companyId}::integer, hashtext('sac_new_lead_email_hourly'))`
  // O lock e a reserva são comandos distintos na mesma transação READ COMMITTED.
  // A reserva lê o saldo após a transação anterior liberar o lock.
  const claim = sql`
    WITH budget AS (
      SELECT statement_timestamp() AS reserved_at, ARRAY(
        SELECT reserved_at FROM ${newLeadEmailLimits}, unnest(reservations) AS previous(reserved_at)
        WHERE company_id = ${companyId} AND reserved_at > statement_timestamp() - interval '1 hour'
      ) AS recent
    ),
    claimed AS (
      UPDATE ${recoveryLeads}
      SET new_lead_notified_at = budget.reserved_at AT TIME ZONE 'UTC'
      FROM budget
      WHERE ${recoveryLeads.companyId} = ${companyId}
        AND ${inArray(recoveryLeads.id, ids)}
        AND ${recoveryLeads.newLeadNotifiedAt} IS NULL
        AND cardinality(budget.recent) < ${MAX_PER_HOUR}
      RETURNING id, name, email, phone, channel, tracking_source AS source,
        utm_campaign AS campaign, utm_term AS term, form_data AS "formData"
    ),
    delivery AS (
      SELECT count(*)::integer AS total,
        ${forceDigest}::boolean OR count(*) > ${MAX_INDIVIDUAL}
          OR count(*) > ${MAX_PER_HOUR} - cardinality(budget.recent) AS digest
      FROM claimed CROSS JOIN budget
      GROUP BY budget.recent
    ),
    reserved AS (
      INSERT INTO ${newLeadEmailLimits} (company_id, reservations)
      SELECT ${companyId}, budget.recent || array_fill(budget.reserved_at, ARRAY[
        CASE WHEN delivery.digest THEN 1 ELSE delivery.total END
      ])
      FROM budget CROSS JOIN delivery
      ON CONFLICT (company_id) DO UPDATE SET reservations = excluded.reservations
      RETURNING company_id
    )
    SELECT claimed.*, delivery.digest FROM claimed CROSS JOIN delivery CROSS JOIN reserved ORDER BY claimed.id
  `
  if (typeof dbClient.batch === 'function') {
    const [, result] = await dbClient.batch([dbClient.execute(lock), dbClient.execute<ClaimedLead>(claim)])
    return sacSqlRows(result) as ClaimedLead[]
  }
  return dbClient.transaction(async tx => {
    await tx.execute(lock)
    return sacSqlRows(await tx.execute<ClaimedLead>(claim)) as ClaimedLead[]
  })
}

const QUICK_TIP_HTML = `<div style="background:#f0f7ff;border-left:4px solid #0066cc;padding:12px 14px;margin:12px 0;border-radius:4px;font-size:14px;color:#444;line-height:1.5;">
          Dica rápida: os primeiros minutos fazem diferença. Segundo o estudo de Lead Response Management, responder um lead em até 5 minutos chega a 21 vezes mais chance de qualificá-lo do que após 30 minutos. Se puder, fale com ele em seguida.
        </div>`
const CELL = 'padding:10px;border-bottom:1px solid #ddd;'
const TABLE = 'width:100%;border-collapse:collapse;margin-top:20px;'

function escapeHtml(value: string) {
  const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
  return value.replace(/[&<>"']/g, char => entities[char])
}

function prettify(value: string) {
  const text = value.replace(/_/g, ' ').replace(/\s+/g, ' ').trim()
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function whatsappCell(lead: ClaimedLead) {
  if (lead.channel === 'email' || lead.phone.startsWith('email:')) return '-'
  const digits = lead.phone.replace(/\D/g, '')
  return digits ? `<a href="https://wa.me/${digits}">${escapeHtml(lead.phone)}</a>` : escapeHtml(lead.phone || '-')
}

function leadRow(label: string, valueHtml: string, style = CELL) {
  return `<tr><td style="${style}"><strong>${escapeHtml(label)}:</strong></td><td style="${style}">${valueHtml}</td></tr>`
}

function answerRows(lead: ClaimedLead) {
  return Object.entries(lead.formData ?? {}).flatMap(([key, value]) => {
    if (key.startsWith('_') || value == null) return []
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return leadRow(prettify(key), escapeHtml(prettify(text)), CELL + 'background:#f9f9f9;')
  }).join('')
}

function leadTable(lead: ClaimedLead) {
  return `<table style="${TABLE}">
    ${leadRow('Nome', escapeHtml(lead.name || '-'))}
    ${leadRow('Email', escapeHtml(lead.email || '-'))}
    ${leadRow('WhatsApp', whatsappCell(lead))}
    ${answerRows(lead)}
    ${leadRow('Data', new Date().toLocaleString('pt-BR'))}
  </table>`
}

function digestTable(leads: ClaimedLead[]) {
  const headings = ['Nome', 'WhatsApp', 'Campanha'].map(label =>
    `<th style="padding:10px;border-bottom:2px solid #0066cc;text-align:left;">${label}</th>`).join('')
  const rows = leads.map(lead => `<tr>
    <td style="${CELL}">${escapeHtml(lead.name || '-')}</td>
    <td style="${CELL}">${whatsappCell(lead)}</td>
    <td style="${CELL}">${escapeHtml(prettify(lead.campaign || '-'))}</td>
  </tr>`).join('')
  return `<table style="${TABLE}"><tr>${headings}</tr>${rows}</table>`
}

async function deliver(companyId: number, target: NotifyTarget, leads: ClaimedLead[], digest: boolean) {
  const suffix = target.companyName ? `: ${target.companyName}` : ''
  const countLabel = leads.length === 1 ? '1 novo lead' : `${leads.length} novos leads`
  const subject = (digest ? countLabel + suffix : `Novo lead: ${leads[0].name || 'Sem nome'}`).replace(/[\r\n]/g, ' ')
  const heading = (digest ? (leads.length === 1 ? '1 novo lead capturado' : `${countLabel} capturados`) : 'Novo lead capturado') + suffix
  const htmlContent = `<div style="font-family: Arial, sans-serif; color: #333;">
    <h2 style="color: #0066cc;">${escapeHtml(heading)}!</h2>
    ${QUICK_TIP_HTML}
    ${digest ? digestTable(leads) : leadTable(leads[0])}
  </div>`

  try {
    const result = await sendBrevoEmail({
      companyId, to: target.to, subject, htmlContent, suppressErrorDetails: true, timeoutMs: 8_000,
    })
    if (!result.ok) console.warn('[notify-lead] Brevo não confirmou o aviso', { companyId })
  } catch {
    console.warn('[notify-lead] Falha ao enviar aviso', { companyId })
  }
}

type Candidate = { id: number; createdAt: Date; insertedAt?: Date }

function isRecent(lead: Candidate) {
  return lead.createdAt.getTime() >= (lead.insertedAt?.getTime() ?? Date.now()) - MAX_LEAD_AGE_MS
}

async function notify(companyId: number, ids: number[], dbClient: typeof db, forceDigest = false) {
  if (ids.length === 0) return
  try {
    const target = await resolveNotifyTarget(companyId, dbClient)
    if (!target) return

    const leads = await claimNotifications(dbClient, companyId, ids, forceDigest)
    if (leads.length === 0) return
    if (leads[0].digest) await deliver(companyId, target, leads, true)
    else await Promise.all(leads.map(lead => deliver(companyId, target, [lead], false)))
  } catch {
    console.warn('[notify-lead] Falha ao preparar avisos', { companyId })
  }
}

export async function notifyNewLead(companyId: number, lead: Candidate, dbClient = db): Promise<void> {
  if (isRecent(lead)) await notify(companyId, [lead.id], dbClient)
}

export async function notifyNewLeadsDigest(companyId: number, leads: Candidate[], dbClient = db): Promise<void> {
  await notify(companyId, leads.filter(isRecent).map(lead => lead.id), dbClient, true)
}

export class NewLeadNotificationRound {
  private readonly idsByCompany = new Map<number, Set<number>>()

  get hasLeads() {
    return this.idsByCompany.size > 0
  }

  add(companyId: number, lead: Candidate) {
    if (!isRecent(lead)) return
    let ids = this.idsByCompany.get(companyId)
    if (!ids) this.idsByCompany.set(companyId, ids = new Set())
    ids.add(lead.id)
  }

  async flush(dbClient = db) {
    const batches = [...this.idsByCompany]
    this.idsByCompany.clear()
    await Promise.all(batches.map(([companyId, ids]) => notify(companyId, [...ids], dbClient)))
  }
}
