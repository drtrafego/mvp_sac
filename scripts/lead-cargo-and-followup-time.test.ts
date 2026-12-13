import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  followupDayKey,
  followupDayToIso,
  formatFollowUpLocal,
  isFollowUpOverdue,
  isFollowUpToday,
  parseFollowUpDateTime,
} from '../src/lib/sac-followup-date'
import {
  buildExistingLeadJobTitleUpdate,
  contextVersionBumpOnLeadChange,
  escapeCsvCell,
  escapeCsvMoneyCell,
  JOB_TITLE_MAX_LENGTH,
  parseJobTitle,
  SacInputError,
  validateSacContextFields,
} from '../src/lib/sac-access'
import {
  buildContextPatch,
  contextFromLead,
  formatPendingDueAt,
  mergeContextDraft,
} from '../src/components/inbox/sac-inbox-state'
import {
  buildEditLeadPatch,
  editLeadFormFromLead,
  executeEditLeadSave,
} from '../src/components/leads/EditLeadModal'
import {
  applyMirrorLeadUpdateWithVersionRetry,
  parseMirrorFollowUpDate,
  readNativeCrmMirror,
  resolveMirrorFollowUpUpdate,
} from '../src/lib/sync-agents'
import { resolvePendingItemDueHasTime } from '../src/lib/sac-pending-rules'
import {
  applyKanbanEdits,
  kanbanDirtyFields,
  kanbanFormFromLead,
  kanbanLeadFromRow,
  kanbanPatchBody,
} from '../src/components/pipeline/kanban-card-save'

test('parseFollowUpDateTime aceita só-data, data+hora local de São Paulo, ISO e nulo; rejeita impossíveis', () => {
  const dateOnly = parseFollowUpDateTime('2026-12-15')
  assert.equal(dateOnly.hasTime, false)
  assert.equal(dateOnly.iso, '2026-12-15T15:00:00.000Z')
  assert.equal(dateOnly.date?.toISOString(), '2026-12-15T15:00:00.000Z')

  const dateTime = parseFollowUpDateTime('2026-12-15T14:30')
  assert.equal(dateTime.hasTime, true)
  assert.equal(dateTime.iso, '2026-12-15T17:30:00.000Z')
  assert.equal(dateTime.date?.toISOString(), '2026-12-15T17:30:00.000Z')

  const isoInferred = parseFollowUpDateTime('2026-12-15T17:30:00.000Z')
  assert.equal(isoInferred.hasTime, true)
  assert.equal(isoInferred.iso, '2026-12-15T17:30:00.000Z')

  const isoExplicitFalse = parseFollowUpDateTime('2026-12-15T15:00:00.000Z', false)
  assert.equal(isoExplicitFalse.hasTime, false)
  assert.equal(isoExplicitFalse.iso, '2026-12-15T15:00:00.000Z')

  assert.deepEqual(parseFollowUpDateTime(null), { date: null, iso: null, hasTime: false })
  assert.deepEqual(parseFollowUpDateTime(''), { date: null, iso: null, hasTime: false })

  assert.throws(() => parseFollowUpDateTime('2026-02-30T10:00'))
  assert.throws(() => parseFollowUpDateTime('2026-12-15T25:00'))
  assert.throws(() => parseFollowUpDateTime('2026-12-15T14:60'))
  assert.throws(() => parseFollowUpDateTime('nao-e-data'))

  // Compatibilidade preservada
  assert.equal(followupDayToIso('2026-12-15'), '2026-12-15T15:00:00.000Z')
  assert.equal(followupDayKey('2026-12-15T17:30:00.000Z'), '2026-12-15')
})

test('contextFromLead e buildContextPatch preservam jobTitle e horário sem marcar sujo indevidamente', () => {
  const leadWithTime = {
    jobTitle: 'Diretora Comercial',
    followUpDate: '2026-12-15T17:30:00.000Z',
    followUpHasTime: true,
    followUpNote: 'Confirmar proposta',
    pipelineStage: 'qualificado',
    sacCaseState: 'aguardando_retorno',
  }
  const draft = contextFromLead(leadWithTime)
  assert.equal(draft.jobTitle, 'Diretora Comercial')
  assert.equal(draft.followUpDate, '2026-12-15')
  assert.equal(draft.followUpTime, '14:30')

  // Lead legado só-data não ganha horário 12:00 no draft
  const legacyDraft = contextFromLead({
    followUpDate: '2026-12-15T15:00:00.000Z',
    followUpHasTime: false,
    jobTitle: null,
  })
  assert.equal(legacyDraft.followUpDate, '2026-12-15')
  assert.equal(legacyDraft.followUpTime, '')
  assert.equal(legacyDraft.jobTitle, '')

  // Editar apenas jobTitle não altera followUpDate
  const patchJob = buildContextPatch({ ...draft, jobTitle: '  Head de Vendas  ' }, new Set(['jobTitle']), 3)
  assert.deepEqual(patchJob, { expectedContextVersion: 3, jobTitle: 'Head de Vendas' })

  // Limpar jobTitle vira null
  const clearJob = buildContextPatch({ ...draft, jobTitle: '   ' }, new Set(['jobTitle']), 4)
  assert.deepEqual(clearJob, { expectedContextVersion: 4, jobTitle: null })

  // Atualizar horário gera UTC correto + followUpHasTime = true
  const patchTime = buildContextPatch({ ...draft, followUpTime: '16:15' }, new Set(['followUpTime']), 5)
  assert.deepEqual(patchTime, {
    expectedContextVersion: 5,
    followUpDate: '2026-12-15T19:15:00.000Z',
    followUpHasTime: true,
  })

  // Limpar horário mantendo a data volta para meio-dia BRT + followUpHasTime = false
  const clearTime = buildContextPatch({ ...draft, followUpTime: '' }, new Set(['followUpTime']), 6)
  assert.deepEqual(clearTime, {
    expectedContextVersion: 6,
    followUpDate: '2026-12-15T15:00:00.000Z',
    followUpHasTime: false,
  })

  // Polling preserva followUpTime e jobTitle sujos
  const merged = mergeContextDraft(
    { ...draft, jobTitle: 'CEO', followUpTime: '18:00' },
    contextFromLead({ jobTitle: 'Antigo', followUpDate: '2026-12-15T17:30:00.000Z', followUpHasTime: true }),
    new Set(['jobTitle', 'followUpTime']),
  )
  assert.equal(merged.jobTitle, 'CEO')
  assert.equal(merged.followUpTime, '18:00')
})

test('kanbanFormFromLead e kanbanPatchBody preservam jobTitle e horário sem falso dirty', () => {
  const lead = kanbanLeadFromRow({
    id: 42,
    name: 'Maria Teste',
    phone: '5511999990001',
    email: 'teste@exemplo.invalid',
    company: 'Empresa Teste',
    jobTitle: 'Gerente de Compras',
    eventType: 'atendimento',
    pipelineStage: 'qualificado',
    followUpDate: '2026-12-15T17:30:00.000Z',
    followUpHasTime: true,
    followUpNote: 'Retornar à tarde',
    contextVersion: 7,
  })
  assert.equal(lead.jobTitle, 'Gerente de Compras')
  assert.equal(lead.followUpHasTime, true)

  const original = kanbanFormFromLead(lead)
  assert.equal(original.jobTitle, 'Gerente de Compras')
  assert.equal(original.followUpDate, '2026-12-15')
  assert.equal(original.followUpTime, '14:30')

  // Sem edição (ou espaços extras) -> nenhum campo sujo
  assert.deepEqual(kanbanDirtyFields(original, { ...original, jobTitle: '  Gerente de Compras  ' }), [])

  // Editar só jobTitle
  const editedJob = { ...original, jobTitle: 'Diretora Financeira' }
  const dirtyJob = kanbanDirtyFields(original, editedJob)
  assert.deepEqual(dirtyJob, ['jobTitle'])
  assert.deepEqual(kanbanPatchBody(editedJob, dirtyJob, 7), {
    expectedContextVersion: 7,
    jobTitle: 'Diretora Financeira',
  })

  // Editar data mantendo horário já escolhido (como atalhos do Kanban)
  const editedDateKeepTime = { ...original, followUpDate: '2026-12-20' }
  const dirtyDate = kanbanDirtyFields(original, editedDateKeepTime)
  assert.deepEqual(dirtyDate, ['followUpDate'])
  assert.deepEqual(kanbanPatchBody(editedDateKeepTime, dirtyDate, 7), {
    expectedContextVersion: 7,
    followUpDate: '2026-12-20T17:30:00.000Z',
    followUpHasTime: true,
  })

  // Limpar horário no Kanban mantendo a data -> followUpHasTime = false
  const clearedTime = { ...original, followUpTime: '' }
  const dirtyClearTime = kanbanDirtyFields(original, clearedTime)
  assert.deepEqual(dirtyClearTime, ['followUpTime'])
  assert.deepEqual(kanbanPatchBody(clearedTime, dirtyClearTime, 7), {
    expectedContextVersion: 7,
    followUpDate: '2026-12-15T15:00:00.000Z',
    followUpHasTime: false,
  })
  const applied = applyKanbanEdits(lead, clearedTime, dirtyClearTime)
  assert.equal(applied.followUpDate, '2026-12-15T15:00:00.000Z')
  assert.equal(applied.followUpHasTime, false)

  // Lead legado só-data não mostra hora no formulário
  const legacyLead = kanbanLeadFromRow({
    id: 43,
    name: 'Carlos Teste',
    phone: '5511999990002',
    eventType: 'atendimento',
    followUpDate: '2026-12-15T15:00:00.000Z',
    followUpHasTime: false,
  })
  const legacyForm = kanbanFormFromLead(legacyLead)
  assert.equal(legacyForm.followUpDate, '2026-12-15')
  assert.equal(legacyForm.followUpTime, '')
})

test('parseJobTitle valida limite de 120 caracteres e formatFollowUpLocal omite hora em leads legados', () => {
  assert.equal(JOB_TITLE_MAX_LENGTH, 120)
  assert.equal(parseJobTitle('  Coordenador de Marketing  '), 'Coordenador de Marketing')
  assert.equal(parseJobTitle('   '), null)
  assert.equal(parseJobTitle(null), null)
  assert.equal(parseJobTitle('A'.repeat(120)), 'A'.repeat(120))

  assert.throws(
    () => parseJobTitle('A'.repeat(121)),
    (err: unknown) => err instanceof SacInputError && err.status === 400,
  )
  assert.throws(
    () => parseJobTitle(12345),
    (err: unknown) => err instanceof SacInputError && err.status === 400,
  )

  const now = new Date('2026-12-13T15:00:00-03:00')
  // Legado só-data (12:00 BRT) NÃO exibe horário
  assert.equal(formatFollowUpLocal('2026-12-13T15:00:00.000Z', false, now), 'Hoje')
  assert.equal(formatFollowUpLocal('2026-12-14T15:00:00.000Z', false, now), '14 dez')
  assert.ok(!formatFollowUpLocal('2026-12-13T15:00:00.000Z', false, now).includes('12:00'))
  assert.ok(!formatFollowUpLocal('2026-12-14T15:00:00.000Z', false, now).includes('12:00'))

  // Com horário explícito exibe HH:mm em America/Sao_Paulo
  assert.equal(formatFollowUpLocal('2026-12-13T17:30:00.000Z', true, now), 'Hoje 14:30')
  assert.equal(formatFollowUpLocal('2026-12-14T17:30:00.000Z', true, now), '14 dez 14:30')

  // Helper de atraso/hoje consistente com a regra de fuso
  assert.equal(isFollowUpOverdue('2026-12-13T17:00:00.000Z', true, now), true)
  assert.equal(isFollowUpToday('2026-12-13T17:00:00.000Z', true, now), false)
  assert.equal(isFollowUpOverdue('2026-12-13T19:00:00.000Z', true, now), false)
  assert.equal(isFollowUpToday('2026-12-13T19:00:00.000Z', true, now), true)
  assert.equal(isFollowUpOverdue('2026-12-13T15:00:00.000Z', false, now), false)
  assert.equal(isFollowUpToday('2026-12-13T15:00:00.000Z', false, now), true)
})

test('validateSacContextFields preserva os 3 formatos da base e aceita hora explícita', async () => {
  const fakeLead = { id: 1, companyId: 1, phone: '5511999990001', followUpDate: null } as never

  const dateOnly = await validateSacContextFields(
    { jobTitle: '  Gerente Comercial  ', followUpDate: '2026-12-15', followUpHasTime: false },
    fakeLead,
  )
  assert.equal(dateOnly.jobTitle, 'Gerente Comercial')
  assert.ok(dateOnly.followUpDate instanceof Date)
  assert.equal(dateOnly.followUpDate.toISOString(), '2026-12-15T15:00:00.000Z')
  assert.equal(dateOnly.followUpHasTime, false)

  const localDateTime = await validateSacContextFields(
    { followUpDate: '2026-12-15T14:30', followUpHasTime: true },
    fakeLead,
  )
  assert.ok(localDateTime.followUpDate instanceof Date)
  assert.equal(localDateTime.followUpDate.toISOString(), new Date('2026-12-15T14:30').toISOString())
  assert.equal(localDateTime.followUpHasTime, true)

  const isoDateTime = await validateSacContextFields(
    { followUpDate: '2026-12-15T17:30:00.000Z', followUpHasTime: true },
    fakeLead,
  )
  assert.ok(isoDateTime.followUpDate instanceof Date)
  assert.equal(isoDateTime.followUpDate.toISOString(), '2026-12-15T17:30:00.000Z')
  assert.equal(isoDateTime.followUpHasTime, true)

  const cleared = await validateSacContextFields(
    { jobTitle: '  ', followUpDate: null, followUpHasTime: true },
    fakeLead,
  )
  assert.equal(cleared.jobTitle, null)
  assert.equal(cleared.followUpDate, null)
  assert.equal(cleared.followUpHasTime, true)

  await assert.rejects(
    () => validateSacContextFields({ jobTitle: 'X'.repeat(121) }, fakeLead),
    (err: unknown) => err instanceof SacInputError && err.status === 400,
  )
  await assert.rejects(
    () => validateSacContextFields({ followUpDate: '2026-02-30T10:00' }, fakeLead),
    (err: unknown) => err instanceof SacInputError && err.status === 400,
  )
})

test('contrato de rotas: busca por job_title e exportação CSV com Cargo, Empresa, Campanha, Conjunto e Anúncio sem expor segredos/ctwa_clid', () => {
  const leadsRoute = readFileSync(new URL('../src/app/api/leads/route.ts', import.meta.url), 'utf8')
  assert.match(leadsRoute, /\$\{recoveryLeads\.jobTitle\} ILIKE \$\{pattern\}/)
  for (const col of ["'Cargo'", "'Empresa'", "'Campanha'", "'Conjunto'", "'Anúncio'"]) {
    assert.ok(leadsRoute.includes(col), `CSV deve conter coluna ${col}`)
  }
  const csvBlock = leadsRoute.slice(leadsRoute.indexOf("export') === 'csv'"), leadsRoute.indexOf('leads_export_'))
  assert.ok(!csvBlock.includes('ctwaClid'), 'CSV não pode expor ctwa_clid')
  assert.ok(!csvBlock.includes('metaAccessToken'), 'CSV não pode expor tokens')
  assert.ok(!csvBlock.includes('metaPageAccessToken'), 'CSV não pode expor tokens de página')
  assert.match(leadsRoute, /escapeCsvCell/)
})

test('[Codex 1] EditLeadModal envia apenas campos alterados + expectedContextVersion; contextVersionBumpOnLeadChange cobre Cargo e retorno', () => {
  const lead = {
    id: 55,
    phone: '5511999990001',
    name: 'Maria Teste',
    email: 'teste@exemplo.invalid',
    jobTitle: 'Analista',
    productName: 'Mentoria',
    productValue: 150000,
    eventType: 'mentoria',
    status: 'pending',
    pipelineStage: 'novo_contato',
    paymentType: 'pix',
    trackingSource: 'indicacao',
    platform: 'sac',
    notes: 'Nota inicial',
    requestSummary: 'Resumo',
    commitment: 'Compromisso',
    nextAction: 'Ligar',
    nextActionDueAt: '2026-12-15T15:00:00.000Z',
    followUpDate: '2026-12-15T17:30:00.000Z',
    followUpHasTime: true,
    followUpNote: 'Retornar à tarde',
    contextVersion: 3,
  }
  const original = editLeadFormFromLead(lead)
  assert.equal(original.jobTitle, 'Analista')
  assert.equal(original.followUpDate, '2026-12-15')
  assert.equal(original.followUpTime, '14:30')

  // Nenhuma edição -> patch vazio (sem gravar nada)
  assert.deepEqual(buildEditLeadPatch(original, { ...original, jobTitle: '  Analista  ' }, 3), null)

  // Editar só jobTitle envia só jobTitle + expectedContextVersion (sem sobrescrever etapa/retorno)
  const patchJob = buildEditLeadPatch(original, { ...original, jobTitle: 'Diretora' }, 3)
  assert.deepEqual(patchJob, { expectedContextVersion: 3, jobTitle: 'Diretora' })

  // Editar só horário envia followUpDate + followUpHasTime + expectedContextVersion
  const patchTime = buildEditLeadPatch(original, { ...original, followUpTime: '16:00' }, 3)
  assert.deepEqual(patchTime, {
    expectedContextVersion: 3,
    followUpDate: '2026-12-15T19:00:00.000Z',
    followUpHasTime: true,
  })

  // contextVersionBumpOnLeadChange retorna SQL para jobTitle e campos de retorno, e undefined para só name
  assert.equal(contextVersionBumpOnLeadChange({}), undefined)
  assert.ok(contextVersionBumpOnLeadChange({ jobTitle: 'Diretora' }))
  assert.ok(contextVersionBumpOnLeadChange({ followUpDate: new Date('2026-12-15T15:00:00.000Z') }))
  assert.ok(contextVersionBumpOnLeadChange({ followUpHasTime: true }))
  assert.ok(contextVersionBumpOnLeadChange({ followUpNote: 'Ligar' }))
})

test('[Codex 4] escapeCsvCell neutraliza injeção de fórmula (=, +, -, @, tab, CR) antes de escapar aspas', () => {
  assert.equal(escapeCsvCell('=CMD("calc")'), `"'=CMD(""calc"")"`)
  assert.equal(escapeCsvCell('+1+1'), `"'+1+1"`)
  assert.equal(escapeCsvCell('-2+3'), `"'-2+3"`)
  assert.equal(escapeCsvCell('@SUM(A1:A2)'), `"'@SUM(A1:A2)"`)
  assert.equal(escapeCsvCell('\t=1+1'), `"'\t=1+1"`)
  assert.equal(escapeCsvCell('\r=1+1'), `"'\r=1+1"`)
  assert.equal(escapeCsvCell('Diretor "Sênior"'), `'"Diretor ""Sênior"""'`.slice(1, -1))
  assert.equal(escapeCsvCell('Empresa Teste'), '"Empresa Teste"')
  assert.equal(escapeCsvCell(42), '"42"')
  assert.equal(escapeCsvCell(null), '""')
})

test('[Codex 5] formatPendingDueAt não exibe hora fictícia em retorno só-data e usa fuso America/Sao_Paulo', () => {
  const now = new Date('2026-12-13T15:00:00-03:00')
  // Retorno só-data (12:00 BRT = 15:00Z): não exibe 12:00 nem 15:00
  const dateOnly = formatPendingDueAt(
    {
      leadId: 1,
      ruleType: 'retorno_vencido',
      reason: 'Retorno agendado para 2026-12-12 está vencido.',
      dueAt: '2026-12-12T15:00:00.000Z',
    },
    { id: 1, followUpHasTime: false },
    now,
  )
  assert.equal(dateOnly, '12 dez')
  assert.ok(!dateOnly.includes('12:00') && !dateOnly.includes('15:00'))

  // Retorno com horário explícito (14:30 BRT = 17:30Z): exibe horário em São Paulo
  const withTime = formatPendingDueAt(
    {
      leadId: 1,
      ruleType: 'retorno_vencido',
      reason: 'Retorno agendado para 2026-12-13 14:30 está vencido.',
      dueAt: '2026-12-13T17:30:00.000Z',
    },
    { id: 1, followUpHasTime: true },
    now,
  )
  assert.equal(withTime, 'Hoje 14:30')

  // Próxima ação (sempre só-data): não exibe hora
  const nextAction = formatPendingDueAt(
    {
      leadId: 2,
      ruleType: 'proxima_acao_vencida',
      reason: 'Prazo da próxima ação (2026-12-12) está vencido.',
      dueAt: '2026-12-12T15:00:00.000Z',
    },
    { id: 1, followUpHasTime: true },
    now,
  )
  assert.equal(nextAction, '12 dez')

  // ChatWindow deve usar formatPendingDueAt em vez de toLocaleString no navegador
  const chatSrc = readFileSync(new URL('../src/components/inbox/ChatWindow.tsx', import.meta.url), 'utf8')
  assert.match(chatSrc, /formatPendingDueAt/)
  assert.doesNotMatch(chatSrc, /Prazo: \{new Date\(item\.dueAt\)\.toLocaleString/)
})

test('[Codex R2-1] parseMirrorFollowUpDate trata data legada como hasTime=false e sync-agents grava indicador + versão', () => {
  assert.deepEqual(parseMirrorFollowUpDate(null), { date: null, hasTime: false })
  const dateOnly = parseMirrorFollowUpDate('2026-12-13')
  assert.equal(dateOnly.hasTime, false)
  assert.equal(dateOnly.date?.toISOString(), '2026-12-13T15:00:00.000Z')

  const legacyIso = parseMirrorFollowUpDate('2026-12-13T15:00:00Z')
  assert.equal(legacyIso.hasTime, false)
  assert.equal(legacyIso.date?.toISOString(), '2026-12-13T15:00:00.000Z')

  const legacyDateObj = parseMirrorFollowUpDate(new Date('2026-12-13T15:00:00Z'))
  assert.equal(legacyDateObj.hasTime, false)
  assert.equal(legacyDateObj.date?.toISOString(), '2026-12-13T15:00:00.000Z')

  const syncSrc = readFileSync(new URL('../src/lib/sync-agents.ts', import.meta.url), 'utf8')
  assert.match(syncSrc, /followUpHasTime:\s*mirror\.followUpHasTime/)
  assert.match(syncSrc, /followUpHasTime:\s*next\.followUpHasTime/)
})

test('[Codex R2-2] EditLeadModal atualiza versão e campos salvos antes de tentar tags, evitando 409 na nova tentativa', async () => {
  const lead = {
    id: 77,
    phone: '5511999990077',
    name: 'Maria Teste',
    email: 'teste@exemplo.invalid',
    jobTitle: 'Analista',
    contextVersion: 1,
    tags: [] as string[],
  }
  const initialForm = editLeadFormFromLead(lead)
  const editedForm = { ...initialForm, jobTitle: 'Diretora Comercial' }

  const calls: Array<{ url: string; method: string; body?: unknown }> = []
  let failTagOnce = true
  const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ url, method, body })

    if (method === 'PATCH' && url === '/api/leads/77') {
      if ((body as { expectedContextVersion?: number })?.expectedContextVersion !== 1) {
        return new Response(JSON.stringify({ error: 'Conflito', code: 'CONTEXT_CONFLICT' }), { status: 409 })
      }
      return new Response(
        JSON.stringify({ ok: true, lead: { ...lead, jobTitle: 'Diretora Comercial', contextVersion: 2 } }),
        { status: 200 },
      )
    }
    if (method === 'POST' && url === '/api/leads/77/tags') {
      if (failTagOnce) {
        failTagOnce = false
        return new Response(JSON.stringify({ error: 'Falha temporária' }), { status: 500 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 })
  }

  // 1ª tentativa: PATCH grava Cargo (v1 -> v2), mas POST da tag falha
  const first = await executeEditLeadSave({
    lead,
    originalForm: initialForm,
    currentForm: editedForm,
    committedVersion: 1,
    committedTags: [],
    nextTags: ['vip'],
    trackingSourceTouched: false,
    fetchImpl: mockFetch,
  })
  assert.equal(first.ok, false)
  assert.equal(first.committedVersion, 2, 'versão deve ser atualizada antes das tags')
  assert.equal(first.originalForm.jobTitle, 'Diretora Comercial', 'campo já salvo deve atualizar o baseline')
  assert.deepEqual(first.committedTags, [])

  // 2ª tentativa (retry após falha de tag): NÃO reenvia PATCH com v1, só reenvia a tag e conclui sem 409
  calls.length = 0
  const retry = await executeEditLeadSave({
    lead,
    originalForm: first.originalForm,
    currentForm: editedForm,
    committedVersion: first.committedVersion,
    committedTags: first.committedTags,
    nextTags: ['vip'],
    trackingSourceTouched: false,
    fetchImpl: mockFetch,
  })
  assert.equal(retry.ok, true)
  assert.equal(calls.filter(c => c.method === 'PATCH').length, 0, 'não deve reenviar PATCH já gravado')
  assert.equal(calls.filter(c => c.method === 'POST').length, 1, 'deve reenviar apenas a tag pendente')
  assert.deepEqual(retry.committedTags, ['vip'])
})

test('[Codex R2-3] pendência só-data de outro lead com data e hora na nota NÃO inventa 12:00; API retorna dueHasTime', () => {
  const now = new Date('2026-12-13T15:00:00-03:00')
  const reasonWithDateTimeInNote = 'Retorno agendado para 2026-12-12 está vencido. Motivo: Cliente pediu contato em 2026-12-15 10:00'

  // Com dueHasTime: false vindo da API
  const withExplicitFlag = formatPendingDueAt(
    {
      leadId: 99,
      ruleType: 'retorno_vencido',
      reason: reasonWithDateTimeInNote,
      dueAt: '2026-12-12T15:00:00.000Z',
      dueHasTime: false,
    },
    { id: 1, followUpHasTime: true },
    now,
  )
  assert.equal(withExplicitFlag, '12 dez')
  assert.ok(!withExplicitFlag.includes('12:00'))

  // Mesmo se dueHasTime estiver ausente, texto da nota NÃO pode fazer inventar 12:00
  const withoutFlag = formatPendingDueAt(
    {
      leadId: 99,
      ruleType: 'retorno_vencido',
      reason: reasonWithDateTimeInNote,
      dueAt: '2026-12-12T15:00:00.000Z',
    },
    { id: 1, followUpHasTime: true },
    now,
  )
  assert.equal(withoutFlag, '12 dez')
  assert.ok(!withoutFlag.includes('12:00'))

  // API /api/inbox/pending deve selecionar followUpHasTime e expor dueHasTime
  const pendingApiSrc = readFileSync(new URL('../src/app/api/inbox/pending/route.ts', import.meta.url), 'utf8')
  assert.match(pendingApiSrc, /recoveryLeads\.followUpHasTime/)
  assert.match(pendingApiSrc, /dueHasTime:/)
})

test('[Codex R2-4] CSV formata valor monetário negativo sem apóstrofo e mantém proteção em campos textuais', () => {
  assert.equal(escapeCsvMoneyCell(-1234), '"-12,34"')
  assert.equal(escapeCsvMoneyCell(150000), '"1500,00"')
  assert.equal(escapeCsvMoneyCell(0), '"0,00"')
  assert.equal(escapeCsvMoneyCell(null), '"0,00"')

  // Campos textuais continuam protegidos contra fórmula
  assert.equal(escapeCsvCell('-12,34'), `"'-12,34"`)
  assert.equal(escapeCsvCell('=SUM(A1:A2)'), `"'=SUM(A1:A2)"`)

  const leadsRoute = readFileSync(new URL('../src/app/api/leads/route.ts', import.meta.url), 'utf8')
  assert.match(leadsRoute, /escapeCsvMoneyCell\(l\.productValue\)/)
})

test('parseMirrorFollowUpDate preserva followUpHasTime=true ao remarcar um instante', () => {
  const existingTimed = {
    followUpDate: new Date('2026-12-13T17:00:00.000Z'), // 14:00 BRT
    followUpHasTime: true,
  }
  // Mesmo instante UTC (exato ou segundos diferentes no mesmo minuto) -> preserva hasTime=true
  const sameInstant = parseMirrorFollowUpDate('2026-12-13T17:00:00Z', existingTimed)
  assert.equal(sameInstant.hasTime, true)
  assert.equal(sameInstant.date?.toISOString(), '2026-12-13T17:00:00.000Z')

  const sameUtcMinute = parseMirrorFollowUpDate('2026-12-13T17:00:45Z', existingTimed)
  assert.equal(sameUtcMinute.hasTime, true)
  assert.equal(sameUtcMinute.date?.toISOString(), '2026-12-13T17:00:45.000Z')

  const differentInstant = parseMirrorFollowUpDate('2026-12-14T15:00:00Z', existingTimed)
  assert.equal(differentInstant.hasTime, true)
  assert.equal(differentInstant.date?.toISOString(), '2026-12-14T15:00:00.000Z')

  // String explícita só-data "YYYY-MM-DD" -> sempre hasTime=false
  const explicitDay = parseMirrorFollowUpDate('2026-12-13', {
    followUpDate: new Date('2026-12-13T15:00:00.000Z'),
    followUpHasTime: true,
  })
  assert.equal(explicitDay.hasTime, false)
})

test('[Codex R3-2] EditLeadModal retry após falha de tag usa formulário enviado como base e NÃO sobrescreve nome corrigido por outro atendente', async () => {
  const lead = {
    id: 88,
    phone: '5511999990088',
    name: 'Nome Antigo',
    email: 'teste@exemplo.invalid',
    jobTitle: 'Analista',
    notes: 'Nota inicial',
    contextVersion: 1,
    tags: [] as string[],
  }
  const initialForm = editLeadFormFromLead(lead)
  const editedForm = { ...initialForm, jobTitle: 'Diretora' }

  const patchBodies: Array<Record<string, unknown>> = []
  let failTagOnce = true
  const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined
    if (method === 'PATCH' && url === '/api/leads/88') {
      patchBodies.push(body ?? {})
      // Outro atendente corrigiu o nome no servidor antes deste PATCH
      return new Response(
        JSON.stringify({
          ok: true,
          lead: {
            ...lead,
            name: 'Nome Corrigido Outro Atendente',
            jobTitle: body?.jobTitle ?? 'Diretora',
            notes: body?.notes ?? 'Nota inicial',
            contextVersion: (body?.expectedContextVersion as number) + 1,
          },
        }),
        { status: 200 },
      )
    }
    if (method === 'POST' && url === '/api/leads/88/tags') {
      if (failTagOnce) {
        failTagOnce = false
        return new Response(JSON.stringify({ error: 'Erro temporário na tag' }), { status: 500 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 })
  }

  // 1ª tentativa: grava Cargo (v1 -> v2), servidor retorna nome corrigido por outro atendente, tag falha
  const first = await executeEditLeadSave({
    lead,
    originalForm: initialForm,
    currentForm: editedForm,
    committedVersion: 1,
    committedTags: [],
    nextTags: ['vip'],
    trackingSourceTouched: false,
    fetchImpl: mockFetch,
  })
  assert.equal(first.ok, false)
  assert.equal(first.committedVersion, 2)
  assert.equal(first.originalForm.name, 'Nome Antigo', 'base deve usar o formulário enviado, não reintroduzir diff em name')

  // 2ª tentativa (retry): não pode reenviar PATCH com "Nome Antigo"
  patchBodies.length = 0
  const retry = await executeEditLeadSave({
    lead,
    originalForm: first.originalForm,
    currentForm: editedForm,
    committedVersion: first.committedVersion,
    committedTags: first.committedTags,
    nextTags: ['vip'],
    trackingSourceTouched: false,
    fetchImpl: mockFetch,
  })
  assert.equal(retry.ok, true)
  assert.equal(patchBodies.length, 0, 'retry não pode enviar PATCH sobrescrevendo nome de outro atendente')

  // Se o usuário editar outro campo depois, ainda NÃO envia name
  const editNotes = await executeEditLeadSave({
    lead,
    originalForm: retry.originalForm,
    currentForm: { ...editedForm, notes: 'Nova observação' },
    committedVersion: retry.committedVersion,
    committedTags: retry.committedTags,
    nextTags: ['vip'],
    trackingSourceTouched: false,
    fetchImpl: mockFetch,
  })
  assert.equal(editNotes.ok, true)
  assert.deepEqual(patchBodies, [{ expectedContextVersion: 2, notes: 'Nova observação' }])
})

test('[Codex R3-3] resolvePendingItemDueHasTime preserva pendência histórica só-data mesmo após agendar novo retorno com hora', () => {
  const now = new Date('2026-12-13T15:00:00-03:00')
  const newTimedLeadFollowUp = new Date('2026-12-14T17:30:00.000Z') // novo retorno com hora no lead

  // Pendência histórica só-data (com data/hora na nota) NÃO ganha 12:00 quando o lead agenda novo retorno com hora
  const histDateOnly = resolvePendingItemDueHasTime({
    ruleType: 'retorno_vencido',
    reason: 'Retorno agendado para 2026-12-12 está vencido. Motivo: ligar em 2026-12-15 10:00',
    dueAt: new Date('2026-12-12T15:00:00.000Z'),
    leadFollowUpDate: newTimedLeadFollowUp,
    leadFollowUpHasTime: true,
  })
  assert.equal(histDateOnly, false)
  assert.equal(
    formatPendingDueAt(
      {
        leadId: 1,
        ruleType: 'retorno_vencido',
        reason: 'Retorno agendado para 2026-12-12 está vencido.',
        dueAt: '2026-12-12T15:00:00.000Z',
        dueHasTime: histDateOnly,
      },
      { id: 1, followUpHasTime: true },
      now,
    ),
    '12 dez',
  )

  // Pendência histórica com motivo fora do padrão e dueAt != leadFollowUpDate -> false
  assert.equal(
    resolvePendingItemDueHasTime({
      ruleType: 'retorno_vencido',
      reason: 'Retorno vencido legado',
      dueAt: new Date('2026-12-12T15:00:00.000Z'),
      leadFollowUpDate: newTimedLeadFollowUp,
      leadFollowUpHasTime: true,
    }),
    false,
  )

  // Pendência histórica que TINHA horário explícito mantém true mesmo se o lead mudar para só-data
  assert.equal(
    resolvePendingItemDueHasTime({
      ruleType: 'retorno_vencido',
      reason: 'Retorno agendado para 2026-12-12 14:30 está vencido.',
      dueAt: new Date('2026-12-12T17:30:00.000Z'),
      leadFollowUpDate: new Date('2026-12-15T15:00:00.000Z'),
      leadFollowUpHasTime: false,
    }),
    true,
  )

  // Retorno com horário às 12:00 BRT explícito continua true
  assert.equal(
    resolvePendingItemDueHasTime({
      ruleType: 'retorno_vencido',
      reason: 'Retorno agendado para 2026-12-12 12:00 está vencido.',
      dueAt: new Date('2026-12-12T15:00:00.000Z'),
      leadFollowUpDate: new Date('2026-12-12T15:00:00.000Z'),
      leadFollowUpHasTime: true,
    }),
    true,
  )
})

test('[Codex R4] resolveMirrorFollowUpUpdate compara com último valor recebido do CRM e não desfaz 16h30 salvo no SAC', () => {
  // Rodada 1: CRM traz 14h (17:00Z), sem snapshot anterior
  const round1 = resolveMirrorFollowUpUpdate(
    { follow_up_date: '2026-12-13T17:00:00Z', follow_up_note: 'Nota CRM 14h' },
    { followUpDate: null, followUpHasTime: false, followUpNote: null, rawPayload: null },
  )
  assert.equal(round1.applyFollowUpDate, true)
  assert.equal(round1.applyFollowUpNote, true)
  assert.equal(round1.followUpDate?.toISOString(), '2026-12-13T17:00:00.000Z')
  assert.equal(round1.followUpHasTime, false)
  assert.deepEqual(round1.mirrorSnapshot, {
    followUpDate: '2026-12-13T17:00:00.000Z',
    followUpNote: 'Nota CRM 14h',
    followUpHasTime: null,
  })

  // Atendente salva 16h30 (19:30Z, hasTime=true) no SAC; rawPayload mantém snapshot do CRM (14h)
  const rawAfterRound1 = { channel: 'whatsapp', _nativeCrmMirror: round1.mirrorSnapshot }
  assert.deepEqual(readNativeCrmMirror(rawAfterRound1), round1.mirrorSnapshot)

  // Rodada 2: CRM nativo continua com 14h -> NÃO sobrescreve 16h30 nem apaga hasTime
  const round2 = resolveMirrorFollowUpUpdate(
    { follow_up_date: '2026-12-13T17:00:00Z', follow_up_note: 'Nota CRM 14h' },
    {
      followUpDate: new Date('2026-12-13T19:30:00.000Z'),
      followUpHasTime: true,
      followUpNote: 'Retorno ajustado no SAC',
      rawPayload: rawAfterRound1,
    },
  )
  assert.equal(round2.applyFollowUpDate, false)
  assert.equal(round2.applyFollowUpNote, false)
  assert.equal(round2.followUpDate?.toISOString(), '2026-12-13T19:30:00.000Z')
  assert.equal(round2.followUpHasTime, true)
  assert.equal(round2.followUpNote, 'Retorno ajustado no SAC')

  // Rodada 3: CRM nativo realmente muda para 15/12 -> aplica novo retorno e atualiza snapshot
  const round3 = resolveMirrorFollowUpUpdate(
    { follow_up_date: '2026-12-15', follow_up_note: 'Remarcado no CRM' },
    {
      followUpDate: new Date('2026-12-13T19:30:00.000Z'),
      followUpHasTime: true,
      followUpNote: 'Retorno ajustado no SAC',
      rawPayload: rawAfterRound1,
    },
  )
  assert.equal(round3.applyFollowUpDate, true)
  assert.equal(round3.applyFollowUpNote, true)
  assert.equal(round3.followUpDate?.toISOString(), '2026-12-15T15:00:00.000Z')
  assert.equal(round3.followUpHasTime, false)
  assert.equal(round3.mirrorSnapshot.followUpDate, '2026-12-15T15:00:00.000Z')
})

test('[Codex R5-1] primeira leitura do cron (sem _nativeCrmMirror) grava referência do CRM e preserva retorno com hora salvo no SAC', () => {
  // Lead sem _nativeCrmMirror já tem 16h30 (hasTime=true) salvo no SAC antes do 1º cron
  const firstRun = resolveMirrorFollowUpUpdate(
    { follow_up_date: '2026-12-13T17:00:00Z', follow_up_note: 'Nota CRM 14h' },
    {
      followUpDate: new Date('2026-12-13T19:30:00.000Z'),
      followUpHasTime: true,
      followUpNote: 'Agendado 16h30 no SAC',
      rawPayload: { channel: 'whatsapp' },
    },
  )
  assert.equal(firstRun.applyFollowUpDate, false, '1ª leitura não pode sobrescrever retorno com hora já salvo no SAC')
  assert.equal(firstRun.applyFollowUpNote, false, '1ª leitura não pode sobrescrever nota de retorno com hora salvo no SAC')
  assert.equal(firstRun.followUpDate?.toISOString(), '2026-12-13T19:30:00.000Z')
  assert.equal(firstRun.followUpHasTime, true)
  assert.equal(firstRun.followUpNote, 'Agendado 16h30 no SAC')
  assert.equal(firstRun.mirrorSnapshotChanged, true, '1ª leitura deve gravar referência do CRM em _nativeCrmMirror')
  assert.deepEqual(firstRun.mirrorSnapshot, {
    followUpDate: '2026-12-13T17:00:00.000Z',
    followUpNote: 'Nota CRM 14h',
    followUpHasTime: null,
  })

  // 2ª leitura com CRM ainda em 14h continua preservando 16h30
  const rawWithSnapshot = { channel: 'whatsapp', _nativeCrmMirror: firstRun.mirrorSnapshot }
  const secondRun = resolveMirrorFollowUpUpdate(
    { follow_up_date: '2026-12-13T17:00:00Z', follow_up_note: 'Nota CRM 14h' },
    {
      followUpDate: new Date('2026-12-13T19:30:00.000Z'),
      followUpHasTime: true,
      followUpNote: 'Agendado 16h30 no SAC',
      rawPayload: rawWithSnapshot,
    },
  )
  assert.equal(secondRun.applyFollowUpDate, false)
  assert.equal(secondRun.mirrorSnapshotChanged, false)
  assert.equal(secondRun.followUpDate?.toISOString(), '2026-12-13T19:30:00.000Z')
  assert.equal(secondRun.followUpHasTime, true)

  // 3ª leitura: CRM realmente mudou para 15/12 -> aplica novo valor
  const thirdRun = resolveMirrorFollowUpUpdate(
    { follow_up_date: '2026-12-15', follow_up_note: 'Remarcado no CRM' },
    {
      followUpDate: new Date('2026-12-13T19:30:00.000Z'),
      followUpHasTime: true,
      followUpNote: 'Agendado 16h30 no SAC',
      rawPayload: rawWithSnapshot,
    },
  )
  assert.equal(thirdRun.applyFollowUpDate, true)
  assert.equal(thirdRun.followUpDate?.toISOString(), '2026-12-15T15:00:00.000Z')
  assert.equal(thirdRun.followUpHasTime, false)
})

test('[Codex R5-2] POST /api/leads em telefone existente omite jobTitle ausente e sobe context_version quando Cargo muda', () => {
  assert.deepEqual(buildExistingLeadJobTitleUpdate(undefined, null), {}, 'jobTitle ausente deve ser omitido do UPDATE')
  assert.deepEqual(buildExistingLeadJobTitleUpdate('', null), {}, 'jobTitle vazio não deve sobrescrever nem subir versão')

  const updateWithCargo = buildExistingLeadJobTitleUpdate('Diretora', 'Diretora')
  assert.equal(updateWithCargo.jobTitle, 'Diretora')
  assert.ok(updateWithCargo.contextVersion, 'deve incluir incremento atômico de context_version')

  const leadsRouteSrc = readFileSync(new URL('../src/app/api/leads/route.ts', import.meta.url), 'utf8')
  assert.match(leadsRouteSrc, /buildExistingLeadJobTitleUpdate\(rawJobTitle,\s*cleanJobTitle\)/)
  assert.doesNotMatch(leadsRouteSrc, /jobTitle:\s*cleanJobTitle\s*\?\?\s*existing\.jobTitle/)
})

test('[Codex R6] applyMirrorLeadUpdateWithVersionRetry recarrega linha atual após conflito de versão e sync-agents condiciona UPDATE nos 2 CRMs', async () => {
  let attempts = 0
  let reloaded = 0
  const stale = {
    status: 'in_progress',
    pipelineStage: 'agendado',
    followUpDate: null as Date | null,
    followUpHasTime: false,
    followUpNote: null as string | null,
    rawPayload: null as unknown,
    contextVersion: 1,
  }
  const fresh = {
    ...stale,
    followUpDate: new Date('2026-12-13T19:30:00.000Z'),
    followUpHasTime: true,
    followUpNote: 'Salvo 16h30 durante o cron',
    contextVersion: 2,
  }

  const res = await applyMirrorLeadUpdateWithVersionRetry({
    initial: stale,
    reload: async () => {
      reloaded++
      return fresh
    },
    attemptUpdate: async (current) => {
      attempts++
      if (current.contextVersion === 1) {
        return { updated: null } // conflito otimista: linha mudou no banco durante o cron
      }
      const mirror = resolveMirrorFollowUpUpdate(
        { follow_up_date: '2026-12-13T17:00:00Z', follow_up_note: 'CRM 14h' },
        current,
      )
      assert.equal(mirror.applyFollowUpDate, false, 'após recarregar v2 com 16h30, não deve sobrescrever')
      assert.equal(mirror.mirrorSnapshotChanged, true)
      return {
        updated: {
          ...current,
          rawPayload: { _nativeCrmMirror: mirror.mirrorSnapshot },
        },
      }
    },
  })

  assert.equal(attempts, 2)
  assert.equal(reloaded, 1)
  assert.equal(res.applied, true)
  assert.equal(res.row?.followUpDate?.toISOString(), '2026-12-13T19:30:00.000Z')
  assert.equal(res.row?.followUpHasTime, true)

  // Se todas as tentativas falharem por concorrência contínua, pula sem sobrescrever
  let exhaustedAttempts = 0
  const exhausted = await applyMirrorLeadUpdateWithVersionRetry({
    initial: stale,
    reload: async () => ({ ...fresh, contextVersion: 2 + exhaustedAttempts }),
    attemptUpdate: async () => {
      exhaustedAttempts++
      return { updated: null }
    },
    maxAttempts: 2,
  })
  assert.equal(exhaustedAttempts, 2)
  assert.equal(exhausted.applied, false)

  // Os dois loops de espelho (Dr. Lucas e Gramado) devem condicionar o UPDATE em context_version
  const syncSrc = readFileSync(new URL('../src/lib/sync-agents.ts', import.meta.url), 'utf8')
  const versionGuards = syncSrc.match(/coalesce\(\$\{recoveryLeads\.contextVersion\}, 1\) = \$\{current\.contextVersion\}/g) ?? []
  assert.equal(versionGuards.length, 2, 'Dr. Lucas e Gramado devem condicionar UPDATE à context_version lida')
})
