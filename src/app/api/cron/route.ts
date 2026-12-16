export const dynamic = 'force-dynamic'
export const maxDuration = 60

import { NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'crypto'
import { drizzle as postgresDrizzle } from 'drizzle-orm/postgres-js'
import { db } from '@/lib/db'
import * as schema from '@/lib/db/schema'
import { agendaBlockedDates, companies, massDispatchBatches, massDispatchPhoneCooldowns, messageJobs, nativeAvailabilitySchedules, recoveryLeads, sequenceMessages, settings, whatsappMessages } from '@/lib/db/schema'
import { eq, lte, and, gt, desc, asc, inArray, or, sql } from 'drizzle-orm'
import { sendWhatsAppMessage } from '@/lib/whatsapp'
import { markLeadContacted } from '@/lib/leads'
import { isOptOutPause } from '@/lib/message-job-class'
import { MAX_JOBS_PER_RUN, checkMetaWindowForJob, calculateDispatchSpacingMs } from '@/lib/message-jobs-policy'
import { executeAndRecordDispatch, type DispatchOutcome, type MessageSnapshot } from '@/lib/mass-dispatch'
import { releaseCronDispatchLock, tryAcquireCronDispatchLock } from '@/lib/cron-advisory-lock'
import { evaluateDispatchWindow, firstDueJobPerLead, retryAtAfterPreviousFollowupStep, selectFollowupDispatchSchedule, shouldApplyFollowupDispatchWindow } from '@/lib/followup-dispatch-policy'
import { isNativeAvailabilityCompany, normalizeAvailabilitySchedule } from '@/lib/agenda-schedule'
import { shouldSyncHermesAgenda } from '@/lib/hermes-control-panel'
import { evaluateSacPendingRules } from '@/lib/sac-pending-rules'
import { recordPixFollowupSent } from '@/lib/pix-followup'
import { isApprovedUtilityPixTemplate, isRealPendingPix, PIX_FOLLOWUP_JOB_TYPE } from '@/lib/pix-followup-policy'
import { ISABELA_APPROVED_TEMPLATE_NAMES, isConsentExemptKiwifyEventJob, isIsabelaJobType } from '@/lib/recovery-sequence-policy'
import { evaluateIsabelaForwardOnlyEvent } from '@/lib/isabela-forward-only-policy'
import { hasApprovedPurchaseForOrder } from '@/lib/order-paid-check'
import { AUTOMATION_JOB_TYPE, MAX_AUTOMATION_JOBS_PER_RUN } from '@/lib/automations/constants'
import { applyAutomationDecision, evaluateAutomationJob, raiseSafeAutomationError, recordAutomationSent } from '@/lib/automations/dispatch'
import { finalizeEnrollmentIfDone } from '@/lib/automations/enroll'
import { reconcileGraphEnrollments } from '@/lib/automations/graph-engine'
import { formatDateSaoPaulo, isabelaFirstName, isabelaOrderReference } from '@/lib/isabela-template-values'
import { hasDocumentHeader, renderMetaTemplate, renderMetaTemplateBody, templateHeaderDocument as snapshotTemplateHeaderDocument } from '@/lib/meta-template-utils'

const DEFAULT_PROCESSING_LEASE_TIMEOUT_MS = 5 * 60_000
export const ISABELLA_QUIZ_AUTHORIZED_EXCEPTION_JOB_TYPE = 'isabella_quiz_authorized_exception'

function isAuthorizedQuizExceptionJob(job: { jobType?: string | null }): boolean {
  return job.jobType === ISABELLA_QUIZ_AUTHORIZED_EXCEPTION_JOB_TYPE
}

function processingLeaseTimeoutMs(): number {
  const configured = Number.parseInt(process.env.MASS_DISPATCH_PROCESSING_LEASE_TIMEOUT_MS ?? '', 10)
  return Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_PROCESSING_LEASE_TIMEOUT_MS
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function formatCurrency(cents: number | null | undefined): string {
  if (cents == null) return ''
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
}

function formatDate(d: Date | null | undefined): string {
  if (!d) return ''
  return new Date(d).toLocaleDateString('pt-BR')
}

function formatPixExpiry(d: Date | null | undefined): string {
  if (!d) return ''
  return new Date(d).toLocaleString('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    dateStyle: 'short',
    timeStyle: 'short',
  })
}

function interpolate(text: string | null | undefined, lead: {
  name?: string | null
  email?: string | null
  phone?: string | null
  productName?: string | null
  transactionId?: string | null
  cpfCnpj?: string | null
  city?: string | null
  state?: string | null
  productValue?: number | null
  paymentType?: string | null
  installments?: number | null
  boletoCode?: string | null
  boletoUrl?: string | null
  boletoExpiry?: Date | null
  pixCode?: string | null
  pixExpiry?: Date | null
  checkoutUrl?: string | null
  trackingSource?: string | null
  affiliateCode?: string | null
  rawPayload?: unknown
}, isabelaEvent = false): string {
  if (!text) return ''
  const nome = isabelaEvent ? isabelaFirstName(lead.name) : (lead.name ?? 'Cliente')
  const primNome = nome.split(' ')[0]
  return text
    .replace(/\{nome\}/gi, nome)
    .replace(/\{primeiro_nome\}/gi, primNome)
    .replace(/\{email\}/gi, lead.email ?? '')
    .replace(/\{telefone\}/gi, lead.phone ?? '')
    .replace(/\{produto\}/gi, lead.productName ?? '')
    .replace(/\{transacao\}/gi, isabelaEvent ? isabelaOrderReference(lead) : (lead.transactionId ?? ''))
    .replace(/\{cpf\}/gi, lead.cpfCnpj ?? '')
    .replace(/\{cidade\}/gi, lead.city ?? '')
    .replace(/\{estado\}/gi, lead.state ?? '')
    .replace(/\{valor\}/gi, formatCurrency(lead.productValue))
    .replace(/\{parcelas\}/gi, lead.installments?.toString() ?? '1')
    .replace(/\{forma_pagamento\}/gi, lead.paymentType ?? '')
    .replace(/\{boleto_codigo\}/gi, lead.boletoCode ?? '')
    .replace(/\{boleto_url\}/gi, lead.boletoUrl ?? '')
    .replace(/\{boleto_validade\}/gi, isabelaEvent ? formatDateSaoPaulo(lead.boletoExpiry) : formatDate(lead.boletoExpiry))
    .replace(/\{pix_codigo\}/gi, lead.pixCode ?? '')
    .replace(/\{pix_validade\}/gi, formatPixExpiry(lead.pixExpiry))
    .replace(/\{link_checkout\}/gi, lead.checkoutUrl ?? '')
    .replace(/\{afiliado\}/gi, lead.affiliateCode ?? '')
}

function templateSnapshotComponents(snapshot: unknown): unknown[] | null {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null
  const components = (snapshot as { components?: unknown }).components
  return Array.isArray(components) ? components : null
}

function templateSnapshotBodyText(snapshot: unknown): string {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return ''
  const bodyText = (snapshot as { bodyText?: unknown }).bodyText
  return typeof bodyText === 'string' ? bodyText : ''
}

async function recordJobOutcome(jobId: number, result: DispatchOutcome, metaPhoneNumberId?: string | null, transactionExecutor: any = db): Promise<void> {
  if (result.status === 'sent') {
    await db.update(messageJobs).set({
      status: 'sent', sentAt: result.sentAt, externalWamid: result.externalWamid,
      deliveryStatus: 'sent', error: null, processingStartedAt: null,
    }).where(eq(messageJobs.id, jobId))
  } else if (result.status === 'sent_unconfirmed') {
    await db.update(messageJobs).set({
      status: 'sent_unconfirmed', sentAt: result.sentAt, externalWamid: result.externalWamid,
      deliveryStatus: 'accepted_unconfirmed', error: result.error, processingStartedAt: null,
    }).where(eq(messageJobs.id, jobId))
  } else if (result.status === 'rate_limited') {
    await transactionExecutor.transaction(async (tx: any) => {
      await tx.update(messageJobs).set({
        status: 'pending', scheduledFor: result.retryAt, error: result.error,
        retryCount: sql`${messageJobs.retryCount} + 1`, processingStartedAt: null,
      }).where(eq(messageJobs.id, jobId))
      if (metaPhoneNumberId) {
        await tx.insert(massDispatchPhoneCooldowns).values({
          metaPhoneNumberId,
          cooldownUntil: result.retryAt,
          reason: result.error,
          updatedAt: new Date(),
        }).onConflictDoUpdate({
          target: massDispatchPhoneCooldowns.metaPhoneNumberId,
          set: {
            cooldownUntil: result.retryAt,
            reason: result.error,
            updatedAt: new Date(),
          },
        })
      }
    })
  } else {
    await db.update(messageJobs).set({ status: 'failed', error: result.error, processingStartedAt: null }).where(eq(messageJobs.id, jobId))
  }
}

// O Vercel Cron só aciona rota por GET (mesmo padrão de /api/cron/sync-agents).
// Esta rota nasceu só com POST e por isso NUNCA foi ligada a nenhum agendador:
// achado em 23/09/2026, 7 dias de log da Vercel com zero chamadas aqui, contra
// 147 do sync-agents no mesmo período. GET e POST chamam a mesma lógica; POST
// continua existindo para disparo manual/teste com o mesmo CRON_SECRET.
export async function GET(req: NextRequest): Promise<NextResponse> {
  return dispatchPendingJobs(req)
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  return dispatchPendingJobs(req)
}

async function dispatchPendingJobs(req: NextRequest): Promise<NextResponse> {
  const cronSecret = process.env.CRON_SECRET
  if (!cronSecret) {
    return NextResponse.json({ error: 'CRON_SECRET não configurado' }, { status: 500 })
  }

  const auth = req.headers.get('Authorization') ?? ''
  if (!safeEqual(auth, `Bearer ${cronSecret}`)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const searchParams = new URL(req.url).searchParams
  const rawTargetBatchId = searchParams.get('batch_id')
  const targetBatchId = rawTargetBatchId == null ? null : Number(rawTargetBatchId)
  if (targetBatchId !== null && (!Number.isInteger(targetBatchId) || targetBatchId <= 0)) {
    return NextResponse.json({ error: 'batch_id inválido' }, { status: 400 })
  }

  const authorizedQuizExceptionOnly = searchParams.get('authorized_quiz_exception') === 'isabella_batch_35'

  const lockClient = await tryAcquireCronDispatchLock()
  if (!lockClient) {
    return NextResponse.json({ processed: 0, sent: 0, failed: 0, skipped: 'cron_already_running', ...(targetBatchId === null ? {} : { targetBatchId }) })
  }

  try {
    return await runDispatchPendingJobs(lockClient, targetBatchId, authorizedQuizExceptionOnly)
  } finally {
    await releaseCronDispatchLock(lockClient)
  }
}

async function runDispatchPendingJobs(lockClient: any, targetBatchId: number | null = null, authorizedQuizExceptionOnly = false): Promise<NextResponse> {
  // O cliente principal usa neon-http, que não implementa transactions.
  // Este cliente postgres-js é a mesma conexão que mantém o advisory lock,
  // então a seleção e a marcação dos jobs continuam atômicas e serializadas.
  const transactionalDb: any = typeof lockClient === 'function'
    ? postgresDrizzle(lockClient, { schema })
    : db
  const now = new Date()
  const staleProcessingBefore = new Date(now.getTime() - processingLeaseTimeoutMs())
  // Colunas de timestamp tipadas continuam recebendo Date; o SQL cru abaixo
  // usa a string ISO porque o postgres-js não aceita Date nesse bind direto.
  const nowIso = now.toISOString()
  // Ordena por prioridade do lead (desc) para processar cartao_recusado antes de boleto/carrinho
  const pendingJobs: any[] = await transactionalDb.transaction(async (tx: any) => {
    const staleConditions = [
      eq(messageJobs.status, 'processing'),
      lte(messageJobs.processingStartedAt, staleProcessingBefore),
    ]
    if (authorizedQuizExceptionOnly) {
      staleConditions.push(and(eq(messageJobs.jobType, ISABELLA_QUIZ_AUTHORIZED_EXCEPTION_JOB_TYPE), eq(companies.slug, 'isabela-fanini'))!)
    } else if (targetBatchId !== null) staleConditions.push(eq(messageJobs.massDispatchBatchId, targetBatchId))
    const stale = await tx.update(messageJobs).set({
      status: 'failed',
      error: 'Job ficou em processing além do lease; revisão manual necessária para evitar reenvio duplicado',
      processingStartedAt: null,
    }).where(and(...staleConditions)).returning()
    if (stale.length > 0) {
      console.error('[cron] ALERTA: jobs processing órfãos sinalizados para revisão manual', { jobIds: stale.map((row: { id: number }) => row.id) })
    }
    const pendingConditions = [
      eq(messageJobs.status, 'pending'),
      lte(messageJobs.scheduledFor, now),
      sql`NOT EXISTS (
        SELECT 1
        FROM mass_dispatch_phone_cooldowns c
        WHERE c.meta_phone_number_id = ${settings.metaPhoneNumberId}
          AND c.cooldown_until > ${nowIso}
      )`,
      // "Pausar tudo" (company_pause_switches) é só do bot de IA (ordem do dono, 10/12/2026): nenhum job da fila,
      // inclusive o de automação de venda, depende dessa chave. Não reintroduzir filtro de pausa aqui.
    ]
    if (authorizedQuizExceptionOnly) {
      pendingConditions.push(and(eq(messageJobs.jobType, ISABELLA_QUIZ_AUTHORIZED_EXCEPTION_JOB_TYPE), eq(companies.slug, 'isabela-fanini'))!)
    } else if (targetBatchId !== null) pendingConditions.push(eq(messageJobs.massDispatchBatchId, targetBatchId))
    const rows = await tx
      .select({
        job: messageJobs,
        companyId: recoveryLeads.companyId,
        companySlug: companies.slug,
        metaPhoneNumberId: settings.metaPhoneNumberId,
        whatsappProvider: settings.whatsappProvider,
        availabilitySchedule: settings.availabilitySchedule,
        availabilityScheduleManual: settings.availabilityScheduleManual,
        nativeAvailabilitySchedule: nativeAvailabilitySchedules.schedule,
        leadPhone: recoveryLeads.phone,
        leadCreatedAt: recoveryLeads.createdAt,
        leadPriority: recoveryLeads.priority,
        checkBeforeSend: messageJobs.checkBeforeSend,
      })
      .from(messageJobs)
      .innerJoin(recoveryLeads, eq(messageJobs.leadId, recoveryLeads.id))
      .innerJoin(companies, eq(companies.id, recoveryLeads.companyId))
      .innerJoin(settings, eq(settings.companyId, recoveryLeads.companyId))
      .leftJoin(massDispatchBatches, eq(massDispatchBatches.id, messageJobs.massDispatchBatchId))
      .leftJoin(nativeAvailabilitySchedules, eq(nativeAvailabilitySchedules.companyId, recoveryLeads.companyId))
      .where(and(...pendingConditions))
      .orderBy(desc(recoveryLeads.priority), asc(messageJobs.id))
      .limit(MAX_JOBS_PER_RUN)
      .for('update', { of: messageJobs, skipLocked: true })
    const ids = rows.map((row: any) => row.job.id)
    if (ids.length > 0) {
      await tx.update(messageJobs).set({ status: 'processing', processingStartedAt: now }).where(inArray(messageJobs.id, ids))
    }
    return rows
  })

  const backlogEligibleRows = pendingJobs.filter((row: any) => row.job.messageOrder != null && row.job.massDispatchBatchId == null)
  const selection = firstDueJobPerLead(backlogEligibleRows.map((row: any) => ({
    id: row.job.id,
    leadId: row.job.leadId,
    messageOrder: row.job.messageOrder,
  })))
  const deferredBacklogIds = selection.defer.map(job => job.id)
  const deferredBacklogIdSet = new Set(deferredBacklogIds)
  if (deferredBacklogIds.length > 0) {
    await db.update(messageJobs).set({
      status: 'pending',
      error: 'Aguardando envio do passo anterior de follow-up',
      processingStartedAt: null,
    }).where(inArray(messageJobs.id, deferredBacklogIds))
  }
  const runnableJobs = pendingJobs.filter((row: any) => !deferredBacklogIdSet.has(row.job.id))

  // Janela de 24h da Meta: precisa da última mensagem INBOUND de cada lead
  // do batch (sem isso, mensagem livre pra contato frio fora da janela é
  // recusada pela Meta, ou pior, aceita por engano em algum canal). Um único
  // round-trip pro batch inteiro, igual ao padrão de src/app/api/inbox/route.ts.
  const jobLeadIds = [...new Set(runnableJobs.map((p: any) => p.job.leadId).filter((id): id is number => id != null))]
  const jobPhones = [...new Set(runnableJobs.map((p: any) => p.leadPhone).filter((p): p is string => Boolean(p)))]
  const companyIds = [...new Set(runnableJobs.map((p: any) => p.companyId))]

  const inboundMessages = jobLeadIds.length > 0
    ? await db
        .select({ leadId: whatsappMessages.leadId, phone: whatsappMessages.phone, createdAt: whatsappMessages.createdAt })
        .from(whatsappMessages)
        .where(and(
          eq(whatsappMessages.direction, 'inbound'),
          jobPhones.length > 0
            ? or(inArray(whatsappMessages.leadId, jobLeadIds), inArray(whatsappMessages.phone, jobPhones))!
            : inArray(whatsappMessages.leadId, jobLeadIds)
        ))
        .orderBy(desc(whatsappMessages.createdAt))
        .limit(500)
    : []

  const blockedRows = companyIds.length > 0
    ? await db
        .select({ companyId: agendaBlockedDates.companyId, date: agendaBlockedDates.date })
        .from(agendaBlockedDates)
        .where(inArray(agendaBlockedDates.companyId, companyIds))
    : []
  const blockedDatesByCompany = new Map<number, Set<string>>()
  for (const row of blockedRows) {
    const current = blockedDatesByCompany.get(row.companyId) ?? new Set<string>()
    current.add(row.date)
    blockedDatesByCompany.set(row.companyId, current)
  }

  const lastInboundByLead = new Map<number, Date>()
  const lastInboundByPhone = new Map<string, Date>()
  for (const m of inboundMessages) {
    if (m.leadId != null && m.createdAt && !lastInboundByLead.has(m.leadId)) lastInboundByLead.set(m.leadId, m.createdAt)
    if (m.phone && m.createdAt && !lastInboundByPhone.has(m.phone)) lastInboundByPhone.set(m.phone, m.createdAt)
  }

  function lastInboundFor(leadId: number | null | undefined, phone: string | null | undefined): Date | null {
    if (leadId != null && lastInboundByLead.has(leadId)) return lastInboundByLead.get(leadId)!
    if (phone && lastInboundByPhone.has(phone)) return lastInboundByPhone.get(phone)!
    return null
  }

  async function followupSpacingDecision(job: typeof messageJobs.$inferSelect): Promise<{ allowed: true } | { allowed: false; retryAt: Date; reason: string }> {
    if (job.massDispatchBatchId != null || job.messageOrder == null || job.leadId == null || job.messageId == null) {
      return { allowed: true }
    }

    const [currentMessage] = await db
      .select({
        sequenceId: sequenceMessages.sequenceId,
        order: sequenceMessages.order,
        delayMinutes: sequenceMessages.delayMinutes,
      })
      .from(sequenceMessages)
      .where(eq(sequenceMessages.id, job.messageId))
      .limit(1)

    if (!currentMessage || currentMessage.sequenceId == null) return { allowed: true }

    const [previousConfiguredStep] = await db
      .select({
        order: sequenceMessages.order,
        delayMinutes: sequenceMessages.delayMinutes,
      })
      .from(sequenceMessages)
      .where(and(
        eq(sequenceMessages.sequenceId, currentMessage.sequenceId),
        eq(sequenceMessages.isActive, true),
        sql`${sequenceMessages.order} < ${currentMessage.order}`,
      ))
      .orderBy(desc(sequenceMessages.order))
      .limit(1)

    if (!previousConfiguredStep) return { allowed: true }

    const [previousSentJob] = await db
      .select({
        sentAt: messageJobs.sentAt,
        messageId: messageJobs.messageId,
      })
      .from(messageJobs)
      .where(and(
        eq(messageJobs.leadId, job.leadId),
        inArray(messageJobs.status, ['sent', 'sent_unconfirmed']),
        sql`${messageJobs.messageOrder} < ${job.messageOrder}`,
      ))
      .orderBy(desc(messageJobs.messageOrder))
      .limit(1)

    if (!previousSentJob?.sentAt) {
      return {
        allowed: false,
        retryAt: new Date(now.getTime() + 5 * 60_000),
        reason: 'aguardando envio do passo anterior de follow-up',
      }
    }

    const [previousMessage] = previousSentJob.messageId
      ? await db
          .select({ delayMinutes: sequenceMessages.delayMinutes })
          .from(sequenceMessages)
          .where(eq(sequenceMessages.id, previousSentJob.messageId))
          .limit(1)
      : []

    const retryAt = retryAtAfterPreviousFollowupStep({
      previousSentAt: previousSentJob.sentAt,
      previousDelayMinutes: previousMessage?.delayMinutes ?? previousConfiguredStep.delayMinutes,
      currentDelayMinutes: currentMessage.delayMinutes,
      now,
    })

    return retryAt
      ? { allowed: false, retryAt, reason: 'aguardando intervalo entre passos de follow-up' }
      : { allowed: true }
  }

  let sent = 0
  let failed = 0
  let hasDispatchedAny = false
  let automationJobsThisRun = 0
  const cooldownsByPhone = new Map<string, Date>()

  for (const { job, companyId, companySlug, metaPhoneNumberId, whatsappProvider, availabilitySchedule, availabilityScheduleManual, nativeAvailabilitySchedule, leadPhone, leadCreatedAt, checkBeforeSend } of runnableJobs) {
    let providerAccepted = false
    try {
      // O webhook de compra pode cancelar um job depois da seleção do cron.
      // Releitura imediata fecha essa corrida antes de qualquer chamada à Meta.
      const [freshJob] = await db
        .select({ status: messageJobs.status })
        .from(messageJobs)
        .where(eq(messageJobs.id, job.id))
        .limit(1)
      if (freshJob?.status !== 'processing') continue

      const activeCooldown = metaPhoneNumberId ? cooldownsByPhone.get(metaPhoneNumberId) : undefined
      if (activeCooldown && activeCooldown > new Date()) {
        await db.update(messageJobs).set({
          status: 'pending',
          scheduledFor: activeCooldown,
          error: 'Cooldown ativo para este número Meta após 429; job adiado sem nova chamada',
          processingStartedAt: null,
        }).where(eq(messageJobs.id, job.id))
        continue
      }

      // Motor de Automações de venda (fatia 4): o job do motor é decidido e enviado por uma via própria
      // e NUNCA cai no caminho antigo abaixo.
      if (job.jobType === AUTOMATION_JOB_TYPE) {
        if (automationJobsThisRun >= MAX_AUTOMATION_JOBS_PER_RUN) {
          await db.update(messageJobs).set({ status: 'pending', processingStartedAt: null }).where(eq(messageJobs.id, job.id))
          continue
        }
        automationJobsThisRun++
        const decision = await evaluateAutomationJob({
          job, company: { id: companyId, slug: companySlug }, whatsappProvider,
          availabilitySchedule, availabilityScheduleManual, nativeAvailabilitySchedule,
          blockedDates: blockedDatesByCompany.get(companyId) ?? new Set<string>(),
          lastInboundAt: lastInboundFor(job.leadId, leadPhone), now,
        }).catch(raiseSafeAutomationError)
        if (decision.action !== 'send') {
          await applyAutomationDecision(job, decision, now, companyId).catch(raiseSafeAutomationError)
          continue
        }
        if (hasDispatchedAny) {
          const spacingMs = calculateDispatchSpacingMs()
          if (spacingMs > 0) await new Promise(resolve => setTimeout(resolve, spacingMs))
        }
        hasDispatchedAny = true
        const outcome = await executeAndRecordDispatch(
          () => sendWhatsAppMessage(decision.lead.phone, decision.message, companyId),
          result => recordJobOutcome(job.id, result, metaPhoneNumberId, transactionalDb),
          undefined,
          result => recordJobOutcome(job.id, result, metaPhoneNumberId, transactionalDb),
          job.retryCount,
        )
        if (outcome.status === 'rate_limited' && metaPhoneNumberId) cooldownsByPhone.set(metaPhoneNumberId, outcome.retryAt)
        providerAccepted = outcome.status === 'sent' || outcome.status === 'sent_unconfirmed'
        if (providerAccepted) {
          await recordAutomationSent({ job, decision, outcome: outcome as { status: 'sent' | 'sent_unconfirmed'; externalWamid: string | null; sentAt: Date } }).catch(raiseSafeAutomationError)
          sent++
        } else if (outcome.status === 'failed') {
          failed++
          if (job.automationEnrollmentId != null) await finalizeEnrollmentIfDone(job.automationEnrollmentId, now, companyId).catch(raiseSafeAutomationError)
        }
        continue
      }

      // Jobs de template direto em lote carregam o conteúdo no snapshot
      // imutável e, por definição, não têm message_id de sequência.
      const authorizedQuizException = isAuthorizedQuizExceptionJob(job)
      if (!job.leadId || (!job.messageId && !job.upsellContent && job.massDispatchBatchId == null && !authorizedQuizException)) {
        await db.update(messageJobs).set({ status: 'failed', error: 'Missing lead or message', processingStartedAt: null }).where(eq(messageJobs.id, job.id))
        failed++
        continue
      }

      // Verificar se lead já comprou antes de enviar mensagem de recuperação
      if (checkBeforeSend && leadPhone && leadCreatedAt) {
        const [purchased] = await db
          .select({ id: recoveryLeads.id })
          .from(recoveryLeads)
          .where(and(
            eq(recoveryLeads.companyId, companyId),
            eq(recoveryLeads.phone, leadPhone),
            eq(recoveryLeads.eventType, 'compra_aprovada'),
            gt(recoveryLeads.createdAt, leadCreatedAt)
          ))
          .limit(1)

        if (purchased) {
          await db
            .update(messageJobs)
            .set({ status: 'cancelled', processingStartedAt: null })
            .where(and(
              eq(messageJobs.leadId, job.leadId),
              inArray(messageJobs.status, ['pending', 'processing'])
            ))
          // Fase 2: registra qual job/mensagem desencadeou a conversão
          await db
            .update(recoveryLeads)
            .set({
              status: 'converted',
              convertedByJobId: job.id,
              convertedFrom: job.messageOrder != null ? `msg_${job.messageOrder}` : null,
              updatedAt: new Date(),
            })
            .where(eq(recoveryLeads.id, job.leadId))
          continue
        }
      }

      const [lead] = await db.select().from(recoveryLeads).where(eq(recoveryLeads.id, job.leadId))
      if (!lead) {
        await db.update(messageJobs).set({ status: 'failed', error: 'Lead not found', processingStartedAt: null }).where(eq(messageJobs.id, job.id))
        failed++
        continue
      }

      // Um pagamento aprovado pode cancelar um job enquanto este cron já o
      // selecionou. Releia o estado antes do transporte para que a
      // reconciliação vença a seleção anterior.
      const [currentJob] = await db
        .select({ status: messageJobs.status })
        .from(messageJobs)
        .where(eq(messageJobs.id, job.id))
        .limit(1)
      if (currentJob?.status !== 'processing') continue

      // Barreira de defesa do disparo em massa: um opt-out registrado
      // entre a seleção e o envio cancela apenas o job atual e deixa auditoria.
      let quizExceptionAuthorized = false
      if (authorizedQuizException && companySlug === 'isabela-fanini' && job.idempotencyKey) {
        const [authorization] = await db
          .select({ id: schema.sacAuditEvents.id })
          .from(schema.sacAuditEvents)
          .where(and(
            eq(schema.sacAuditEvents.companyId, companyId),
            eq(schema.sacAuditEvents.leadId, lead.id),
            eq(schema.sacAuditEvents.type, 'mass_dispatch_exception_authorized'),
            eq(schema.sacAuditEvents.referenceType, 'quiz_isabella_batch_35_original_job'),
            eq(schema.sacAuditEvents.referenceId, job.idempotencyKey),
          ))
          .limit(1)
        quizExceptionAuthorized = Boolean(authorization)
      }

      const massDispatchOptedOut = job.massDispatchBatchId != null && lead.whatsappConsentStatus === 'opted_out'
      if (massDispatchOptedOut
        || (authorizedQuizException && !quizExceptionAuthorized)) {
        await db.update(messageJobs).set({
          status: 'cancelled',
          error: authorizedQuizException
            ? 'Exceção do Quiz Isabella sem autorização auditada'
            : 'Disparo em massa bloqueado: contato solicitou opt-out de WhatsApp',
          processingStartedAt: null,
        }).where(eq(messageJobs.id, job.id))
        await db.insert(schema.sacAuditEvents).values({
          companyId,
          leadId: lead.id,
          type: authorizedQuizException ? 'mass_dispatch_exception_blocked' : 'mass_dispatch_blocked',
          actorType: 'system',
          actorId: authorizedQuizException ? 'quiz_isabella_exception_gate' : 'mass_dispatch_opt_out_gate',
          actorName: 'SAC disparo em massa',
          referenceType: 'message_job',
          referenceId: String(job.id),
          payload: {
            reason: authorizedQuizException ? 'missing_audited_exception' : 'whatsapp_opted_out',
            consentStatus: lead.whatsappConsentStatus,
          },
        }).catch(() => {})
        continue
      }

      const isabelaEventJob = companySlug === 'isabela-fanini' && isIsabelaJobType(job.jobType)

      // Nada retroativo: mesmo que um replay antigo ou outro handler tenha criado
      // o job, o cron nunca chama a Meta para evento da Isabela anterior ao
      // corte. A data é a de OCORRÊNCIA do evento (approved_date da compra,
      // created_at dos demais), não a de chegada ao SAC; sem data, falha fechada.
      // Só os jobs de evento da Kiwify: o convite do Portal (isabela_portal_after_challenge)
      // nasce da conversa e não é evento de checkout, então não sofre o corte.
      if (isabelaEventJob && isConsentExemptKiwifyEventJob(job.jobType)) {
        const forwardOnlyGate = evaluateIsabelaForwardOnlyEvent(
          companySlug,
          lead.eventType === 'compra_aprovada' ? (lead.approvedDate ?? lead.orderDate) : lead.orderDate,
        )
        if (!forwardOnlyGate.allowed) {
          await db.update(messageJobs).set({
            status: 'cancelled',
            error: `Fluxo da Isabela cancelado: ${forwardOnlyGate.reason}`,
            processingStartedAt: null,
          }).where(eq(messageJobs.id, job.id))
          await db.insert(schema.sacAuditEvents).values({
            companyId,
            leadId: lead.id,
            type: 'isabela_dispatch_blocked',
            actorType: 'system',
            actorId: 'isabela_forward_only_cron',
            actorName: 'SAC Isabela',
            referenceType: 'message_job',
            referenceId: String(job.id),
            payload: { reason: forwardOnlyGate.reason, jobType: job.jobType },
          }).catch(() => {})
          continue
        }
      }

      // Entrega fora de ordem da Kiwify: Pix/boleto/cartão cujo pedido já tem
      // compra aprovada (order_approved chegou antes) nunca cobra quem já pagou.
      if (isabelaEventJob && isConsentExemptKiwifyEventJob(job.jobType) && job.jobType !== 'isabela_purchase_sequence'
        && await hasApprovedPurchaseForOrder(companyId, lead.transactionId)) {
        await db.update(messageJobs).set({
          status: 'cancelled',
          error: 'Pedido já pago (compra_aprovada) antes do envio da cobrança',
          processingStartedAt: null,
        }).where(eq(messageJobs.id, job.id))
        continue
      }

      // REGRA DO GASTÃO: a pausa só decide se o agente automático/IA responde.
      // Jobs do cron são operações de fila (follow-up, campanha, template ou
      // evento) e não podem transformar botPaused em bloqueio. Opt-out é um
      // gate separado de consentimento e continua bloqueando qualquer envio.
      // O transporte do cron é sempre WhatsApp.
      const botBlock = isOptOutPause(lead)
        ? { blocked: true as const, reason: 'lead' as const }
        : { blocked: false as const, reason: null }
      if (botBlock.blocked) {
        // Opt-out cancela toda a fila pendente do contato antes de qualquer
        // nova chamada ao provedor.
        const pendingOfLead = await db
          .select({ id: messageJobs.id, jobType: messageJobs.jobType, massDispatchBatchId: messageJobs.massDispatchBatchId, upsellContent: messageJobs.upsellContent })
          .from(messageJobs)
          .where(and(
            eq(messageJobs.leadId, job.leadId),
            inArray(messageJobs.status, ['pending', 'processing'])
          ))
        const cancelIds = new Set<number>([job.id])
        for (const pending of pendingOfLead) cancelIds.add(pending.id)
        await db
          .update(messageJobs)
          .set({
            status: 'cancelled',
            error: 'Lead com opt-out de WhatsApp antes do envio',
            processingStartedAt: null,
          })
          .where(and(
            inArray(messageJobs.id, [...cancelIds]),
            inArray(messageJobs.status, ['pending', 'processing'])
          ))
        continue
      }

      if (lead.whatsappConsentStatus === 'opted_out') {
        await db
          .update(messageJobs)
          .set({ status: 'cancelled', error: 'Lead com opt-out de WhatsApp antes do envio', processingStartedAt: null })
          .where(and(
            eq(messageJobs.leadId, job.leadId),
            inArray(messageJobs.status, ['pending', 'processing'])
          ))
        continue
      }

      // Sem exigência de aceite (opt-in) de WhatsApp: ordem do Gastão em 04/12/2026
      // ("tira esse opt-in, só deixa o opt-out para quando a pessoa não quiser").
      // Só o opt-out, tratado acima, bloqueia o envio.

      if (job.jobType === PIX_FOLLOWUP_JOB_TYPE) {
        const pixGate = isRealPendingPix(lead, { ignoreSwitchPause: true })
        if (!pixGate.eligible) {
          await db.update(messageJobs).set({
            status: 'cancelled',
            error: `Follow-up Pix cancelado: ${pixGate.reason}`,
            processingStartedAt: null,
          }).where(eq(messageJobs.id, job.id))
          continue
        }
        if ((whatsappProvider ?? 'meta') !== 'meta') {
          await db.update(messageJobs).set({
            status: 'cancelled',
            error: 'Follow-up Pix exige provedor Meta Cloud API',
            processingStartedAt: null,
          }).where(eq(messageJobs.id, job.id))
          continue
        }
      }

      const spacing = await followupSpacingDecision(job)
      if (!spacing.allowed) {
        await db.update(messageJobs).set({
          status: 'pending',
          scheduledFor: spacing.retryAt,
          error: `Adiado: ${spacing.reason}`,
          processingStartedAt: null,
        }).where(eq(messageJobs.id, job.id))
        continue
      }

      if (shouldApplyFollowupDispatchWindow(job)) {
        const storedSchedule = normalizeAvailabilitySchedule(availabilitySchedule)
        const nativeSchedule = normalizeAvailabilitySchedule(nativeAvailabilitySchedule)
        const nativeCompany = isNativeAvailabilityCompany(companySlug)
        const schedule = selectFollowupDispatchSchedule({
          storedSchedule,
          nativeSchedule,
          manualOverride: availabilityScheduleManual,
          manualWriteThroughAvailable: !nativeCompany || shouldSyncHermesAgenda(companySlug),
        })
        const dispatchWindow = evaluateDispatchWindow({
          schedule,
          blockedDates: blockedDatesByCompany.get(companyId) ?? new Set<string>(),
          now,
        })
        if (!dispatchWindow.allowed) {
          await db.update(messageJobs).set({
            status: 'pending',
            scheduledFor: dispatchWindow.retryAt ?? new Date(now.getTime() + 24 * 60 * 60_000),
            error: `Adiado: ${dispatchWindow.reason}`,
            processingStartedAt: null,
          }).where(eq(messageJobs.id, job.id))
          continue
        }
      }

      // Job de upsell: conteúdo direto, sem referência a sequenceMessages
      if (job.upsellContent) {
        if ((whatsappProvider ?? 'meta') === 'meta') {
          const upsellWindow = checkMetaWindowForJob({
            messageType: 'text',
            lastInboundAt: lastInboundFor(job.leadId, leadPhone),
            channel: lead.channel,
            platform: lead.platform,
            phone: lead.phone,
            trackingSource: lead.trackingSource,
            eventType: lead.eventType,
            utmCampaign: lead.utmCampaign,
          })
          if (!upsellWindow.allowed) {
            await db.update(messageJobs).set({
              status: 'failed',
              error: upsellWindow.error,
              processingStartedAt: null,
            }).where(eq(messageJobs.id, job.id))
            failed++
            continue
          }
        }

        if (hasDispatchedAny) {
          const spacingMs = calculateDispatchSpacingMs()
          if (spacingMs > 0) {
            await new Promise(resolve => setTimeout(resolve, spacingMs))
          }
        }
        hasDispatchedAny = true

        const outcome = await executeAndRecordDispatch(
          () => sendWhatsAppMessage(lead.phone, {
            type: 'text',
            content: interpolate(job.upsellContent, lead),
          }, companyId),
          result => recordJobOutcome(job.id, result, metaPhoneNumberId, transactionalDb),
          undefined,
          result => recordJobOutcome(job.id, result, metaPhoneNumberId, transactionalDb),
          job.retryCount,
        )
        if (outcome.status === 'rate_limited' && metaPhoneNumberId) cooldownsByPhone.set(metaPhoneNumberId, outcome.retryAt)
        providerAccepted = outcome.status === 'sent' || outcome.status === 'sent_unconfirmed'
        if (!providerAccepted) {
          if (outcome.status === 'failed') failed++
          continue
        }
        // Mensagem de verdade enviada: se for a primeira, marca a abordagem do lead
        await markLeadContacted(lead.id)
        sent++
        continue
      }

      let message: MessageSnapshot | undefined
      if (job.massDispatchBatchId != null || authorizedQuizException) {
        // Segurança central do disparo em massa: nunca reler o template vivo.
        // Jobs legados sem snapshot falham fechados em vez de enviar conteúdo
        // que o usuário não aprovou no preview.
        message = job.messageSnapshot as MessageSnapshot | undefined
      } else {
        const [liveMessage] = await db.select().from(sequenceMessages).where(eq(sequenceMessages.id, job.messageId!))
        message = liveMessage ? {
          messageType: liveMessage.messageType ?? 'text',
          content: liveMessage.content,
          mediaUrl: liveMessage.mediaUrl,
          caption: liveMessage.caption,
          buttonsJson: liveMessage.buttonsJson,
          templateName: liveMessage.templateName,
          templateLanguage: liveMessage.templateLanguage,
          templateVariablesMap: liveMessage.templateVariablesMap,
        } : undefined
      }

      if (!message) {
        const error = job.massDispatchBatchId != null || authorizedQuizException ? 'Missing immutable message snapshot' : 'Message not found'
        await db.update(messageJobs).set({ status: 'failed', error, processingStartedAt: null }).where(eq(messageJobs.id, job.id))
        failed++
        continue
      }

      if ((job.massDispatchBatchId != null || authorizedQuizException) && (
        message.messageType !== 'template' || !message.templateName?.trim()
      )) {
        await db.update(messageJobs).set({
          status: 'failed',
          error: 'Snapshot de lote inválido: template obrigatório com nome',
          processingStartedAt: null,
        }).where(eq(messageJobs.id, job.id))
        failed++
        continue
      }

      if (companySlug === 'isabela-fanini' && isIsabelaJobType(job.jobType)) {
        const templateName = message.templateName
        const [approvedTemplate] = templateName
          ? await db.select({ name: schema.metaMessageTemplates.name, language: schema.metaMessageTemplates.language, status: schema.metaMessageTemplates.status, category: schema.metaMessageTemplates.category })
            .from(schema.metaMessageTemplates)
            .where(and(
              eq(schema.metaMessageTemplates.companyId, companyId),
              eq(schema.metaMessageTemplates.name, templateName),
              eq(schema.metaMessageTemplates.language, 'pt_BR'),
            )).limit(1)
          : []
        const portalCategoryOk = job.jobType !== 'isabela_portal_after_challenge' || approvedTemplate?.category === 'MARKETING'
        const categoryOk = job.jobType === 'isabela_purchase_sequence'
          ? approvedTemplate?.category === 'UTILITY' || approvedTemplate?.category === 'MARKETING'
          : approvedTemplate?.category === 'UTILITY'
        if (
          message.messageType !== 'template'
          || !templateName
          || !ISABELA_APPROVED_TEMPLATE_NAMES.includes(templateName as typeof ISABELA_APPROVED_TEMPLATE_NAMES[number])
          || (message.templateLanguage ?? 'pt_BR') !== 'pt_BR'
          || approvedTemplate?.status !== 'APPROVED'
          || !portalCategoryOk
          || !categoryOk
        ) {
          await db.update(messageJobs).set({
            status: 'cancelled',
            error: 'Template explícito da Isabela deixou de estar aprovado/configurado antes do envio',
            processingStartedAt: null,
          }).where(eq(messageJobs.id, job.id))
          await db.insert(schema.sacAuditEvents).values({
            companyId,
            leadId: lead.id,
            type: 'isabela_dispatch_blocked',
            actorType: 'system',
            actorId: 'isabela_flow_cron',
            actorName: 'SAC Isabela',
            referenceType: 'message_job',
            referenceId: String(job.id),
            payload: { reason: 'template_not_approved_or_not_explicit', jobType: job.jobType },
          }).catch(() => {})
          continue
        }
      }

      if (authorizedQuizException) {
        const [approvedTemplate] = await db
          .select({ name: schema.metaMessageTemplates.name, language: schema.metaMessageTemplates.language, status: schema.metaMessageTemplates.status, category: schema.metaMessageTemplates.category })
          .from(schema.metaMessageTemplates)
          .where(and(
            eq(schema.metaMessageTemplates.companyId, companyId),
            eq(schema.metaMessageTemplates.name, 'coringa_bela_contexto_atendimento_v2'),
            eq(schema.metaMessageTemplates.language, 'pt_BR'),
          ))
          .limit(1)
        if (
          message.messageType !== 'template'
          || message.templateName !== 'coringa_bela_contexto_atendimento_v2'
          || (message.templateLanguage ?? 'pt_BR') !== 'pt_BR'
          || approvedTemplate?.status !== 'APPROVED'
          || approvedTemplate.category !== 'UTILITY'
        ) {
          await db.update(messageJobs).set({
            status: 'cancelled',
            error: 'Exceção do Quiz Isabella bloqueada: template coringa não está APPROVED/UTILITY',
            processingStartedAt: null,
          }).where(eq(messageJobs.id, job.id))
          await db.insert(schema.sacAuditEvents).values({
            companyId,
            leadId: lead.id,
            type: 'mass_dispatch_exception_blocked',
            actorType: 'system',
            actorId: 'quiz_isabella_template_gate',
            actorName: 'SAC Quiz Isabella',
            referenceType: 'message_job',
            referenceId: String(job.id),
            payload: { reason: 'quiz_template_not_approved_utility', jobType: job.jobType },
          }).catch(() => {})
          continue
        }
      }

      if (job.jobType === PIX_FOLLOWUP_JOB_TYPE) {
        const [pixTemplate] = await db
          .select({ name: schema.metaMessageTemplates.name, language: schema.metaMessageTemplates.language, status: schema.metaMessageTemplates.status, category: schema.metaMessageTemplates.category })
          .from(schema.metaMessageTemplates)
          .where(and(
            eq(schema.metaMessageTemplates.companyId, companyId),
            eq(schema.metaMessageTemplates.name, 'pix_despertar_nao_pago'),
            eq(schema.metaMessageTemplates.language, 'pt_BR'),
          ))
          .limit(1)
        if (!isApprovedUtilityPixTemplate(pixTemplate)) {
          await db.update(messageJobs).set({
            status: 'cancelled',
            error: 'Template Pix deixou de estar APPROVED/UTILITY antes do envio',
            processingStartedAt: null,
          }).where(eq(messageJobs.id, job.id))
          continue
        }
      }

      const msgType = message.messageType ?? 'text'
      const buttons = Array.isArray(message.buttonsJson) ? message.buttonsJson as { id: string; label: string }[] : undefined

      if ((whatsappProvider ?? 'meta') === 'meta') {
        const windowCheck = checkMetaWindowForJob({
          messageType: msgType,
          templateName: message.templateName,
          lastInboundAt: lastInboundFor(job.leadId, leadPhone),
          channel: lead.channel,
          platform: lead.platform,
          phone: lead.phone,
          trackingSource: lead.trackingSource,
          eventType: lead.eventType,
          utmCampaign: lead.utmCampaign,
        })
        if (!windowCheck.allowed) {
          await db.update(messageJobs).set({
            status: 'failed',
            error: windowCheck.error,
            processingStartedAt: null,
          }).where(eq(messageJobs.id, job.id))
          failed++
          continue
        }
      }

      // Fase 1.3: monta variáveis interpoladas para templates Meta
      let templateVariableValues: string[] | undefined
      let templateVariableNames: string[] | undefined
      if (msgType === 'template' && message.templateVariablesMap) {
        const varMap = message.templateVariablesMap as Record<string, string>
        const numericKeys = Object.keys(varMap).filter(key => /^\d+$/.test(key)).sort((a, b) => Number(a) - Number(b))
        if (numericKeys.length > 0) {
          const maxIndex = Math.max(...numericKeys.map(Number), 0)
          templateVariableValues = Array.from({ length: maxIndex }, (_, i) => interpolate(varMap[String(i + 1)] ?? '', lead, isabelaEventJob))
        } else {
          templateVariableNames = Object.keys(varMap)
          templateVariableValues = templateVariableNames.map(name => interpolate(varMap[name], lead, isabelaEventJob))
        }
        const unresolvedTemplateValueIndex = templateVariableValues.findIndex(value => !value.trim() || /\{\{\s*\d+\s*\}\}/.test(value))
        if (unresolvedTemplateValueIndex >= 0) {
          const variableIndex = numericKeys.length > 0 ? unresolvedTemplateValueIndex + 1 : unresolvedTemplateValueIndex
          await db.update(messageJobs).set({
            status: 'failed',
            error: `Variável {{${variableIndex}}} não foi resolvida antes da chamada à Meta`,
            processingStartedAt: null,
          }).where(eq(messageJobs.id, job.id))
          failed++
          continue
        }
      }

      let templateHistoryContent: string | null = null
      let templateHeaderDocument: { link: string; filename: string } | undefined
      if (msgType === 'template') {
        let templateSnapshot = message.templateSnapshot
        const snapshotBatchId = job.massDispatchBatchId ?? (authorizedQuizException ? 35 : null)
        if (!templateSnapshot && snapshotBatchId != null) {
          const [batch] = await db.select({ templateSnapshot: massDispatchBatches.templateSnapshot })
            .from(massDispatchBatches)
            .where(eq(massDispatchBatches.id, snapshotBatchId))
            .limit(1)
          templateSnapshot = batch?.templateSnapshot
        }

        if (hasDocumentHeader(templateSnapshotComponents(templateSnapshot) ?? [])) {
          const document = snapshotTemplateHeaderDocument(templateSnapshot)
          if (!document) {
            await db.update(messageJobs).set({
              status: 'failed',
              error: 'Snapshot de template DOCUMENT sem link e filename do cabeçalho',
              processingStartedAt: null,
            }).where(eq(messageJobs.id, job.id))
            failed++
            continue
          }
          templateHeaderDocument = document
        }

        let rendered = renderMetaTemplate(templateSnapshotComponents(templateSnapshot), templateVariableValues, templateVariableNames)
        if (!rendered.complete && job.massDispatchBatchId == null && !authorizedQuizException && message.templateName) {
          const [approvedTemplate] = await db.select({ components: schema.metaMessageTemplates.components })
            .from(schema.metaMessageTemplates)
            .where(and(
              eq(schema.metaMessageTemplates.companyId, companyId),
              eq(schema.metaMessageTemplates.name, message.templateName),
              eq(schema.metaMessageTemplates.language, message.templateLanguage ?? 'pt_BR'),
              eq(schema.metaMessageTemplates.status, 'APPROVED'),
            ))
            .limit(1)
          rendered = renderMetaTemplate(approvedTemplate?.components, templateVariableValues, templateVariableNames)
        }

        if (rendered.complete) {
          templateHistoryContent = rendered.content
        } else {
          const body = templateSnapshotBodyText(templateSnapshot) || message.content || ''
          templateHistoryContent = renderMetaTemplateBody(interpolate(body, lead, isabelaEventJob), templateVariableValues, templateVariableNames)
          console.warn('[cron] histórico de template gravado só com BODY; componentes completos indisponíveis', {
            jobId: job.id,
            companyId,
            templateName: message.templateName,
          })
        }
      }

      if (hasDispatchedAny) {
        const spacingMs = calculateDispatchSpacingMs()
        if (spacingMs > 0) {
          await new Promise(resolve => setTimeout(resolve, spacingMs))
        }
      }
      hasDispatchedAny = true

      const outcome = await executeAndRecordDispatch(
        () => sendWhatsAppMessage(lead.phone, {
          type: msgType,
          content: interpolate(message.content, lead, isabelaEventJob),
          mediaUrl: message.mediaUrl ?? undefined,
          caption: interpolate(message.caption, lead, isabelaEventJob),
          buttons,
          templateName: message.templateName ?? undefined,
          templateLanguage: message.templateLanguage ?? undefined,
          templateVariableValues,
          templateVariableNames,
          ...(templateHeaderDocument ? { templateHeaderDocument } : {}),
        }, companyId),
        result => recordJobOutcome(job.id, result, metaPhoneNumberId, transactionalDb),
        undefined,
        result => recordJobOutcome(job.id, result, metaPhoneNumberId, transactionalDb),
        job.retryCount,
      )
      if (outcome.status === 'rate_limited' && metaPhoneNumberId) cooldownsByPhone.set(metaPhoneNumberId, outcome.retryAt)
      providerAccepted = outcome.status === 'sent' || outcome.status === 'sent_unconfirmed'
      if (!providerAccepted) {
        if (outcome.status === 'failed') failed++
        continue
      }
      if (msgType === 'template' && templateHistoryContent != null && (outcome.status === 'sent' || outcome.status === 'sent_unconfirmed')) {
        await db.insert(whatsappMessages).values({
          companyId,
          leadId: lead.id,
          phone: lead.phone,
          channel: 'whatsapp',
          direction: 'outbound',
          content: templateHistoryContent,
          messageType: 'template',
          sentBy: 'system',
          externalId: outcome.externalWamid,
          sendState: 'accepted',
          createdAt: outcome.sentAt,
        })
      }
      const acceptedAt = outcome.status === 'sent' || outcome.status === 'sent_unconfirmed' ? outcome.sentAt : new Date()
      await db.update(recoveryLeads).set({ status: 'in_progress', updatedAt: acceptedAt, lastActionAt: acceptedAt }).where(eq(recoveryLeads.id, lead.id))
      // Mensagem de verdade enviada: se for a primeira, marca a abordagem do lead
      await markLeadContacted(lead.id)
      if (job.jobType === PIX_FOLLOWUP_JOB_TYPE) {
        const externalWamid = outcome.status === 'sent' || outcome.status === 'sent_unconfirmed'
          ? outcome.externalWamid
          : null
        await recordPixFollowupSent({ companyId, leadId: lead.id, jobId: job.id, externalWamid })
      }
      sent++
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err)
      if (providerAccepted) {
        console.error('[cron] ALERTA: falha pós-envio; job não será marcado como failed', { jobId: job.id, error: errorMsg })
        try {
          await db.update(messageJobs).set({ status: 'sent_unconfirmed', error: `Falha pós-envio: ${errorMsg}`, processingStartedAt: null }).where(eq(messageJobs.id, job.id))
        } catch (persistErr) {
          console.error('[cron] ALERTA CRÍTICO: falha ao persistir sent_unconfirmed', { jobId: job.id, persistErr })
        }
      } else {
        await db.update(messageJobs).set({ status: 'failed', error: errorMsg, processingStartedAt: null }).where(eq(messageJobs.id, job.id))
        failed++
      }
    }
  }

  // Marcar leads sem jobs pendentes como completed
  const completedLeadIds = new Set<number>()
  for (const { job } of runnableJobs) {
    if (job.leadId && !completedLeadIds.has(job.leadId)) {
      const remaining = await db.select().from(messageJobs)
        .where(and(eq(messageJobs.leadId, job.leadId), inArray(messageJobs.status, ['pending', 'processing'])))
      if (remaining.length === 0) {
        const [cur] = await db.select({ status: recoveryLeads.status }).from(recoveryLeads).where(eq(recoveryLeads.id, job.leadId))
        if (cur && cur.status !== 'converted') {
          await db.update(recoveryLeads).set({ status: 'completed', updatedAt: new Date() }).where(eq(recoveryLeads.id, job.leadId))
        }
        completedLeadIds.add(job.leadId)
      }
    }
  }

  // Fatia 12: conserta fluxos em grafo que pararam no meio (processo morreu entre enviar e criar o próximo bloco) e fecha inscrição sem futuro.
  // Com AUTOMATION_ENGINE_COMPANY_IDS vazia sai na primeira linha, sem consultar o banco.
  if (targetBatchId === null && !authorizedQuizExceptionOnly) {
    try {
      await reconcileGraphEnrollments({ finalize: finalizeEnrollmentIfDone })
    } catch (error) {
      console.error('[cron] Falha ao reconciliar fluxos em grafo', { erro: error instanceof Error ? error.name : 'desconhecido' })
    }
  }

  // SAC Lote 1: Avaliar regras internas de pendência (retorno vencido, transbordo sem dono, etapa sem retorno)
  if (targetBatchId === null && !authorizedQuizExceptionOnly) {
    try {
      const activeCompanies = await db.select({ id: companies.id }).from(companies)
      for (const c of activeCompanies) {
        try { await evaluateSacPendingRules({ companyId: c.id }) }
        catch (error) { console.error('[cron] Falha ao reconciliar pendências SAC', { companyId: c.id, error }) }
      }
    } catch (error) {
      // Falhas em regras internas não interrompem o cron
      console.error('[cron] Falha ao listar empresas para pendências SAC', error)
    }
  }

  return NextResponse.json({ processed: runnableJobs.length, sent, failed, ...(targetBatchId === null ? {} : { targetBatchId }) })
}
