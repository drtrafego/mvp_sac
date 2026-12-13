import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createSacTestDatabase } from './sac-test-pglite'
import * as schema from '../src/lib/db/schema'
import { loadSacAttention } from '../src/lib/sac-attention'
import { createSacPendingRuleStore, evaluateSacPendingRules } from '../src/lib/sac-pending-rules'
import { parseFollowUpDateTime } from '../src/lib/sac-followup-date'
import { buildExistingLeadJobTitleUpdate, contextVersionBumpOnLeadChange } from '../src/lib/sac-access'
import {
  applyMirrorLeadUpdateWithVersionRetry,
  parseMirrorFollowUpDate,
  resolveMirrorFollowUpUpdate,
} from '../src/lib/sync-agents'
import { and, eq, sql } from 'drizzle-orm'

// Cenário de referência da Fatia 2: 13/12/2026 15:00 BRT (18:00 UTC)
const NOW = new Date('2026-12-13T15:00:00-03:00')

test('PGlite: sacAttentionSql e evaluateSacPendingRules respeitam follow_up_has_time sem falsos atrasos em legados', async () => {
  const f = await createSacTestDatabase([
    schema.companies,
    schema.settings,
    schema.companyMembers,
    schema.recoveryLeads,
    schema.sacPendingItems,
    schema.sacRuleStates,
    schema.sacAuditEvents,
  ])

  try {
    await f.db.insert(schema.companies).values({
      id: 1,
      name: 'Empresa Teste',
      slug: 'empresa-teste',
      stackAuthUserId: 'owner-teste',
    })
    await f.db.insert(schema.settings).values({ companyId: 1 })
    await f.db.insert(schema.companyMembers).values({
      id: 10,
      companyId: 1,
      stackAuthUserId: 'operador-teste',
      email: 'teste@exemplo.invalid',
      name: 'Maria Operadora',
      role: 'membro',
      status: 'ativo',
    })

    const leadATime = parseFollowUpDateTime('2026-12-13T14:00')
    const leadBTime = parseFollowUpDateTime('2026-12-13T16:00')
    const leadCLegacy = parseFollowUpDateTime('2026-12-13')
    const leadDLegacyOverdue = parseFollowUpDateTime('2026-12-12')

    await f.db.insert(schema.recoveryLeads).values([
      {
        id: 1,
        companyId: 1,
        phone: '5511999990001',
        name: 'Lead A (14:00 vencido)',
        jobTitle: 'Diretor Comercial',
        eventType: 'atendimento',
        sacCaseState: 'aguardando_retorno',
        humanOwnerMemberId: 10,
        followUpDate: leadATime.date,
        followUpHasTime: leadATime.hasTime,
        followUpNote: 'Ligar às 14h',
      },
      {
        id: 2,
        companyId: 1,
        phone: '5511999990002',
        name: 'Lead B (16:00 hoje)',
        jobTitle: 'Gerente de Compras',
        eventType: 'atendimento',
        sacCaseState: 'aguardando_retorno',
        humanOwnerMemberId: 10,
        followUpDate: leadBTime.date,
        followUpHasTime: leadBTime.hasTime,
        followUpNote: 'Ligar às 16h',
      },
      {
        id: 3,
        companyId: 1,
        phone: '5511999990003',
        name: 'Lead C (legado 12:00 só-data)',
        eventType: 'atendimento',
        sacCaseState: 'aguardando_retorno',
        humanOwnerMemberId: 10,
        followUpDate: leadCLegacy.date,
        followUpHasTime: leadCLegacy.hasTime,
        followUpNote: 'Retorno do dia sem hora',
      },
      {
        id: 4,
        companyId: 1,
        phone: '5511999990004',
        name: 'Lead D (legado ontem)',
        eventType: 'atendimento',
        sacCaseState: 'aguardando_retorno',
        humanOwnerMemberId: 10,
        followUpDate: leadDLegacyOverdue.date,
        followUpHasTime: leadDLegacyOverdue.hasTime,
      },
    ])

    // 1. Regras de pendência
    const store = createSacPendingRuleStore(f.db)
    const evalResult = await evaluateSacPendingRules({ companyId: 1, now: NOW }, store)
    assert.equal(evalResult.retornosVencidosCriados, 2, 'Lead A (14:00) e Lead D (ontem) devem gerar retorno_vencido')

    const pendingRows = await f.db
      .select()
      .from(schema.sacPendingItems)
      .where(eq(schema.sacPendingItems.companyId, 1))
    const overduePendingLeadIds = pendingRows
      .filter(p => p.ruleType === 'retorno_vencido' && p.state === 'pendente')
      .map(p => p.leadId)
      .sort((a, b) => a - b)
    assert.deepEqual(overduePendingLeadIds, [1, 4], 'Lead B (16:00) e Lead C (legado 12:00) NÃO podem virar retorno_vencido')

    // 2. Fila Atender Agora (sacAttentionSql via loadSacAttention)
    const overdueView = await loadSacAttention(
      { companyId: 1, userId: 'operador-teste', view: 'overdue', page: 1, pageSize: 25, now: NOW },
      f.db,
    )
    assert.deepEqual(
      overdueView.items.map(item => item.leadId).sort((a, b) => a - b),
      [1, 4],
      'Apenas Lead A (14:00) e Lead D (ontem) ficam em Vencidos',
    )
    assert.equal(overdueView.counts.overdue, 2)
    assert.equal(overdueView.counts.today, 2)

    const todayView = await loadSacAttention(
      { companyId: 1, userId: 'operador-teste', view: 'today', page: 1, pageSize: 25, now: NOW },
      f.db,
    )
    assert.deepEqual(
      todayView.items.map(item => item.leadId).sort((a, b) => a - b),
      [2, 3],
      'Lead B (16:00) e Lead C (legado 12:00) ficam em Hoje sem falso atraso',
    )

    const allView = await loadSacAttention(
      { companyId: 1, userId: 'operador-teste', view: 'all', page: 1, pageSize: 25, now: NOW },
      f.db,
    )
    const itemA = allView.items.find(i => i.leadId === 1) as (typeof allView.items)[number] & { dueHasTime?: boolean }
    const itemB = allView.items.find(i => i.leadId === 2) as (typeof allView.items)[number] & { dueHasTime?: boolean }
    const itemC = allView.items.find(i => i.leadId === 3) as (typeof allView.items)[number] & { dueHasTime?: boolean }

    assert.equal(itemA?.overdue, true)
    assert.equal(itemA?.dueHasTime, true)
    assert.equal(itemB?.overdue, false)
    assert.equal(itemB?.dueHasTime, true)
    assert.equal(itemC?.overdue, false)
    assert.equal(itemC?.dueHasTime, false)

    // 3. Reagendar Lead A para 16:30 BRT resolve a pendência retorno_vencido e move de Vencidos para Hoje
    const rescheduledA = parseFollowUpDateTime('2026-12-13T16:30')
    await f.db
      .update(schema.recoveryLeads)
      .set({ followUpDate: rescheduledA.date, followUpHasTime: rescheduledA.hasTime, updatedAt: NOW })
      .where(eq(schema.recoveryLeads.id, 1))

    const reeval = await evaluateSacPendingRules({ companyId: 1, now: NOW }, store)
    assert.equal(reeval.itensEncerrados, 1, 'Reagendar Lead A para futuro encerra o alerta retorno_vencido')
    const afterOverdue = await loadSacAttention(
      { companyId: 1, userId: 'operador-teste', view: 'overdue', page: 1, pageSize: 25, now: NOW },
      f.db,
    )
    assert.deepEqual(afterOverdue.items.map(i => i.leadId), [4])
    const afterToday = await loadSacAttention(
      { companyId: 1, userId: 'operador-teste', view: 'today', page: 1, pageSize: 25, now: NOW },
      f.db,
    )
    assert.deepEqual(afterToday.items.map(i => i.leadId).sort((a, b) => a - b), [1, 2, 3])
  } finally {
    await f.close()
  }
})

test('[Codex 2 & 6] PGlite: retorno legado descartado mantém chave antiga (não reabre alerta) e leitura usa coluna direta sem to_jsonb', async () => {
  const pendingSrc = readFileSync(new URL('../src/lib/sac-pending-rules.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(pendingSrc, /to_jsonb\(recovery_leads\)/, 'não deve serializar a linha inteira de recovery_leads')

  const f = await createSacTestDatabase([
    schema.companies,
    schema.settings,
    schema.companyMembers,
    schema.recoveryLeads,
    schema.sacPendingItems,
    schema.sacRuleStates,
    schema.sacAuditEvents,
  ])

  try {
    await f.db.insert(schema.companies).values({
      id: 1,
      name: 'Empresa Teste',
      slug: 'empresa-teste',
      stackAuthUserId: 'owner-teste',
    })
    await f.db.insert(schema.settings).values({ companyId: 1 })
    const legacyDue = new Date('2026-12-12T15:00:00.000Z')
    await f.db.insert(schema.recoveryLeads).values({
      id: 10,
      companyId: 1,
      phone: '5511999990010',
      name: 'Lead Legado Descartado',
      eventType: 'atendimento',
      sacCaseState: 'aguardando_retorno',
      sacCaseEpisode: 1,
      followUpDate: legacyDue,
      followUpHasTime: false,
    })
    // Simula estado pré-deploy: chave antiga sem sufixo :d e alerta já descartado pelo atendente
    await f.db.insert(schema.sacRuleStates).values({
      companyId: 1,
      leadId: 10,
      ruleType: 'retorno_vencido',
      active: true,
      fingerprint: `1:${legacyDue.toISOString()}`,
      occurrenceNumber: 1,
      updatedAt: new Date('2026-12-12T16:00:00.000Z'),
    })
    await f.db.insert(schema.sacPendingItems).values({
      companyId: 1,
      leadId: 10,
      ruleType: 'retorno_vencido',
      sourceKey: 'episode:1',
      reason: 'Retorno agendado para 2026-12-12 está vencido.',
      dueAt: legacyDue,
      state: 'descartado',
      createdAt: new Date('2026-12-12T16:00:00.000Z'),
      resolvedAt: new Date('2026-12-12T17:00:00.000Z'),
    })

    const store = createSacPendingRuleStore(f.db)
    const evalResult = await evaluateSacPendingRules({ companyId: 1, now: NOW }, store)
    assert.equal(evalResult.retornosVencidosCriados, 0, 'retorno legado já descartado NÃO pode gerar segundo alerta')

    const items = await f.db
      .select()
      .from(schema.sacPendingItems)
      .where(eq(schema.sacPendingItems.leadId, 10))
    assert.equal(items.length, 1)
    assert.equal(items[0].state, 'descartado')
  } finally {
    await f.close()
  }
})

test('[Codex 1] PGlite: contextVersionBumpOnLeadChange sobe context_version atomicamente em Cargo/retorno e barra gravação desatualizada', async () => {
  const f = await createSacTestDatabase([schema.companies, schema.recoveryLeads])
  try {
    await f.db.insert(schema.companies).values({
      id: 1,
      name: 'Empresa Teste',
      slug: 'empresa-teste',
      stackAuthUserId: 'owner-teste',
    })
    await f.db.insert(schema.recoveryLeads).values({
      id: 20,
      companyId: 1,
      phone: '5511999990020',
      name: 'Lead Concorrência',
      jobTitle: 'Analista',
      eventType: 'atendimento',
      followUpDate: new Date('2026-12-15T15:00:00.000Z'),
      followUpHasTime: false,
      contextVersion: 1,
    })

    const openedVersion = 1

    // 1. Alterar Cargo sobe context_version para 2
    const [afterJob] = await f.db
      .update(schema.recoveryLeads)
      .set({
        jobTitle: 'Diretor Comercial',
        contextVersion: contextVersionBumpOnLeadChange({ jobTitle: 'Diretor Comercial' }),
      })
      .where(eq(schema.recoveryLeads.id, 20))
      .returning()
    assert.equal(afterJob.contextVersion, 2)

    // 2. Reenviar o mesmo Cargo NÃO sobe a versão
    const [afterSameJob] = await f.db
      .update(schema.recoveryLeads)
      .set({
        jobTitle: 'Diretor Comercial',
        contextVersion: contextVersionBumpOnLeadChange({ jobTitle: 'Diretor Comercial' }),
      })
      .where(eq(schema.recoveryLeads.id, 20))
      .returning()
    assert.equal(afterSameJob.contextVersion, 2)

    // 3. Alterar horário do retorno sobe context_version para 3
    const nextDue = new Date('2026-12-15T17:30:00.000Z')
    const [afterFollowUp] = await f.db
      .update(schema.recoveryLeads)
      .set({
        followUpDate: nextDue,
        followUpHasTime: true,
        contextVersion: contextVersionBumpOnLeadChange({ followUpDate: nextDue, followUpHasTime: true }),
      })
      .where(eq(schema.recoveryLeads.id, 20))
      .returning()
    assert.equal(afterFollowUp.contextVersion, 3)

    // 4. Card aberto com versão antiga (1) falha no CAS (0 linhas atualizadas -> 409)
    const staleUpdate = await f.db
      .update(schema.recoveryLeads)
      .set({ jobTitle: 'Sobrescrita Velha', contextVersion: sql`coalesce(${schema.recoveryLeads.contextVersion}, 1) + 1` })
      .where(and(
        eq(schema.recoveryLeads.id, 20),
        sql`coalesce(${schema.recoveryLeads.contextVersion}, 1) = ${openedVersion}`,
      ))
      .returning()
    assert.equal(staleUpdate.length, 0, 'card aberto antes deve ser rejeitado (409)')

    const [finalRow] = await f.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, 20))
    assert.equal(finalRow.jobTitle, 'Diretor Comercial')
    assert.equal(finalRow.followUpHasTime, true)
  } finally {
    await f.close()
  }
})

test('[Codex R2-1] PGlite: espelho do CRM substituindo retorno com hora por data legada zera follow_up_has_time, sobe versão e não marca atraso falso', async () => {
  const f = await createSacTestDatabase([
    schema.companies,
    schema.settings,
    schema.companyMembers,
    schema.recoveryLeads,
    schema.sacPendingItems,
    schema.sacRuleStates,
    schema.sacAuditEvents,
  ])
  try {
    await f.db.insert(schema.companies).values({
      id: 1,
      name: 'Empresa Teste',
      slug: 'empresa-teste',
      stackAuthUserId: 'owner-teste',
    })
    await f.db.insert(schema.settings).values({ companyId: 1 })
    await f.db.insert(schema.companyMembers).values({
      id: 10,
      companyId: 1,
      stackAuthUserId: 'operador-teste',
      email: 'teste@exemplo.invalid',
      name: 'Maria Operadora',
      role: 'membro',
      status: 'ativo',
    })
    await f.db.insert(schema.recoveryLeads).values({
      id: 30,
      companyId: 1,
      phone: '5511999990030',
      name: 'Lead Espelho CRM',
      eventType: 'atendimento',
      pipelineStage: 'agendado',
      status: 'in_progress',
      sacCaseState: 'aguardando_retorno',
      humanOwnerMemberId: 10,
      followUpDate: new Date('2026-12-13T19:00:00.000Z'), // 16:00 BRT
      followUpHasTime: true,
      contextVersion: 1,
    })

    // Espelho do CRM traz data legada do mesmo dia (12:00 BRT = 15:00Z, sem indicador de horário)
    const mirrorParsed = parseMirrorFollowUpDate('2026-12-13', { followUpHasTime: true })
    assert.equal(mirrorParsed.hasTime, false)

    const [updated] = await f.db
      .update(schema.recoveryLeads)
      .set({
        pipelineStage: 'agendado',
        status: 'in_progress',
        followUpDate: mirrorParsed.date,
        followUpHasTime: mirrorParsed.hasTime,
        followUpNote: 'Atualizado pelo espelho',
        contextVersion: contextVersionBumpOnLeadChange({
          pipelineStage: 'agendado',
          status: 'in_progress',
          followUpDate: mirrorParsed.date,
          followUpHasTime: mirrorParsed.hasTime,
          followUpNote: 'Atualizado pelo espelho',
        }),
      })
      .where(eq(schema.recoveryLeads.id, 30))
      .returning()

    assert.equal(updated.followUpHasTime, false, 'follow_up_has_time deve ser gravado junto como false')
    assert.equal(updated.contextVersion, 2, 'context_version deve subir atomicamente ao trocar retorno')

    // Às 15:00 BRT do mesmo dia, NÃO deve marcar atraso falso nem criar pendência retorno_vencido
    const store = createSacPendingRuleStore(f.db)
    const evalResult = await evaluateSacPendingRules({ companyId: 1, now: NOW }, store)
    assert.equal(evalResult.retornosVencidosCriados, 0)

    const attention = await loadSacAttention(
      { companyId: 1, userId: 'operador-teste', view: 'overdue', page: 1, pageSize: 25, now: NOW },
      f.db,
    )
    assert.equal(attention.items.length, 0)
    assert.equal(attention.counts.today, 1)
  } finally {
    await f.close()
  }
})

test('[Codex R3-1] PGlite: espelho do CRM devolvendo o mesmo instante preserva follow_up_has_time=true e mantém retorno vencido em Vencidos', async () => {
  const f = await createSacTestDatabase([
    schema.companies,
    schema.settings,
    schema.companyMembers,
    schema.recoveryLeads,
    schema.sacPendingItems,
    schema.sacRuleStates,
    schema.sacAuditEvents,
  ])
  try {
    await f.db.insert(schema.companies).values({
      id: 1,
      name: 'Empresa Teste',
      slug: 'empresa-teste',
      stackAuthUserId: 'owner-teste',
    })
    await f.db.insert(schema.settings).values({ companyId: 1 })
    await f.db.insert(schema.companyMembers).values({
      id: 10,
      companyId: 1,
      stackAuthUserId: 'operador-teste',
      email: 'teste@exemplo.invalid',
      name: 'Maria Operadora',
      role: 'membro',
      status: 'ativo',
    })
    const overdueAt = new Date('2026-12-13T17:00:00.000Z') // 14:00 BRT (vencido às 15:00 BRT)
    await f.db.insert(schema.recoveryLeads).values({
      id: 31,
      companyId: 1,
      phone: '5511999990031',
      name: 'Lead Horário Confirmado',
      eventType: 'atendimento',
      pipelineStage: 'agendado',
      status: 'in_progress',
      sacCaseState: 'aguardando_retorno',
      humanOwnerMemberId: 10,
      followUpDate: overdueAt,
      followUpHasTime: true,
      contextVersion: 2,
    })

    // Espelho devolve o MESMO instante já gravado
    const mirrorParsed = parseMirrorFollowUpDate('2026-12-13T17:00:00Z', {
      followUpDate: overdueAt,
      followUpHasTime: true,
    })
    assert.equal(mirrorParsed.hasTime, true)

    const [afterMirror] = await f.db
      .update(schema.recoveryLeads)
      .set({
        pipelineStage: 'agendado',
        status: 'in_progress',
        followUpDate: mirrorParsed.date,
        followUpHasTime: mirrorParsed.hasTime,
        contextVersion: contextVersionBumpOnLeadChange({
          pipelineStage: 'agendado',
          status: 'in_progress',
          followUpDate: mirrorParsed.date,
          followUpHasTime: mirrorParsed.hasTime,
        }),
      })
      .where(eq(schema.recoveryLeads.id, 31))
      .returning()

    assert.equal(afterMirror.followUpHasTime, true)
    assert.equal(afterMirror.contextVersion, 2, 'mesmo instante não deve subir contextVersion')

    const overdueView = await loadSacAttention(
      { companyId: 1, userId: 'operador-teste', view: 'overdue', page: 1, pageSize: 25, now: NOW },
      f.db,
    )
    assert.deepEqual(overdueView.items.map(i => i.leadId), [31], 'retorno vencido não pode voltar para Hoje')
  } finally {
    await f.close()
  }
})

test('[Codex R4] PGlite: salvar 16h30 no SAC sobrevive à rodada seguinte do espelho (Dr. Lucas e Gramado) quando CRM continua com 14h', async () => {
  const f = await createSacTestDatabase([schema.companies, schema.recoveryLeads])
  try {
    await f.db.insert(schema.companies).values([
      { id: 1, name: 'Dr. Lucas', slug: 'drlucas', stackAuthUserId: 'owner-1' },
      { id: 2, name: 'Gramado Plaza', slug: 'gramado-plaza', stackAuthUserId: 'owner-2' },
    ])
    await f.db.insert(schema.recoveryLeads).values([
      {
        id: 41, companyId: 1, phone: '5511999990041', name: 'Paciente Lucas',
        eventType: 'atendimento', rawPayload: { channel: 'whatsapp' }, contextVersion: 1,
      },
      {
        id: 42, companyId: 2, phone: '5511999990042', name: 'Hóspede Gramado',
        eventType: 'atendimento', rawPayload: { channel: 'whatsapp' }, contextVersion: 1,
      },
    ])

    const applyMirrorStep = async (leadId: number, crmDate: string, crmNote: string) => {
      const [row] = await f.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
      const res = resolveMirrorFollowUpUpdate(
        { follow_up_date: crmDate, follow_up_note: crmNote },
        row,
      )
      const patch: Record<string, unknown> = {
        formData: { _nativeCrmMirror: res.mirrorSnapshot },
      }
      if (res.applyFollowUpDate) {
        patch.followUpDate = res.followUpDate
        patch.followUpHasTime = res.followUpHasTime
      }
      if (res.applyFollowUpNote) {
        patch.followUpNote = res.followUpNote
      }
      const bump = contextVersionBumpOnLeadChange(patch)
      if (bump) patch.contextVersion = bump
      await f.db.update(schema.recoveryLeads).set(patch).where(eq(schema.recoveryLeads.id, leadId))
    }

    for (const leadId of [41, 42]) {
      // 1. Rodada 1 do espelho: CRM envia 14h (17:00Z)
      await applyMirrorStep(leadId, '2026-12-13T17:00:00Z', 'CRM 14h')

      // 2. SAC agenda 16h30 (19:30Z, hasTime=true)
      const sac1630 = parseFollowUpDateTime('2026-12-13T16:30')
      await f.db.update(schema.recoveryLeads).set({
        followUpDate: sac1630.date,
        followUpHasTime: sac1630.hasTime,
        followUpNote: 'Agendado no SAC 16h30',
        contextVersion: contextVersionBumpOnLeadChange({
          followUpDate: sac1630.date,
          followUpHasTime: sac1630.hasTime,
          followUpNote: 'Agendado no SAC 16h30',
        }),
      }).where(eq(schema.recoveryLeads.id, leadId))

      const [beforeRound2] = await f.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
      const versionBeforeRound2 = beforeRound2.contextVersion

      // 3. Rodada 2 do espelho: CRM nativo continua com 14h -> SAC 16h30 e hasTime=true sobrevivem!
      await applyMirrorStep(leadId, '2026-12-13T17:00:00Z', 'CRM 14h')
      const [afterRound2] = await f.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
      assert.equal(afterRound2.followUpDate?.toISOString(), '2026-12-13T19:30:00.000Z')
      assert.equal(afterRound2.followUpHasTime, true)
      assert.equal(afterRound2.followUpNote, 'Agendado no SAC 16h30')
      assert.equal(afterRound2.contextVersion, versionBeforeRound2)
      assert.equal((afterRound2.rawPayload as { channel?: string })?.channel, 'whatsapp', 'não apaga outras chaves do rawPayload')

      // 4. Rodada 3: CRM realmente altera para 15/12 -> espelho aplica e sobe versão
      await applyMirrorStep(leadId, '2026-12-15', 'Remarcado no CRM')
      const [afterRound3] = await f.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
      assert.equal(afterRound3.followUpDate?.toISOString(), '2026-12-15T15:00:00.000Z')
      assert.equal(afterRound3.followUpHasTime, false)
      assert.equal(afterRound3.followUpNote, 'Remarcado no CRM')
      assert.equal(afterRound3.contextVersion, (versionBeforeRound2 ?? 1) + 1)
    }
  } finally {
    await f.close()
  }
})

test('[Codex R5-1] PGlite: 1º cron sem _nativeCrmMirror grava referência do CRM e preserva 16h30 salvo antes no SAC (Dr. Lucas e Gramado)', async () => {
  const f = await createSacTestDatabase([schema.companies, schema.recoveryLeads])
  try {
    await f.db.insert(schema.companies).values([
      { id: 1, name: 'Dr. Lucas', slug: 'drlucas', stackAuthUserId: 'owner-1' },
      { id: 2, name: 'Gramado Plaza', slug: 'gramado-plaza', stackAuthUserId: 'owner-2' },
    ])
    const sac1630 = parseFollowUpDateTime('2026-12-13T16:30')
    await f.db.insert(schema.recoveryLeads).values([
      {
        id: 51,
        companyId: 1,
        phone: '5511999990051',
        name: 'Paciente Lucas Primeiro Cron',
        eventType: 'atendimento',
        followUpDate: sac1630.date,
        followUpHasTime: true,
        followUpNote: 'Agendado no SAC antes do 1º cron',
        rawPayload: { channel: 'whatsapp' },
        contextVersion: 2,
      },
      {
        id: 52,
        companyId: 2,
        phone: '5511999990052',
        name: 'Hóspede Gramado Primeiro Cron',
        eventType: 'atendimento',
        followUpDate: sac1630.date,
        followUpHasTime: true,
        followUpNote: 'Agendado no SAC antes do 1º cron',
        rawPayload: { channel: 'whatsapp' },
        contextVersion: 2,
      },
    ])

    const applyMirrorStep = async (leadId: number, crmDate: string, crmNote: string) => {
      const [row] = await f.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
      const res = resolveMirrorFollowUpUpdate(
        { follow_up_date: crmDate, follow_up_note: crmNote },
        row,
      )
      const patch: Record<string, unknown> = {}
      if (res.mirrorSnapshotChanged) {
        patch.formData = { _nativeCrmMirror: res.mirrorSnapshot }
      }
      if (res.applyFollowUpDate) {
        patch.followUpDate = res.followUpDate
        patch.followUpHasTime = res.followUpHasTime
      }
      if (res.applyFollowUpNote) {
        patch.followUpNote = res.followUpNote
      }
      const bump = contextVersionBumpOnLeadChange(patch)
      if (bump) patch.contextVersion = bump
      if (Object.keys(patch).length > 0) {
        await f.db.update(schema.recoveryLeads).set(patch).where(eq(schema.recoveryLeads.id, leadId))
      }
    }

    for (const leadId of [51, 52]) {
      // 1º cron (sem _nativeCrmMirror): CRM tem 14h -> grava referência 14h, mas preserva 16h30 e hasTime=true do SAC
      await applyMirrorStep(leadId, '2026-12-13T17:00:00Z', 'CRM 14h')
      const [afterFirst] = await f.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
      assert.equal(afterFirst.followUpDate?.toISOString(), '2026-12-13T19:30:00.000Z')
      assert.equal(afterFirst.followUpHasTime, true)
      assert.equal(afterFirst.followUpNote, 'Agendado no SAC antes do 1º cron')
      assert.equal(afterFirst.contextVersion, 2)
      assert.deepEqual(afterFirst.formData?._nativeCrmMirror, {
        followUpDate: '2026-12-13T17:00:00.000Z',
        followUpNote: 'CRM 14h',
        followUpHasTime: null,
      })
      assert.equal((afterFirst.rawPayload as Record<string, unknown>)?.channel, 'whatsapp')

      // 2º cron (CRM ainda 14h): continua preservando 16h30
      await applyMirrorStep(leadId, '2026-12-13T17:00:00Z', 'CRM 14h')
      const [afterSecond] = await f.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
      assert.equal(afterSecond.followUpDate?.toISOString(), '2026-12-13T19:30:00.000Z')
      assert.equal(afterSecond.followUpHasTime, true)
      assert.equal(afterSecond.contextVersion, 2)

      // 3º cron (CRM muda para 15/12): aplica nova data e sobe contextVersion
      await applyMirrorStep(leadId, '2026-12-15', 'Remarcado no CRM')
      const [afterThird] = await f.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
      assert.equal(afterThird.followUpDate?.toISOString(), '2026-12-15T15:00:00.000Z')
      assert.equal(afterThird.followUpHasTime, false)
      assert.equal(afterThird.contextVersion, 3)
    }
  } finally {
    await f.close()
  }
})

test('[Codex R5-2] PGlite: atualizar Cargo em telefone existente sobe context_version no mesmo UPDATE e bloqueia card antigo; ausência de Cargo omite coluna', async () => {
  const f = await createSacTestDatabase([schema.companies, schema.recoveryLeads])
  try {
    await f.db.insert(schema.companies).values({
      id: 1,
      name: 'Empresa Teste',
      slug: 'empresa-teste',
      stackAuthUserId: 'owner-1',
    })
    await f.db.insert(schema.recoveryLeads).values({
      id: 61,
      companyId: 1,
      phone: '5511999990061',
      name: 'Contato Teste',
      jobTitle: 'Analista',
      contextVersion: 1,
      platform: 'sac',
      eventType: 'atendimento',
    })

    // 1. Reenvio com Cargo ausente: omite jobTitle (não sobrescreve alteração concorrente nem sobe versão)
    const absentPatch = buildExistingLeadJobTitleUpdate(undefined, null)
    assert.deepEqual(absentPatch, {})
    await f.db.update(schema.recoveryLeads)
      .set({ name: 'Contato Atualizado', ...absentPatch })
      .where(eq(schema.recoveryLeads.id, 61))
    const [afterAbsent] = await f.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, 61))
    assert.equal(afterAbsent.jobTitle, 'Analista')
    assert.equal(afterAbsent.contextVersion, 1)

    // 2. Cadastro do mesmo telefone com novo Cargo 'Diretora': grava Cargo e sobe versão 1 -> 2 no mesmo UPDATE
    const cargoPatch = buildExistingLeadJobTitleUpdate('Diretora', 'Diretora')
    await f.db.update(schema.recoveryLeads)
      .set({ ...cargoPatch, updatedAt: new Date() })
      .where(eq(schema.recoveryLeads.id, 61))
    const [afterCargo] = await f.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, 61))
    assert.equal(afterCargo.jobTitle, 'Diretora')
    assert.equal(afterCargo.contextVersion, 2)

    // 3. Card antigo do Kanban tentando gravar 'Gerente' com expectedContextVersion=1 falha (0 linhas atualizadas -> 409)
    const staleUpdate = await f.db.update(schema.recoveryLeads)
      .set({ jobTitle: 'Gerente', contextVersion: sql`coalesce(${schema.recoveryLeads.contextVersion}, 1) + 1` })
      .where(sql`${schema.recoveryLeads.id} = 61 and ${schema.recoveryLeads.contextVersion} = 1`)
      .returning()
    assert.equal(staleUpdate.length, 0, 'card desatualizado com v1 não pode sobrescrever Diretora')

    const [finalRow] = await f.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, 61))
    assert.equal(finalRow.jobTitle, 'Diretora')
    assert.equal(finalRow.contextVersion, 2)
  } finally {
    await f.close()
  }
})

test('[Codex R6] PGlite corrida: retorno 16h30 salvo DURANTE o 1º cron não é sobrescrito por 14h (Dr. Lucas e Gramado)', async () => {
  const f = await createSacTestDatabase([schema.companies, schema.recoveryLeads])
  try {
    await f.db.insert(schema.companies).values([
      { id: 1, name: 'Dr. Lucas', slug: 'drlucas', stackAuthUserId: 'owner-1' },
      { id: 2, name: 'Gramado Plaza', slug: 'gramado-plaza', stackAuthUserId: 'owner-2' },
    ])
    await f.db.insert(schema.recoveryLeads).values([
      {
        id: 71, companyId: 1, phone: '5511999990071', name: 'Corrida Lucas',
        eventType: 'atendimento', pipelineStage: 'agendado', status: 'in_progress',
        rawPayload: { channel: 'whatsapp' }, contextVersion: 1,
      },
      {
        id: 72, companyId: 2, phone: '5511999990072', name: 'Corrida Gramado',
        eventType: 'atendimento', pipelineStage: 'agendado', status: 'in_progress',
        rawPayload: { channel: 'whatsapp' }, contextVersion: 1,
      },
    ])

    const readOpRow = async (leadId: number) => {
      const [row] = await f.db.select().from(schema.recoveryLeads).where(eq(schema.recoveryLeads.id, leadId))
      if (!row) return null
      return {
        status: row.status,
        pipelineStage: row.pipelineStage,
        followUpDate: row.followUpDate,
        followUpHasTime: Boolean(row.followUpHasTime),
        followUpNote: row.followUpNote,
        rawPayload: row.rawPayload,
        formData: row.formData,
        contextVersion: row.contextVersion ?? 1,
      }
    }

    for (const leadId of [71, 72]) {
      // 1. Leitura inicial do cron (v1, sem retorno, sem _nativeCrmMirror)
      const initialSnapshot = await readOpRow(leadId)
      assert.ok(initialSnapshot)
      assert.equal(initialSnapshot.contextVersion, 1)

      // 2. DURANTE a execução do cron, atendente salva 16h30 (hasTime=true) via PATCH -> v2
      const sac1630 = parseFollowUpDateTime('2026-12-13T16:30')
      await f.db.update(schema.recoveryLeads).set({
        followUpDate: sac1630.date,
        followUpHasTime: true,
        followUpNote: 'Agendado 16h30 durante o cron',
        contextVersion: contextVersionBumpOnLeadChange({
          followUpDate: sac1630.date,
          followUpHasTime: true,
          followUpNote: 'Agendado 16h30 durante o cron',
        }),
      }).where(eq(schema.recoveryLeads.id, leadId))

      // 3. Cron tenta aplicar CRM 14h usando snapshot inicial (v1) com UPDATE condicionado a context_version
      const result = await applyMirrorLeadUpdateWithVersionRetry({
        initial: initialSnapshot,
        reload: () => readOpRow(leadId),
        attemptUpdate: async (current) => {
          const mirror = resolveMirrorFollowUpUpdate(
            { follow_up_date: '2026-12-13T17:00:00Z', follow_up_note: 'CRM 14h' },
            current,
          )
          const bumpInput = {
            pipelineStage: 'agendado',
            status: 'in_progress',
            ...(mirror.applyFollowUpDate
              ? { followUpDate: mirror.followUpDate, followUpHasTime: mirror.followUpHasTime }
              : {}),
            ...(mirror.applyFollowUpNote ? { followUpNote: mirror.followUpNote } : {}),
          }
          const [updated] = await f.db
            .update(schema.recoveryLeads)
            .set({
              ...bumpInput,
              ...(mirror.mirrorSnapshotChanged
                ? {
                  formData: { _nativeCrmMirror: mirror.mirrorSnapshot },
                }
                : {}),
              contextVersion: contextVersionBumpOnLeadChange(bumpInput),
            })
            .where(sql`${schema.recoveryLeads.id} = ${leadId} and coalesce(${schema.recoveryLeads.contextVersion}, 1) = ${current.contextVersion}`)
            .returning()
          if (!updated) return { updated: null }
          return {
            updated: {
              status: updated.status,
              pipelineStage: updated.pipelineStage,
              followUpDate: updated.followUpDate,
              followUpHasTime: Boolean(updated.followUpHasTime),
              followUpNote: updated.followUpNote,
              rawPayload: updated.rawPayload,
              formData: updated.formData,
              contextVersion: updated.contextVersion ?? 1,
            },
          }
        },
      })

      assert.equal(result.applied, true)
      const finalRow = await readOpRow(leadId)
      assert.equal(finalRow?.followUpDate?.toISOString(), '2026-12-13T19:30:00.000Z', '16h30 salvo durante o cron deve sobreviver')
      assert.equal(finalRow?.followUpHasTime, true, 'indicador de horário deve sobreviver')
      assert.equal(finalRow?.followUpNote, 'Agendado 16h30 durante o cron')
      assert.equal(finalRow?.contextVersion, 2)
      assert.deepEqual(finalRow?.formData?._nativeCrmMirror, {
        followUpDate: '2026-12-13T17:00:00.000Z',
        followUpNote: 'CRM 14h',
        followUpHasTime: null,
      })
    }
  } finally {
    await f.close()
  }
})
