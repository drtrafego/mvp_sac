import assert from 'node:assert/strict'
import { after, before, beforeEach, mock, test } from 'node:test'
import { eq } from 'drizzle-orm'
import { ensureLeadNotificationSchema } from '../src/lib/db/index'
import { companies, companyMembers, newLeadEmailLimits, recoveryLeads, settings } from '../src/lib/db/schema'
import type { SendEmailOptions } from '../src/lib/email/brevo'
import { createSacTestDatabase } from './sac-test-pglite'

let harness: Awaited<ReturnType<typeof createSacTestDatabase>>
let notifications: typeof import('../src/lib/notify-lead')
let sent: SendEmailOptions[]
let ownerLookups: string[]
let beforeSend: (() => Promise<void>) | undefined
const agencyEmail = 'agencia@exemplo.invalid'
const originalAgency = process.env.AGENCY_INTERNAL_EMAILS

before(async () => {
  process.env.AGENCY_INTERNAL_EMAILS = agencyEmail
  harness = await createSacTestDatabase([companies, companyMembers, settings, recoveryLeads, newLeadEmailLimits])
  mock.module('@/lib/db', { namedExports: { db: harness.db } })
  mock.module('@/stack', { namedExports: {
    stackServerApp: { getUser: async (id: string) => {
      ownerLookups.push(id)
      return { primaryEmail: 'proprietario@exemplo.invalid' }
    } },
  } })
  mock.module('@/lib/email/brevo', { namedExports: {
    sendBrevoEmail: async (email: SendEmailOptions) => {
      sent.push(email)
      await beforeSend?.()
      return { ok: true }
    },
  } })
  notifications = await import('../src/lib/notify-lead')
})

beforeEach(async () => {
  sent = []
  ownerLookups = []
  beforeSend = undefined
  await harness.pg.exec('TRUNCATE new_lead_email_limits, company_members, recovery_leads, settings, companies RESTART IDENTITY')
  await harness.db.insert(companies).values([
    { id: 1, name: 'Empresa <Alfa>', slug: 'alfa', stackAuthUserId: 'owner-1' },
    { id: 2, name: 'Empresa Beta', slug: 'beta' },
  ])
})

after(async () => {
  if (originalAgency === undefined) delete process.env.AGENCY_INTERNAL_EMAILS
  else process.env.AGENCY_INTERNAL_EMAILS = originalAgency
  await harness?.close()
})

async function makeLeads(companyId: number, count: number, fields: Partial<typeof recoveryLeads.$inferInsert> = {}) {
  const createdAt = fields.createdAt ?? new Date()
  const leads = await harness.db.insert(recoveryLeads).values(Array.from({ length: count }, (_, index) => ({
    companyId, eventType: 'form', name: `Lead ${index + 1}`, phone: `55119${createdAt.getTime()}${index}`,
    channel: 'whatsapp', ...fields, createdAt,
  }))).returning({ id: recoveryLeads.id })
  return leads.map(lead => ({ ...lead, createdAt }))
}

async function configure(companyId = 1, notificationEmail = 'avisos@exemplo.invalid') {
  await harness.db.insert(settings).values({ companyId, notificationEmail })
}

test('configuração explícita tem precedência e os endereços são enviados juntos', async () => {
  await configure(1, ' primeiro@exemplo.invalid, segundo@exemplo.invalid ')
  const [lead] = await makeLeads(1, 1)
  await notifications.notifyNewLead(1, lead)
  assert.deepEqual(sent.map(email => email.to), [[{ email: 'primeiro@exemplo.invalid' }, { email: 'segundo@exemplo.invalid' }]])
  assert.deepEqual(ownerLookups, [])
})

test('empresa com newLeadNotificationsDisabled não recebe aviso, mesmo com e-mail configurado (pedido do Gastão 28/12/2026: bot já atende, ex. AutonomIA)', async () => {
  await harness.db.insert(settings).values({ companyId: 1, notificationEmail: 'avisos@exemplo.invalid', newLeadNotificationsDisabled: true })
  const [lead] = await makeLeads(1, 1)
  await notifications.notifyNewLead(1, lead)
  assert.equal(sent.length, 0)
  assert.equal((await notifications.resolveNotifyTarget(1)), null)
})

test('prefere cliente e admin ativo; cai no proprietário interno quando só há agência', async () => {
  await harness.db.insert(companyMembers).values([
    { companyId: 1, email: agencyEmail, stackAuthUserId: 'owner-1', status: 'ativo', role: 'admin' },
    { companyId: 1, email: 'convite@exemplo.invalid', status: 'pending', role: 'admin' },
    { companyId: 1, email: 'cliente@exemplo.invalid', status: 'ativo', role: 'admin' },
    { companyId: 1, email: 'membro@exemplo.invalid', status: 'ativo', role: 'membro' },
    { companyId: 2, email: 'outra@exemplo.invalid', status: 'ativo', role: 'admin' },
  ])
  assert.deepEqual((await notifications.resolveNotifyTarget(1))?.to, [{ email: 'cliente@exemplo.invalid' }])
  await harness.db.delete(companyMembers).where(eq(companyMembers.companyId, 1))
  await harness.db.insert(companyMembers).values({ companyId: 1, email: agencyEmail, stackAuthUserId: 'owner-1', status: 'ativo' })
  assert.deepEqual((await notifications.resolveNotifyTarget(1))?.to, [{ email: agencyEmail }])
  assert.deepEqual(ownerLookups, [])
})

test('resolve o dono que só tem vínculo pelo ID e ignora empresa sem destinatário', async () => {
  const [lead] = await makeLeads(2, 1)
  await notifications.notifyNewLead(2, lead)
  assert.equal(sent.length, 0)
  assert.equal((await harness.db.select().from(recoveryLeads))[0].newLeadNotifiedAt, null)
  assert.deepEqual((await notifications.resolveNotifyTarget(1))?.to, [{ email: 'proprietario@exemplo.invalid' }])
  assert.deepEqual(ownerLookups, ['owner-1'])
})

test('um a cinco leads saem individualmente, seis geram um resumo; cada empresa recebe o seu lote', async () => {
  await configure(1)
  await configure(2, 'beta@exemplo.invalid')
  for (let count = 1; count <= 5; count++) {
    const round = new notifications.NewLeadNotificationRound()
    const leads = await makeLeads(1, count, { phone: `551198765432${count}` })
    for (const lead of leads) round.add(1, lead)
    const previous = sent.length
    await round.flush()
    assert.equal(sent.length - previous, count)
    assert.ok(sent.slice(previous).every(email => email.subject.startsWith('Novo lead: ')))
  }
  const round = new notifications.NewLeadNotificationRound()
  for (const lead of await makeLeads(1, 6, { name: 'Da Alfa', phone: '5511987654330' })) round.add(1, lead)
  const [betaLead] = await makeLeads(2, 1, { name: 'Da Beta', phone: '5511987654330' })
  round.add(2, betaLead)
  round.add(1, betaLead) // ID válido com empresa errada
  await round.flush()
  const alfa = sent.find(email => email.subject === '6 novos leads: Empresa <Alfa>')
  assert.equal(alfa?.companyId, 1)
  assert.deepEqual(alfa?.to, [{ email: 'avisos@exemplo.invalid' }])
  assert.doesNotMatch(alfa?.htmlContent ?? '', /Da Beta/)
  assert.deepEqual(sent.find(email => email.subject === 'Novo lead: Da Beta')?.to, [{ email: 'beta@exemplo.invalid' }])
  assert.equal(sent.length, 17)
})

test('aviso escapa dados e chaves de formulário, omite campos técnicos e usa só dígitos no link', async () => {
  await configure()
  const [lead] = await makeLeads(1, 1, {
    name: '<b>Nome & "Pessoa"</b>',
    email: '<img src=x>@exemplo.invalid',
    phone: '11 98765-4321" onclick="malicioso',
    trackingSource: 'meta_ads <a>',
    utmCampaign: '<img src=x>',
    utmTerm: '<script>x</script>',
    formData: { 'Qual_<svg>': '<iframe>resposta</iframe>', _tecnico: 'jamais aparece' },
  })
  await notifications.notifyNewLead(1, lead)
  const html = sent[0].htmlContent
  assert.match(html, /Empresa &lt;Alfa&gt;/)
  assert.match(html, /&lt;b&gt;Nome &amp; &quot;Pessoa&quot;&lt;\/b&gt;/)
  assert.match(html, /href="https:\/\/wa.me\/11987654321"/)
  assert.match(html, /Qual &lt;svg&gt;/)
  assert.match(html, /&lt;iframe&gt;resposta&lt;\/iframe&gt;/)
  assert.match(html, /Dica rápida: os primeiros minutos fazem diferença\./)
  assert.doesNotMatch(html, /<(b|img|a>|svg|iframe|script)\b| onclick="|jamais aparece/)
  await notifications.notifyNewLeadsDigest(1, await makeLeads(1, 1, { name: '<img x>', utmCampaign: '<script>' }))
  assert.match(sent[1].htmlContent, /&lt;img x&gt;.*\n.*\n.*&lt;script&gt;/)
  assert.doesNotMatch(sent[1].htmlContent, /<(img|script)\b/)
})

test('descarta lead com mais de 24h e marca antes de enviar, inclusive sob concorrência e reexecução', async () => {
  await configure()
  const [old] = await makeLeads(1, 1, { createdAt: new Date(Date.now() - 24 * 60 * 60 * 1000 - 60_000) })
  const [fresh] = await makeLeads(1, 1, { phone: '5511997773210' })
  let markedBeforeSend = false
  beforeSend = async () => {
    const [entry] = await harness.db.select({ marked: recoveryLeads.newLeadNotifiedAt }).from(recoveryLeads)
      .where(eq(recoveryLeads.id, fresh.id))
    markedBeforeSend = Boolean(entry.marked)
  }
  await Promise.all([notifications.notifyNewLead(1, old), notifications.notifyNewLead(1, fresh), notifications.notifyNewLead(1, fresh)])
  await notifications.notifyNewLead(1, fresh)
  assert.equal(sent.length, 1)
  assert.equal(markedBeforeSend, true)
  const marked = await harness.db.select().from(recoveryLeads).orderBy(recoveryLeads.id)
  assert.equal(marked[0].newLeadNotifiedAt, null)
  assert.ok(marked[1].newLeadNotifiedAt)
})

test('reserva o saldo concorrente, manda um resumo quando faltam vagas e aplica a janela móvel de 1h', async () => {
  await configure()
  await configure(2, 'beta@exemplo.invalid')
  await harness.pg.exec(`INSERT INTO new_lead_email_limits VALUES
    (1, array_fill(now() - interval '59 minutes', ARRAY[19]) || ARRAY[now() - interval '61 minutes'])`)
  const alfa = new notifications.NewLeadNotificationRound()
  for (const lead of await makeLeads(1, 3, { phone: '5511997773200' })) alfa.add(1, lead)
  const [excedente] = await makeLeads(1, 1, { phone: '5511997773211' })
  const [beta] = await makeLeads(2, 1)
  await Promise.all([alfa.flush(), notifications.notifyNewLead(2, beta)])
  assert.equal(sent.filter(email => email.companyId === 1).length, 1)
  assert.match(sent.find(email => email.companyId === 1)?.subject ?? '', /^3 novos leads:/)
  assert.equal(sent.filter(email => email.companyId === 2).length, 1)
  await Promise.all([notifications.notifyNewLead(1, excedente), notifications.notifyNewLead(1, excedente)])
  assert.equal(sent.length, 2)
  await harness.pg.exec(`UPDATE new_lead_email_limits SET reservations = ARRAY[now() - interval '61 minutes'] WHERE company_id = 1`)
  const [later] = await makeLeads(1, 1, { phone: '5511997773212' })
  await notifications.notifyNewLead(1, later)
  assert.equal(sent.length, 3)
})

test('DDL do boot é reaplicável e preserva dados legados', async () => {
  await configure()
  const [lead] = await makeLeads(1, 1)
  await harness.pg.exec(`
    ALTER TABLE settings DROP COLUMN notification_email;
    ALTER TABLE settings DROP COLUMN new_lead_notifications_disabled;
    ALTER TABLE recovery_leads DROP COLUMN new_lead_notified_at;
    DROP TABLE new_lead_email_limits;
  `)
  const client = (strings: TemplateStringsArray) => harness.pg.exec(strings[0])
  await ensureLeadNotificationSchema(client)
  await harness.db.update(settings).set({ notificationEmail: 'teste@exemplo.invalid', newLeadNotificationsDisabled: true }).where(eq(settings.companyId, 1))
  await ensureLeadNotificationSchema(client)
  const [storedLead] = await harness.db.select().from(recoveryLeads).where(eq(recoveryLeads.id, lead.id))
  const [storedSettings] = await harness.db.select().from(settings).where(eq(settings.companyId, 1))
  assert.equal(storedLead.name, 'Lead 1')
  assert.equal(storedLead.newLeadNotifiedAt, null)
  assert.equal(storedSettings.notificationEmail, 'teste@exemplo.invalid')
  assert.equal(storedSettings.newLeadNotificationsDisabled, true)
  assert.deepEqual(await harness.db.select().from(newLeadEmailLimits), [])
})
