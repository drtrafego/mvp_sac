// node --experimental-test-module-mocks --import tsx --test scripts/sync-native-crm-followup.pglite.test.ts
import assert from 'node:assert/strict'
import { after, before, describe, mock, test } from 'node:test'
import { eq, sql } from 'drizzle-orm'
import { NextRequest } from 'next/server'
import { editLeadFormFromLead, executeEditLeadSave, type LeadForEdit } from '../src/components/leads/EditLeadModal'
import * as schema from '../src/lib/db/schema'
import { isFollowUpOverdue } from '../src/lib/sac-followup-date'
import { createSacTestDatabase } from './sac-test-pglite'

const crmDate = '2026-12-13T17:00:00.000Z'
const crmNote = 'Retorno no CRM'
const timedInput = '2026-12-13T16:30:00-03:00'
const timedDate = '2026-12-13T19:30:00.000Z'
const timedNote = 'Ligar às 16h30'
const phone = '5511999990001'
const fixturePayload = { fixture: { channel: 'whatsapp' } }
const providers = [
  { id: 1, name: 'Dr. Lucas', slug: 'drlucas', schemaName: 'drlucas', status: 'active' },
  { id: 2, name: 'Gramado', slug: 'gramado-plaza', schemaName: 'gramadoplazza', status: 'Novo Contato' },
]
const sacEdits = [
  { name: 'salvar com hora', input: timedInput, date: timedDate, hasTime: true, note: timedNote },
  { name: 'cancelar', input: null, date: null, hasTime: false, note: null },
  { name: 'salvar sem hora', input: '2026-12-14', date: '2026-12-14T15:00:00.000Z', hasTime: false, note: 'Ligar no dia 14' },
]

let harness: Awaited<ReturnType<typeof createSacTestDatabase>>
let syncAgentsAndCompanies: typeof import('../src/lib/sync-agents').syncAgentsAndCompanies
let patchLead: typeof import('../src/app/api/leads/[leadId]/route').PATCH
let getLead: typeof import('../src/app/api/leads/[leadId]/route').GET
let provider: (typeof providers)[number]
let source: { date: string | null; note: string | null; hasTime?: boolean }
let beforeCrmRead: (() => Promise<void>) | undefined
let importRows: Array<{ id: string; whatsapp: string; follow_up_date: string; follow_up_has_time?: boolean }> = []

before(async () => {
  harness = await createSacTestDatabase([
    schema.companies, schema.settings, schema.syncCursors, schema.recoveryLeads,
    schema.whatsappMessages, schema.appointmentMirror, schema.gramadoReservations, schema.companyPauseSwitches,
  ])
  await harness.pg.query('alter table recovery_leads alter column follow_up_has_time drop not null')
  mock.module('@/lib/db', { namedExports: { db: harness.db } })
  mock.module('@/lib/auth', {
    namedExports: { requireCompany: async () => ({ id: provider.id }) },
  })
  mock.module('@/lib/db/agents-db', {
    namedExports: {
      getAgentsDbUrl: async () => 'fixture',
      queryAgentsDb: async (query: string, params: unknown[] = []) => {
        if (query.includes('from public.agents')) {
          return [{
            id: `agent-${provider.id}`, organization_id: `org-${provider.id}`,
            org_slug: provider.slug, org_name: provider.name,
            slug: provider.schemaName, schema_name: provider.schemaName, name: provider.name,
          }]
        }
        if (query.includes('information_schema.tables')) return [{ exists: params[1] === 'crm_leads' }]
        if (query.includes('information_schema.columns') && params[1] === 'crm_leads') {
          const columns = importRows.length ? ['id', 'whatsapp', 'follow_up_date'] : []
          if (source.hasTime !== undefined || importRows.some(row => row.follow_up_has_time !== undefined)) {
            columns.push('follow_up_has_time')
          }
          return columns.filter(column => (params[2] as string[]).includes(column)).map(column_name => ({ column_name }))
        }
        if (query.includes(`from "${provider.schemaName}".crm_leads l`)) {
          const callback = beforeCrmRead
          beforeCrmRead = undefined
          await callback?.()
          return [{
            id: 'fixture-crm', column_id: 'fixture-column', column_title: 'Novo Contato',
            phone, status: provider.status, follow_up_date: source.date, follow_up_note: source.note,
            follow_up_has_time: query.includes('l.follow_up_has_time') ? source.hasTime : null,
          }]
        }
        if (query.includes(`from "${provider.schemaName}".crm_leads`)) {
          return importRows.map(row => ({
            ...row, __sync_sort_at: '2026-12-13T12:00:00Z', __sync_cursor_id: row.id,
          }))
        }
        return []
      },
    },
  })
  syncAgentsAndCompanies = (await import('../src/lib/sync-agents')).syncAgentsAndCompanies
  const leadRoute = await import('../src/app/api/leads/[leadId]/route')
  patchLead = leadRoute.PATCH
  getLead = leadRoute.GET

  await harness.db.insert(schema.companies).values([
    ...providers.map(({ id, name, slug }) => ({ id, name, slug })),
    { id: 3, name: 'AutonomIA', slug: 'autonomia' },
  ])
})

after(async () => { await harness?.close() })

async function seed(nextProvider: (typeof providers)[number], timed = false) {
  provider = nextProvider
  source = { date: crmDate, note: crmNote }
  beforeCrmRead = undefined
  await harness.db.delete(schema.recoveryLeads)
  const [lead] = await harness.db.insert(schema.recoveryLeads).values({
    companyId: provider.id, phone, name: 'Lead Teste', eventType: 'atendimento_ia', platform: 'sac',
    contextVersion: 1, pipelineStage: 'novo_contato',
    status: provider.slug === 'drlucas' ? 'active' : 'in_conversation',
    followUpDate: timed ? new Date(timedDate) : null,
    followUpHasTime: timed, followUpNote: timed ? timedNote : null,
    rawPayload: fixturePayload,
  }).returning()
  return lead.id
}

async function read(leadId: number) {
  const [lead] = await harness.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
  assert.ok(lead)
  return {
    date: lead.followUpDate?.toISOString() ?? null, hasTime: lead.followUpHasTime,
    note: lead.followUpNote, version: lead.contextVersion, payload: lead.rawPayload, formData: lead.formData,
  }
}

async function runSync() {
  const result = await syncAgentsAndCompanies()
  assert.equal(result.ok, true, result.details.join('\n'))
  assert.ok(!result.details.some(detail => detail.startsWith('Aviso ao sincronizar')), result.details.join('\n'))
  assert.equal(beforeCrmRead, undefined, 'O cron precisa consultar o CRM fictício')
}

async function patch(leadId: number, body: Record<string, unknown>) {
  const req = new NextRequest(`http://localhost/api/leads/${leadId}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const response = await patchLead(req, { params: Promise.resolve({ leadId: String(leadId) }) })
  assert.equal(response.status, 200, await response.text())
}

function mirrorSnapshot(date: string | null, note: string | null, override: boolean | null = null) {
  return { followUpDate: date, followUpNote: note, followUpHasTime: override }
}

function expectedStorage(date: string | null, note: string | null, override: boolean | null = null) {
  return { payload: fixturePayload, formData: { _nativeCrmMirror: mirrorSnapshot(date, note, override) } }
}

test('Editar Lead salva e reabre o retorno no horário de São Paulo', async () => {
  const id = await seed(providers[0])
  const path = `/api/leads/${id}`
  const url = `http://localhost${path}`
  const params = { params: Promise.resolve({ leadId: String(id) }) }
  const reopen = async () => {
    const response = await getLead(new NextRequest(url), params)
    assert.equal(response.status, 200)
    const lead = await response.json() as LeadForEdit
    return { lead, form: editLeadFormFromLead(lead) }
  }
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.equal(input, path)
    const { method, headers, body } = init ?? {}
    assert.equal(method, 'PATCH')
    return patchLead(new NextRequest(url, { method, headers, body }), params)
  }

  const edits = [
    { day: '2026-12-13', time: '16:30', iso: timedDate },
    { day: '2026-12-13', time: '23:45', iso: '2026-12-14T02:45:00.000Z' },
    { day: '2026-12-13', time: '', iso: '2026-12-13T15:00:00.000Z' },
    { day: '', time: '', iso: null },
  ]
  for (const { day, time, iso } of edits) {
    const { lead, form } = await reopen()
    const result = await executeEditLeadSave({
      lead, originalForm: form, currentForm: { ...form, followUpDate: day, followUpTime: time },
      committedVersion: lead.contextVersion!, committedTags: [], nextTags: [],
      trackingSourceTouched: false, fetchImpl,
    })
    assert.equal(result.ok, true, result.error)
    const reopened = await reopen()
    assert.equal(reopened.lead.followUpDate, iso)
    assert.equal(reopened.lead.followUpHasTime, Boolean(time))
    assert.equal(reopened.form.followUpDate, day)
    assert.equal(reopened.form.followUpTime, time)
    if (iso === timedDate) {
      assert.equal(isFollowUpOverdue(iso, reopened.lead.followUpHasTime, new Date('2026-12-13T17:00:00Z')), false)
      assert.equal(isFollowUpOverdue(iso, reopened.lead.followUpHasTime, new Date('2026-12-13T19:30:01Z')), true)
    }
  }
})

for (const crm of providers) {
  describe(crm.name, () => {
    test('formato do retorno × indicador anterior', async (t) => {
      const previousValues = [true, false, null] as const
      const noon = '2026-12-14T15:00:00.000Z'
      const later = '2026-12-14T19:30:43.271Z'
      const day = '2026-12-14'
      const rows = [
        { label: 'outro dia ao meio-dia', input: noon, date: noon, expected: [true, false, false], override: null },
        { label: 'outro dia com segundos', input: later, date: later, expected: [true, false, true], override: null },
        { label: 'data pura', input: day, date: noon, expected: [false, false, false], override: false },
        { label: 'data pura com true', input: day, flag: true, date: noon, expected: [true, true, true], override: true },
        { label: 'data pura com false', input: day, flag: false, date: noon, expected: [false, false, false], override: false },
        { label: 'meio-dia com true', input: noon, flag: true, date: noon, expected: [true, true, true], override: true },
        { label: 'instante com false', input: later, flag: false, date: later, expected: [false, false, false], override: false },
        { label: 'limpa o retorno', input: null, date: null, expected: [false, false, false], override: null },
        { label: 'limpa o retorno e grava true', input: null, flag: true, date: null, expected: [true, true, true], override: true },
      ]
      for (const { label, input, flag, date, expected, override } of rows) {
        for (const [index, previous] of previousValues.entries()) {
          await t.test(`${label} [anterior: ${previous}]`, async () => {
            const id = await seed(crm)
            await harness.db.update(schema.recoveryLeads).set({
              followUpDate: new Date(crmDate),
              followUpHasTime: previous ?? sql`null`,
              followUpNote: crmNote,
              formData: expectedStorage(crmDate, crmNote).formData,
            }).where(eq(schema.recoveryLeads.id, id))
            source = { date: input, note: crmNote, hasTime: flag }
            await runSync()
            const saved = await read(id)
            assert.deepEqual(saved, {
              date, hasTime: expected[index], note: crmNote, version: 2,
              ...expectedStorage(date, crmNote, override),
            })
            await runSync()
            assert.deepEqual(await read(id), saved)
          })
        }
      }
    })

    test('detecta mudança do indicador da fonte mesmo com o mesmo instante', async () => {
      const id = await seed(crm)
      const noon = '2026-12-14T15:00:00.000Z'
      source = { date: noon, note: crmNote, hasTime: true }
      await runSync()
      const saved = await read(id)
      assert.equal(saved.hasTime, true)
      source = { date: '2026-12-14', note: crmNote }
      await runSync()
      const dateOnly = await read(id)
      assert.deepEqual(dateOnly, {
        date: noon, hasTime: false, note: crmNote, version: saved.version! + 1,
        ...expectedStorage(noon, crmNote, false),
      })
      source = { ...source, hasTime: true }
      await runSync()
      assert.deepEqual(await read(id), {
        ...dateOnly, hasTime: true, version: dateOnly.version! + 1,
        ...expectedStorage(noon, crmNote, true),
      })
    })

    test('referência antiga de data pura repetida preserva edição no SAC', async () => {
      const id = await seed(crm, true)
      const noon = '2026-12-14T15:00:00.000Z'
      const initial = await read(id)
      await harness.db.update(schema.recoveryLeads).set({
        formData: { _nativeCrmMirror: { followUpDate: noon, followUpNote: crmNote } },
      }).where(eq(schema.recoveryLeads.id, id))
      source = { date: '2026-12-14', note: crmNote }
      await runSync()
      const saved = { ...initial, ...expectedStorage(noon, crmNote, false) }
      assert.deepEqual(await read(id), saved)
      await runSync()
      assert.deepEqual(await read(id), saved)
    })

    for (const [type, value] of [
      ['array', [{ origem: 'fixture' }, 'item']],
      ['string', 'fixture'],
      ['number', 0],
      ['boolean', false],
      ['null', null],
    ] as const) {
      test(`preserva o form_data ${type} e reconcilia o retorno do CRM`, async () => {
        const id = await seed(crm)
        await harness.db.update(schema.recoveryLeads).set({
          formData: sql`${JSON.stringify(value)}::jsonb`,
        }).where(eq(schema.recoveryLeads.id, id))

        async function assertStorage(date: string, note: string | null, override: boolean | null = null) {
          const saved = await read(id)
          assert.deepEqual(saved.payload, fixturePayload)
          assert.deepEqual(saved.formData, {
            _nativeCrmMirrorOriginalFormData: value,
            _nativeCrmMirror: mirrorSnapshot(date, note, override),
          })
        }

        await runSync()
        assert.equal((await read(id)).date, crmDate)
        await assertStorage(crmDate, crmNote)
        await patch(id, { followUpDate: null, followUpNote: null })
        const cancelled = await read(id)
        assert.equal(cancelled.date, null)
        await runSync()
        assert.deepEqual(await read(id), cancelled)

        source = { date: '2026-12-15', note: 'Novo retorno no CRM' }
        await runSync()
        const updated = await read(id)
        assert.equal(updated.date, '2026-12-15T15:00:00.000Z')
        assert.equal(updated.note, source.note)
        await assertStorage(updated.date, updated.note, false)
      })
    }

    for (const [type, payload] of [
      ['array', [{ origem: 'fixture' }, 'item']],
      ['string', 'fixture'],
      ['number', 0],
      ['boolean', false],
      ['null', null],
      [null, null],
    ] as const) {
      test(`preserva raw_payload ${type === null ? 'SQL NULL' : `JSONB ${type}`} e acompanha mudanças do CRM`, async () => {
        const id = await seed(crm)
        await harness.db.update(schema.recoveryLeads).set({
          rawPayload: type === null ? null : sql`${JSON.stringify(payload)}::jsonb`,
          formData: { resposta: 'fixture' },
        }).where(eq(schema.recoveryLeads.id, id))
        const assertStorage = async (date: string | null, note: string | null, override: boolean | null = null) => {
          const [saved] = await harness.db.select({
            payload: schema.recoveryLeads.rawPayload,
            type: sql<string | null>`jsonb_typeof(${schema.recoveryLeads.rawPayload})`,
            formData: schema.recoveryLeads.formData,
          }).from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, id))
          assert.deepEqual(saved, {
            payload, type, formData: { resposta: 'fixture', _nativeCrmMirror: mirrorSnapshot(date, note, override) },
          })
        }

        await runSync()
        await assertStorage(crmDate, crmNote)
        await patch(id, { followUpDate: null, followUpNote: null })
        const cancelled = await read(id)
        assert.equal(cancelled.date, null)
        assert.equal(cancelled.note, null)
        await runSync()
        assert.deepEqual(await read(id), cancelled)
        await assertStorage(crmDate, crmNote)

        source = { date: '2026-12-15', note: 'Novo retorno no CRM' }
        await runSync()
        const updated = await read(id)
        assert.equal(updated.date, '2026-12-15T15:00:00.000Z')
        assert.equal(updated.note, source.note)
        await assertStorage(updated.date, updated.note, false)
      })
    }

    test('lê a referência legada do raw_payload e dá prioridade à referência nova', async () => {
      const id = await seed(crm)
      const legacyPayload = {
        ...fixturePayload, _nativeCrmMirror: { followUpDate: crmDate, followUpNote: crmNote },
      }
      await harness.db.update(schema.recoveryLeads).set({ rawPayload: legacyPayload })
        .where(eq(schema.recoveryLeads.id, id))
      const before = await read(id)
      await runSync()
      assert.deepEqual(await read(id), before)

      source = { date: timedInput, note: timedNote }
      await runSync()
      assert.deepEqual(await read(id), {
        ...expectedStorage(timedDate, timedNote), payload: legacyPayload,
        date: timedDate, hasTime: false, note: timedNote, version: before.version! + 1,
      })
      await patch(id, { followUpDate: null, followUpNote: null })
      const cancelled = await read(id)
      await runSync()
      assert.deepEqual(await read(id), cancelled)
    })

    test('primeira leitura registra o CRM e preserva retorno com hora e nota do SAC', async () => {
      const id = await seed(crm, true)
      const initial = await read(id)
      await runSync()
      assert.deepEqual(await read(id), { ...initial, ...expectedStorage(crmDate, crmNote) })
    })

    test('cancelamento durante a primeira leitura sobrevive ao cron seguinte', async () => {
      const id = await seed(crm, true)
      beforeCrmRead = () => patch(id, { followUpDate: null, followUpNote: null })
      const expected = {
        date: null, hasTime: false, note: null, version: 2, ...expectedStorage(crmDate, crmNote),
      }
      await runSync()
      assert.deepEqual(await read(id), expected)
      await runSync()
      assert.deepEqual(await read(id), expected)
    })

    for (const edit of sacEdits) {
      test(`${edit.name} no SAC é preservado quando o CRM repete os valores`, async () => {
        const id = await seed(crm)
        await runSync()
        assert.equal((await read(id)).date, crmDate)
        await patch(id, { followUpDate: edit.input, followUpHasTime: edit.hasTime, followUpNote: edit.note })
        const saved = await read(id)
        assert.deepEqual(saved, {
          date: edit.date, hasTime: edit.hasTime, note: edit.note, version: saved.version,
          ...expectedStorage(crmDate, crmNote),
        })
        await runSync()
        assert.deepEqual(await read(id), saved)
      })

      test(`${edit.name} durante o cron é preservado quando a data do CRM repete a referência`, async () => {
        const id = await seed(crm)
        await runSync()
        const version = (await read(id)).version!
        source = { date: crmDate, note: 'Nota alterada no CRM' }
        beforeCrmRead = () => patch(id, {
          expectedContextVersion: version,
          followUpDate: edit.input, followUpHasTime: edit.hasTime, followUpNote: edit.note,
        })
        const expected = {
          date: edit.date, hasTime: edit.hasTime, note: edit.note, version: version + 1,
          ...expectedStorage(source.date, source.note),
        }
        await runSync()
        assert.deepEqual(await read(id), expected)
        await runSync()
        assert.deepEqual(await read(id), expected)
      })
    }

    test('mudança real do CRM aplica data legada, indicador e nota', async () => {
      const id = await seed(crm, true)
      await runSync()
      const version = (await read(id)).version!
      source = { date: '2026-12-15', note: 'Novo dia no CRM' }
      await runSync()
      assert.deepEqual(await read(id), {
        date: '2026-12-15T15:00:00.000Z', hasTime: false, note: source.note, version: version + 1,
        ...expectedStorage('2026-12-15T15:00:00.000Z', source.note, false),
      })
    })

    test('mudança do CRM para o mesmo instante do SAC preserva hora explícita', async () => {
      const id = await seed(crm, true)
      await runSync()
      const initial = await read(id)
      source = { ...source, date: timedDate }
      await runSync()
      assert.deepEqual(await read(id), { ...initial, ...expectedStorage(timedDate, crmNote) })
    })

    test('mudança de segundos no mesmo minuto grava o instante exato e preserva hora explícita', async () => {
      const id = await seed(crm, true)
      await runSync()
      const initial = await read(id)
      source = { ...source, date: '2026-12-13T19:30:11.000Z' }
      await runSync()
      assert.deepEqual(await read(id), {
        ...initial, date: source.date, version: initial.version! + 1, ...expectedStorage(source.date, crmNote),
      })
      source = { ...source, date: '2026-12-13T19:30:42.000Z' }
      await runSync()
      const updated = {
        ...initial, date: source.date, version: initial.version! + 2, ...expectedStorage(source.date, crmNote),
      }
      assert.deepEqual(await read(id), updated)
      await runSync()
      assert.deepEqual(await read(id), updated)
    })

    test('mudança legada de segundos atualiza o instante e a referência sem ativar hora', async () => {
      const id = await seed(crm)
      source = { ...source, date: '2026-12-13T19:30:11.000Z' }
      await runSync()
      const initial = await read(id)
      assert.equal(initial.date, source.date)
      assert.equal(initial.hasTime, false)
      source = { ...source, date: '2026-12-13T19:30:42.125Z' }
      await runSync()
      assert.deepEqual(await read(id), {
        ...initial, date: source.date, version: initial.version! + 1, ...expectedStorage(source.date, crmNote),
      })
    })

    test('mudança da data de referência também é gravada após edição concorrente no SAC', async () => {
      const id = await seed(crm)
      await runSync()
      const initial = await read(id)
      source = { ...source, date: '2026-12-13T19:30:42.000Z' }
      beforeCrmRead = () => patch(id, { followUpDate: timedInput, followUpHasTime: true })
      await runSync()
      const updated = {
        ...initial, date: source.date, hasTime: true, version: initial.version! + 2,
        ...expectedStorage(source.date, crmNote),
      }
      assert.deepEqual(await read(id), updated)
      await runSync()
      assert.deepEqual(await read(id), updated)
    })

    test('edição simultânea da nota preserva a nota e permite aplicar a nova data do CRM', async () => {
      const id = await seed(crm)
      await runSync()
      const version = (await read(id)).version!
      source = { date: '2026-12-15T15:00:00.000Z', note: 'Remarcado no CRM' }
      beforeCrmRead = () => patch(id, { expectedContextVersion: version, followUpNote: 'Nota do SAC' })
      await runSync()
      assert.deepEqual(await read(id), {
        date: source.date, hasTime: false, note: 'Nota do SAC', version: version + 2,
        ...expectedStorage(source.date, source.note),
      })
    })

    test('alteração simultânea em Cargo não impede atualização do retorno pelo CRM', async () => {
      const id = await seed(crm)
      await runSync()
      const version = (await read(id)).version!
      source = { date: '2026-12-15T15:00:00.000Z', note: 'Remarcado no CRM' }
      beforeCrmRead = () => patch(id, { expectedContextVersion: version, jobTitle: 'Gerente' })
      await runSync()
      assert.deepEqual(await read(id), {
        date: source.date, hasTime: false, note: source.note, version: version + 2,
        ...expectedStorage(source.date, source.note),
      })
    })
  })
}

test('importação do CRM aplica a regra para leads novos e mantém a data pura à meia-noite UTC', async () => {
  await seed(providers[0])
  const variants = [
    { input: '2026-12-14', date: '2026-12-14T00:00:00.000Z', hasTime: false },
    { input: '2026-12-14', flag: true, date: '2026-12-14T00:00:00.000Z', hasTime: true },
    { input: '2026-12-14T15:00:00Z', date: '2026-12-14T15:00:00.000Z', hasTime: false },
    { input: '2026-12-14T19:30:43.271Z', date: '2026-12-14T19:30:43.271Z', hasTime: true },
    { input: '2026-12-14T19:30:43.271Z', flag: false, date: '2026-12-14T19:30:43.271Z', hasTime: false },
  ]
  importRows = variants.map(({ input, flag }, index) => ({
    id: `fake-${index}`, whatsapp: `551199999003${index}`, follow_up_date: input, follow_up_has_time: flag,
  }))
  try {
    await runSync()
    for (const [index, { date, hasTime }] of variants.entries()) {
      const [lead] = await harness.db.select().from(schema.recoveryLeads)
        .where(eq(schema.recoveryLeads.phone, importRows[index].whatsapp))
      assert.equal(lead?.followUpDate?.toISOString(), date)
      assert.equal(lead?.followUpHasTime, hasTime)
    }
  } finally {
    importRows = []
  }
})

// Achado real 28/12/2026 (queixa do Gastão: "o CRM não está movimentando
// automaticamente"/"a aba CRM não abre" no Gramado): sync-agents.ts sempre
// gravava pipeline_stage com os ids antigos (underscore), mesmo quando a
// empresa tem pipeline_columns customizado (hífen, ver tarefas/18.md).
test('crm nativo remapeia o estágio legado pro id real quando a empresa tem pipeline_columns customizado', async () => {
  const { __resetSyncAgentsStageCacheForTests } = await import('../src/lib/sync-agents')
  const customColumns = [
    { id: 'novos-leads', label: 'Novos Leads', color: '#111111' },
    { id: 'em-contato', label: 'Em Contato', color: '#222222' },
    { id: 'perdido', label: 'Perdido', color: '#333333' },
  ]
  try {
    for (const crm of providers) {
      __resetSyncAgentsStageCacheForTests()
      await harness.db.delete(schema.settings).where(eq(schema.settings.companyId, crm.id))
      await harness.db.insert(schema.settings).values({ companyId: crm.id, pipelineColumns: customColumns })
      const id = await seed(crm)
      await runSync()
      const [lead] = await harness.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, id))
      assert.equal(lead?.pipelineStage, 'novos-leads', `${crm.name}: deveria remapear "novo_contato" pra "novos-leads"`)
    }
  } finally {
    __resetSyncAgentsStageCacheForTests()
    await harness.db.delete(schema.settings)
  }
})

test('sem pipeline_columns customizado, o crm nativo mantém o id legado (comportamento de sempre, ex. AutonomIA)', async () => {
  const { __resetSyncAgentsStageCacheForTests } = await import('../src/lib/sync-agents')
  try {
    for (const crm of providers) {
      __resetSyncAgentsStageCacheForTests()
      await harness.db.delete(schema.settings).where(eq(schema.settings.companyId, crm.id))
      const id = await seed(crm)
      await runSync()
      const [lead] = await harness.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, id))
      assert.equal(lead?.pipelineStage, 'novo_contato')
    }
  } finally {
    __resetSyncAgentsStageCacheForTests()
  }
})
