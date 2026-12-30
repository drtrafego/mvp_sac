// Fechamento CRM -> SAC (src/lib/lead-stage-conversion.ts): classificação das
// colunas (mesma lógica do CRM antigo), só transição de ENTRADA, só empresas
// habilitadas, uma conversão por lead, auditoria sem dado pessoal.
// Uso: npx tsx --experimental-test-module-mocks --test scripts/lead-stage-conversion.test.ts
import assert from 'node:assert/strict'
import { test, mock, before } from 'node:test'
import * as schema from '../src/lib/db/schema'

type Row = Record<string, unknown>
let settingsRows: Row[] = []
let leadRows: Row[] = []
const auditInserts: Row[] = []
const sendCalls: Array<Record<string, unknown>> = []
let sendImpl: (p: Record<string, unknown>) => Promise<unknown> = async () => ({
  meta: { ok: true },
  ga4: { ok: true },
})

function selectBuilder(): { from: (t: unknown) => unknown } {
  return {
    from(table: unknown) {
      const rows = () => (table === schema.settings ? settingsRows : table === schema.recoveryLeads ? leadRows : [])
      const chain: Record<string, unknown> = {
        where: () => chain,
        limit: async () => rows(),
      }
      return chain
    },
  }
}

const fakeDb = {
  select: () => selectBuilder(),
  insert: (table: unknown) => ({
    values: (value: Row) => {
      if (table === schema.sacAuditEvents) auditInserts.push(value)
      return Promise.resolve([])
    },
  }),
}

mock.module('@/lib/db', { namedExports: { db: fakeDb } })
mock.module('@/lib/meta-conversions-api', {
  namedExports: {
    META_EVENT_NAMES: { crmClosedContract: 'CRM - Contrato Fechado', purchase: 'Purchase' },
    sendConversionEventDetailed: async (p: Record<string, unknown>) => {
      sendCalls.push(p)
      return sendImpl(p)
    },
  },
})

type Mod = typeof import('../src/lib/lead-stage-conversion')
let isWonColumnTitle!: Mod['isWonColumnTitle']
let isClosedPipelineStage!: Mod['isClosedPipelineStage']
let dispatchClosedStageConversion!: Mod['dispatchClosedStageConversion']
let crmClosedEventId!: Mod['crmClosedEventId']
let attributionFromFormData!: Mod['attributionFromFormData']
let scheduleClosedStageConversion!: Mod['scheduleClosedStageConversion']
before(async () => {
  const mod = await import('../src/lib/lead-stage-conversion')
  ;({ isWonColumnTitle, isClosedPipelineStage, dispatchClosedStageConversion, crmClosedEventId, attributionFromFormData, scheduleClosedStageConversion } = mod)
})

const CASAL_COLUMNS = [
  { id: 'novos-leads', label: 'Novos Leads' },
  { id: 'proposta-enviada', label: 'Proposta Enviada' },
  { id: 'contrato-fechado', label: 'Contrato Fechado' },
  { id: 'nao-tem-interesse', label: 'Não tem interesse' },
]

function reset(): void {
  settingsRows = [{ pipelineColumns: CASAL_COLUMNS }]
  leadRows = [{
    id: 10, phone: '5511999998888', email: 'a@b.com', name: 'Maria Silva', cpfCnpj: null, city: null, state: null,
    country: null, zipcode: null, rawPayload: { gclid: 'abc' },
    formData: { _ga_client_id: '123456.7890', _ga_session_id: '1767100000', _fbc: 'fb.1.1.abc', _fbp: 'fb.1.2.def', _user_agent: 'UA/1.0' },
    productValue: 19700,
  }]
  auditInserts.length = 0
  sendCalls.length = 0
  sendImpl = async () => ({ meta: { ok: true }, ga4: { ok: true } })
  delete process.env.CRM_CLOSED_CONVERSION_DISABLED
}

test('rótulos reais do CRM antigo: só contrato fechado conta como ganho', () => {
  const won = ['Contrato Fechado', 'CONTRATO FECHADO', 'FECHOU CONTRATO', 'Fechado', 'Venda', 'Contrato Assinado']
  const notWon = [
    'Novos Leads', 'Em Contato', 'Proposta Enviada', 'Orçamento Enviado', 'Call Agendada', 'Call Realizada',
    'Atendimento em Andamento', 'Não tem interesse', 'Não Retornou', 'Perdido', 'NUMERO INCORRETO',
    'ATENDIMENTO FINALIZADO SEM SUCESSO', 'Finalizados', 'WAGNER', 'QUESIA', 'ORGANIZANDO DOCUMENTÇÃO',
    'AGUARDAR NOVO CONTATO DO LEADS', 'C.V. EM CONTATO POR ERNESTO E ANTONIO', 'AGENDAMENTO DE VISITA', 'Não Fechado',
    // Acréscimos do SAC: espera/envio de contrato não é fechamento.
    'Contrato Enviado', 'Aguardando Contrato', 'Contrato em elaboração', 'Pós-venda', 'Sem contrato', 'Em negociação de venda',
  ]
  for (const title of won) assert.equal(isWonColumnTitle(title), true, title)
  for (const title of notWon) assert.equal(isWonColumnTitle(title), false, title)
})

test('etapa nativa fechado (pipeline padrão, rótulo Fechamento) conta; coluna sem rótulo cai no id', () => {
  assert.equal(isClosedPipelineStage('fechado', null), true)
  assert.equal(isClosedPipelineStage('qualificado', null), false)
  assert.equal(isClosedPipelineStage('contrato-fechado', null), true)
  assert.equal(isClosedPipelineStage('finalizados', [{ id: 'finalizados', label: 'Finalizados' }]), false)
  assert.equal(isClosedPipelineStage(null, null), false)
  // O id nativo só vale com o rótulo de fechamento; renomeado para outra coisa, não.
  assert.equal(isClosedPipelineStage('fechado', [{ id: 'fechado', label: 'Atendimento Finalizado' }]), false)
  assert.equal(isClosedPipelineStage('fechado', [{ id: 'fechado', label: 'Fechado / Ganho' }]), true)
})

test('event_id é determinístico por empresa e lead', () => {
  assert.equal(crmClosedEventId(66572, 10), 'crm_fechado_66572_10')
})

test('atribuição do formulário: só fbc/fbp com prefixo fb. e user agent', () => {
  assert.deepEqual(attributionFromFormData({ _fbc: 'fb.1.1.abc', _fbp: 'xx', _user_agent: 'UA' }), { fbc: 'fb.1.1.abc', user_agent: 'UA' })
  assert.deepEqual(attributionFromFormData(null), {})
})

test('entrada em Contrato Fechado envia uma vez, com GA4 exigindo client_id, e audita sem dado pessoal', async () => {
  reset()
  const result = await dispatchClosedStageConversion({ companyId: 66572, leadId: 10, beforeStage: 'proposta-enviada', afterStage: 'contrato-fechado' })
  assert.equal(result.dispatched, true)
  assert.equal(sendCalls.length, 1)
  const call = sendCalls[0]
  assert.equal(call.eventName, 'CRM - Contrato Fechado')
  assert.equal(call.eventId, 'crm_fechado_66572_10')
  assert.equal(call.companyId, 66572)
  assert.equal(call.leadId, 10)
  assert.equal(call.value, 197)
  assert.equal(call.ga4ClientId, '123456.7890')
  assert.equal(call.ga4SessionId, '1767100000')
  assert.equal(call.ga4RequireClientId, true)
  assert.deepEqual(call.rawPayload, { gclid: 'abc', fbc: 'fb.1.1.abc', fbp: 'fb.1.2.def', user_agent: 'UA/1.0' })
  assert.equal(auditInserts.length, 1)
  assert.equal(auditInserts[0].type, 'closed_contract_conversion')
  assert.equal(auditInserts[0].companyId, 66572)
  const serialized = JSON.stringify(auditInserts[0])
  assert.doesNotMatch(serialized, /5511999998888|a@b\.com|Maria/)
  assert.equal((auditInserts[0].payload as Record<string, unknown>).toLabel, 'Contrato Fechado')
})

test('session_id lixo ("1") não vai ao GA4; telefone ig_ não vai ao pixel', async () => {
  reset()
  ;(leadRows[0].formData as Record<string, unknown>)._ga_session_id = '1'
  leadRows[0].phone = 'ig_17841400000000000'
  await dispatchClosedStageConversion({ companyId: 66572, leadId: 10, beforeStage: 'novos-leads', afterStage: 'contrato-fechado' })
  assert.equal(sendCalls[0].ga4SessionId, null)
  assert.equal(sendCalls[0].phone, null)
})

test('reentrada com envio já feito não grava nova auditoria', async () => {
  reset()
  sendImpl = async () => ({ meta: { ok: false, error: 'evento já enviado antes (event_id duplicado), não reenviado' }, ga4: { ok: false, error: 'evento GA4 já enviado antes (event_id duplicado)' } })
  const result = await dispatchClosedStageConversion({ companyId: 66572, leadId: 10, beforeStage: 'novos-leads', afterStage: 'contrato-fechado' })
  assert.equal(result.reason, 'already_sent')
  assert.equal(auditInserts.length, 0)
})

test('agendamento: empresa fora da lista e etapa igual não agendam; fora de requisição roda direto', async () => {
  reset()
  scheduleClosedStageConversion({ companyId: 4, leadId: 10, beforeStage: 'novos-leads', afterStage: 'fechado' })
  scheduleClosedStageConversion({ companyId: 66572, leadId: 10, beforeStage: 'contrato-fechado', afterStage: 'contrato-fechado' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(sendCalls.length, 0)
  scheduleClosedStageConversion({ companyId: 66572, leadId: 10, beforeStage: 'novos-leads', afterStage: 'contrato-fechado' })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(sendCalls.length, 1)
})

test('sem valor no lead, o evento vai sem valor (igual ao CRM antigo)', async () => {
  reset()
  leadRows[0].productValue = null
  await dispatchClosedStageConversion({ companyId: 66572, leadId: 10, beforeStage: 'novos-leads', afterStage: 'contrato-fechado' })
  assert.equal(sendCalls[0].value, null)
})

test('não reenvia: mesma etapa, saída do fechamento, fechado -> fechado e etapa que não é ganho', async () => {
  reset()
  const cases: Array<[string | null, string | null, string]> = [
    ['contrato-fechado', 'contrato-fechado', 'stage_unchanged'],
    ['contrato-fechado', 'proposta-enviada', 'destination_not_closed'],
    ['novos-leads', 'nao-tem-interesse', 'destination_not_closed'],
    ['novos-leads', 'proposta-enviada', 'destination_not_closed'],
  ]
  for (const [beforeStage, afterStage, reason] of cases) {
    const result = await dispatchClosedStageConversion({ companyId: 66572, leadId: 10, beforeStage, afterStage })
    assert.equal(result.dispatched, false)
    assert.equal(result.reason, reason, `${beforeStage} -> ${afterStage}`)
  }
  settingsRows = [{ pipelineColumns: [...CASAL_COLUMNS, { id: 'fechou-contrato', label: 'FECHOU CONTRATO' }] }]
  const both = await dispatchClosedStageConversion({ companyId: 66572, leadId: 10, beforeStage: 'contrato-fechado', afterStage: 'fechou-contrato' })
  assert.equal(both.reason, 'already_closed')
  assert.equal(sendCalls.length, 0)
  assert.equal(auditInserts.length, 0)
})

test('empresa fora da lista (Gramado, Dr. Lucas, gateways) nunca envia, mesmo com coluna Fechado', async () => {
  reset()
  settingsRows = [{ pipelineColumns: [{ id: 'fechado', label: 'Fechado' }] }]
  for (const companyId of [4, 3, 2, 498, 5329]) {
    const result = await dispatchClosedStageConversion({ companyId, leadId: 10, beforeStage: 'novos-leads', afterStage: 'fechado' })
    assert.equal(result.reason, 'company_not_enabled')
  }
  assert.equal(sendCalls.length, 0)
})

test('AutonomIA (pipeline padrão, settings sem colunas) envia ao entrar em fechado', async () => {
  reset()
  settingsRows = [{ pipelineColumns: null }]
  const result = await dispatchClosedStageConversion({ companyId: 292, leadId: 10, beforeStage: 'qualificado', afterStage: 'fechado' })
  assert.equal(result.dispatched, true)
  assert.equal(sendCalls[0].eventId, 'crm_fechado_292_10')
})

test('lead de outra empresa ou inexistente não envia (todo SELECT filtra a empresa)', async () => {
  reset()
  leadRows = []
  const result = await dispatchClosedStageConversion({ companyId: 66572, leadId: 999, beforeStage: 'novos-leads', afterStage: 'contrato-fechado' })
  assert.equal(result.reason, 'lead_not_found')
  assert.equal(sendCalls.length, 0)
})

test('plataforma pulada ou com erro fica no audit e não derruba a gravação do lead', async () => {
  reset()
  sendImpl = async () => ({ meta: { ok: false, error: 'token expirado' }, ga4: { ok: false, skipped: true, error: 'Lead sem client_id válido do GA4' } })
  const result = await dispatchClosedStageConversion({ companyId: 66572, leadId: 10, beforeStage: 'novos-leads', afterStage: 'contrato-fechado' })
  assert.equal(result.dispatched, false)
  const payload = auditInserts[0].payload as { meta: Record<string, unknown>; ga4: Record<string, unknown> }
  assert.equal(payload.meta.ok, false)
  assert.equal(payload.ga4.skipped, true)
  sendImpl = async () => { throw new Error('rede caiu') }
  const thrown = await dispatchClosedStageConversion({ companyId: 66572, leadId: 10, beforeStage: 'novos-leads', afterStage: 'contrato-fechado' })
  assert.equal(thrown.reason, 'error')
})

test('trava de emergência por variável de ambiente', async () => {
  reset()
  process.env.CRM_CLOSED_CONVERSION_DISABLED = '1'
  const result = await dispatchClosedStageConversion({ companyId: 66572, leadId: 10, beforeStage: 'novos-leads', afterStage: 'contrato-fechado' })
  assert.equal(result.reason, 'disabled_by_env')
  assert.equal(sendCalls.length, 0)
})
