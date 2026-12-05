import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  buildMassDispatchPreview,
  createMessageSnapshot,
  executeAndRecordDispatch,
  isApprovedTemplateOnlySequence,
  stableJsonStringify,
  type DispatchOutcome,
} from '../src/lib/mass-dispatch'
import { MAX_JOBS_PER_RUN, estimateMaxMessagesPerHour } from '../src/lib/message-jobs-policy'
import { selectRecoverySequence, sequenceMatchesProduct } from '../src/lib/recovery-sequence'
import { MetaRateLimitError, parseRetryAfter } from '../src/lib/whatsapp/meta'

test('preview informa destinatários, mensagens ordenadas e total exato de jobs', () => {
  const preview = buildMassDispatchPreview({
    batchId: 42,
    status: 'draft',
    recipientCount: 3,
    eventType: 'carrinho_abandonado',
    messages: [
      {
        id: 2, order: 2, delayMinutes: 60, messageType: 'text', content: 'Lembrete',
        templateName: null, templateLanguage: null, templateVariablesMap: null,
      },
      {
        id: 1, order: 1, delayMinutes: 0, messageType: 'template', content: 'Olá {nome}',
        templateName: 'boas_vindas', templateLanguage: 'pt_BR', templateVariablesMap: { '1': '{nome}' },
      },
    ],
  })

  assert.equal(preview.recipientCount, 3)
  assert.equal(preview.messageCount, 2)
  assert.equal(preview.totalJobs, 6)
  assert.deepEqual(preview.messages.map(message => message.id), [1, 2])
  assert.equal(preview.messages[0].content, 'Olá {nome}')
})

test('confirmação invalida preview se templateLanguage ou templateVariablesMap mudarem', () => {
  const approved = [{
    id: 1,
    order: 1,
    delayMinutes: 0,
    messageType: 'template',
    content: 'Olá',
    templateName: 'campanha_aprovada',
    templateLanguage: 'pt_BR',
    templateVariablesMap: { '1': '{nome}' },
  }]
  const changedVariables = [{ ...approved[0], templateVariablesMap: { '1': '{produto}' } }]
  const changedLanguage = [{ ...approved[0], templateLanguage: 'en_US' }]

  assert.notEqual(stableJsonStringify(approved), stableJsonStringify(changedVariables))
  assert.notEqual(stableJsonStringify(approved), stableJsonStringify(changedLanguage))

  const routeSource = readFileSync(resolve(process.cwd(), 'src/app/api/leads/import/[batchId]/dispatch/route.ts'), 'utf8')
  const executorSource = readFileSync(resolve(process.cwd(), 'src/lib/mass-dispatch.ts'), 'utf8')
  assert.match(routeSource, /templateLanguage/)
  assert.match(routeSource, /templateVariablesMap/)
  assert.match(executorSource, /'templateLanguage'/)
  assert.match(executorSource, /'templateVariablesMap'/)
  assert.match(executorSource, /stableJsonStringify\(approvedPreview\)/)
})

test('executor registra sucesso e falha separadamente por lead sem chamada real', async () => {
  const records = new Map<number, DispatchOutcome>()
  const fakePhones = ['5500000000001', '5500000000002']

  for (const [index, fakePhone] of fakePhones.entries()) {
    const leadId = index + 1
    await executeAndRecordDispatch(
      async () => {
        // Remetente 100% fake: nenhuma API/rede é chamada por este teste.
        if (fakePhone.endsWith('2')) throw new Error('Meta 429 mockado')
        return `wamid.fake.${leadId}`
      },
      async outcome => { records.set(leadId, outcome) },
      () => new Date('2026-09-28T12:00:00.000Z'),
    )
  }

  assert.deepEqual(records.get(1), {
    status: 'sent',
    externalWamid: 'wamid.fake.1',
    sentAt: new Date('2026-09-28T12:00:00.000Z'),
  })
  assert.deepEqual(records.get(2), { status: 'failed', error: 'Meta 429 mockado' })
})

test('snapshot da mensagem permanece imutável depois de editar o template original', () => {
  const original = {
    messageType: 'template', content: 'Mensagem A', mediaUrl: null, caption: null,
    buttonsJson: null, templateName: 'campanha_aprovada', templateLanguage: 'pt_BR',
    templateVariablesMap: { '1': '{nome}' },
  }
  const snapshot = createMessageSnapshot(original)
  original.content = 'Mensagem B'
  original.templateVariablesMap['1'] = '{produto}'

  assert.equal(snapshot.content, 'Mensagem A')
  assert.deepEqual(snapshot.templateVariablesMap, { '1': '{nome}' })

  const cronSource = readFileSync(resolve(process.cwd(), 'src/app/api/cron/route.ts'), 'utf8')
  assert.match(cronSource, /job\.messageSnapshot/)
  assert.match(cronSource, /massDispatchBatchId != null/)
})

test('confirmação rejeita sequência que não seja 100% template aprovado', () => {
  assert.equal(isApprovedTemplateOnlySequence([
    { messageType: 'template', templateName: 'aprovado_1' },
    { messageType: 'text', templateName: null },
  ]), false)
  assert.equal(isApprovedTemplateOnlySequence([
    { messageType: 'template', templateName: 'aprovado_1' },
    { messageType: 'template', templateName: 'aprovado_2' },
  ]), true)
  assert.equal(isApprovedTemplateOnlySequence([
    { messageType: 'template', templateName: 'nao_aprovado' },
  ], new Set(['aprovado_1'])), false)

  const routeSource = readFileSync(resolve(process.cwd(), 'src/app/api/leads/import/[batchId]/dispatch/route.ts'), 'utf8')
  assert.match(routeSource, /só é permitido disparo em massa com sequência 100% de template aprovado/)
  assert.match(routeSource, /listMetaTemplates/)
})

test('productFilter usa a mesma regra do webhook e restringe destinatários', () => {
  const sequences = [
    { id: 1, productFilter: null },
    { id: 2, productFilter: 'Produto A' },
  ]
  assert.equal(selectRecoverySequence(sequences, null, 'Produto A')?.id, 2)
  assert.equal(selectRecoverySequence(sequences, null, 'Produto B')?.id, 1)
  assert.equal(sequenceMatchesProduct('Produto A', null, 'Produto A'), true)
  assert.equal(sequenceMatchesProduct('Produto A', null, 'Produto B'), false)

  const queueSource = readFileSync(resolve(process.cwd(), 'src/lib/mass-dispatch.ts'), 'utf8')
  const routeSource = readFileSync(resolve(process.cwd(), 'src/app/api/leads/import/[batchId]/dispatch/route.ts'), 'utf8')
  assert.match(queueSource, /candidate\.product_filter = e\.product_id/)
  assert.match(queueSource, /candidate\.product_filter = e\.product_name/)
  assert.match(routeSource, /candidate\.product_filter = l\.product_id/)
  assert.match(routeSource, /candidate\.product_filter = l\.product_name/)
  assert.match(routeSource, /count\(DISTINCT regexp_replace/)
})

test('preview e enfileiramento mantêm leads pausados; lote manual respeita opt-out', () => {
  const queueSource = readFileSync(resolve(process.cwd(), 'src/lib/mass-dispatch.ts'), 'utf8')
  const routeSource = readFileSync(resolve(process.cwd(), 'src/app/api/leads/import/[batchId]/dispatch/route.ts'), 'utf8')
  const directRouteSource = readFileSync(resolve(process.cwd(), 'src/app/api/leads/dispatch/route.ts'), 'utf8')
  const importRouteSource = readFileSync(resolve(process.cwd(), 'src/app/api/leads/import/route.ts'), 'utf8')

  assert.doesNotMatch(routeSource, /l\.bot_paused IS NOT TRUE/)
  assert.doesNotMatch(queueSource, /l\.bot_paused IS NOT TRUE/)
  assert.doesNotMatch(directRouteSource, /botPaused.*IS NOT TRUE/)
  assert.doesNotMatch(importRouteSource, /pauseState\?\.botPaused/)
  assert.doesNotMatch(directRouteSource, /sem telefone ou pausados/)
  assert.match(directRouteSource, /opt-out explícito/)
  assert.match(routeSource, /l\.whatsapp_consent_status <> 'opted_out'/)
  assert.match(queueSource, /l\.whatsapp_consent_status <> 'opted_out'/)
  assert.match(readFileSync(resolve(process.cwd(), 'src/app/api/cron/route.ts'), 'utf8'), /massDispatchOptedOut = job\.massDispatchBatchId != null && lead\.whatsappConsentStatus === 'opted_out'/)
})

test('cron mantém a pausa no gate da IA e não usa botPaused para bloquear lote', () => {
  const cronSource = readFileSync(resolve(process.cwd(), 'src/app/api/cron/route.ts'), 'utf8')
  const aiSource = readFileSync(resolve(process.cwd(), 'src/lib/ai/ai-reply-flow.ts'), 'utf8')

  // A resposta automática continua protegida pela pausa do bot no fluxo de IA.
  assert.match(aiSource, /if \(!lead \|\| lead\.botPaused\) return|if \(lead\.botPaused\) \{|if \(isLeadPauseBlockingChannel\(/)
  // A campanha/lote/follow-up só respeita opt-out, nunca botPaused como bloqueio.
  assert.match(cronSource, /isOptOutPause\(lead\)/)
  assert.doesNotMatch(cronSource, /isBotBlocked/)
  assert.match(cronSource, /if \(botBlock\.blocked\)/)
  assert.match(cronSource, /REGRA DO GASTÃO: a pausa só decide se o agente automático\/IA responde/)
  assert.match(cronSource, /status:\s*'cancelled'/)
  assert.match(cronSource, /inArray\(messageJobs\.status, \['pending', 'processing'\]\)/)
})

test('opt-out de qualquer empresa e snapshot de lote incompleto são bloqueados', () => {
  const webhookSource = readFileSync(resolve(process.cwd(), 'src/app/api/webhooks/whatsapp/route.ts'), 'utf8')
  const cronSource = readFileSync(resolve(process.cwd(), 'src/app/api/cron/route.ts'), 'utf8')

  assert.match(webhookSource, /button_reply/)
  assert.match(webhookSource, /if \(optOutRequested \|\| textOptOut\)/)
  assert.match(webhookSource, /type === 'button'/)
  assert.match(webhookSource, /isWhatsAppOptOutExactText\(content\)/)
  assert.match(webhookSource, /tag: OPT_OUT_TAG/)
  assert.match(webhookSource, /regexp_replace\(\$\{recoveryLeads\.phone\}/)
  assert.match(webhookSource, /slug === 'isabela-fanini'/)
  assert.match(cronSource, /Snapshot de lote inválido: template obrigatório com nome/)
  assert.match(cronSource, /message\.messageType !== 'template'/)
})

test('falha de persistência após envio aceito vira sent_unconfirmed, nunca failed', async () => {
  const fallbacks: DispatchOutcome[] = []
  const outcome = await executeAndRecordDispatch(
    async () => 'wamid.fake.accepted',
    async () => { throw new Error('banco indisponível') },
    () => new Date('2026-09-28T12:00:00.000Z'),
    async fallback => { fallbacks.push(fallback) },
  )

  assert.equal(outcome.status, 'sent_unconfirmed')
  assert.equal(fallbacks[0]?.status, 'sent_unconfirmed')
  assert.notEqual(outcome.status, 'failed')
})

test('429 respeita Retry-After e usa backoff antes de recolocar na fila', async () => {
  let recorded: DispatchOutcome | undefined
  const outcome = await executeAndRecordDispatch(
    async () => { throw new MetaRateLimitError('Meta 429 mockado', 90_000) },
    async result => { recorded = result },
    () => new Date('2026-09-28T12:00:00.000Z'),
  )
  assert.deepEqual(outcome, {
    status: 'rate_limited',
    retryAt: new Date('2026-09-28T12:01:30.000Z'),
    error: 'Meta 429 mockado',
  })
  assert.deepEqual(recorded, outcome)
  assert.equal(parseRetryAfter('120'), 120_000)
})

test('cron sinaliza processing órfão vencido sem reenvio automático', () => {
  const cronSource = readFileSync(resolve(process.cwd(), 'src/app/api/cron/route.ts'), 'utf8')
  const schemaSource = readFileSync(resolve(process.cwd(), 'src/lib/db/schema.ts'), 'utf8')
  assert.match(schemaSource, /processingStartedAt: timestamp\('processing_started_at'\)/)
  assert.match(cronSource, /MASS_DISPATCH_PROCESSING_LEASE_TIMEOUT_MS/)
  assert.match(cronSource, /status:\s*'failed'/)
  assert.match(cronSource, /revisão manual necessária para evitar reenvio duplicado/)
  assert.match(cronSource, /processingStartedAt:\s*now/)
})

test('429 cria cooldown por número e bloqueia demais jobs do mesmo meta_phone_number_id', () => {
  const cronSource = readFileSync(resolve(process.cwd(), 'src/app/api/cron/route.ts'), 'utf8')
  const lockSource = readFileSync(resolve(process.cwd(), 'src/lib/cron-advisory-lock.ts'), 'utf8')
  const schemaSource = readFileSync(resolve(process.cwd(), 'src/lib/db/schema.ts'), 'utf8')
  const migrationSource = readFileSync(resolve(process.cwd(), 'drizzle/0023_mass_dispatch_batches.sql'), 'utf8')
  assert.match(schemaSource, /massDispatchPhoneCooldowns/)
  assert.match(migrationSource, /mass_dispatch_phone_cooldowns/)
  assert.match(lockSource, /pg_try_advisory_lock/)
  assert.match(lockSource, /pg_advisory_unlock/)
  assert.match(cronSource, /tryAcquireCronDispatchLock/)
  assert.match(cronSource, /NOT EXISTS \(/)
  assert.match(cronSource, /mass_dispatch_phone_cooldowns c/)
  assert.match(cronSource, /cooldownsByPhone\.set\(metaPhoneNumberId, outcome\.retryAt\)/)
  assert.match(cronSource, /Cooldown ativo para este número Meta após 429/)
})

test('limite do executor permanece conservador', () => {
  assert.equal(MAX_JOBS_PER_RUN, 50)
  assert.equal(estimateMaxMessagesPerHour(), 600)
})

test('upload de CSV sozinho nunca envia nem cria message_jobs', () => {
  const importSource = readFileSync(resolve(process.cwd(), 'src/app/api/leads/import/route.ts'), 'utf8')
  assert.doesNotMatch(importSource, /sendWhatsAppMessage|sendMetaText|graph\.facebook\.com/)
  assert.doesNotMatch(importSource, /insert\(messageJobs\)/)
  assert.match(importSource, /status:\s*'draft'/)
  assert.match(importSource, /massDispatchRecipients/)
})

test('rota de disparo exige confirmação explícita e faz claim sob trava transacional', () => {
  const routeSource = readFileSync(resolve(process.cwd(), 'src/app/api/leads/import/[batchId]/dispatch/route.ts'), 'utf8')
  const executorSource = readFileSync(resolve(process.cwd(), 'src/lib/mass-dispatch.ts'), 'utf8')
  assert.match(routeSource, /body\.confirm !== true/)
  assert.match(executorSource, /withConfirmationTransaction/)
  assert.match(executorSource, /eligible_pairs AS/)
  assert.match(executorSource, /UPDATE mass_dispatch_batches/)
  assert.match(executorSource, /INSERT INTO message_jobs/)
  assert.match(executorSource, /b\.status = 'draft'/)
  assert.match(executorSource, /pg_advisory_xact_lock/)
  assert.match(executorSource, /import \{ withConfirmationTransaction \}/)
  assert.doesNotMatch(executorSource, /WITH confirmation_lock AS/)
  assert.match(executorSource, /cfg\.meta_phone_number_id/)
  assert.match(executorSource, /message_snapshot/)
  assert.match(executorSource, /preview_matches/)
  assert.match(routeSource, /A sequência mudou depois do preview/)
})

import { isWhatsAppOptOutExactText, isWhatsAppOptOutText as isOptOutPrefix } from '../src/lib/recovery-sequence-policy'

test('opt-out: botão de template aceito, texto livre fora da Isabela só com palavra exata', () => {
  assert.equal(isOptOutPrefix('Parar promoções'), true)
  assert.equal(isOptOutPrefix('Cancelar Mensagem'), true)
  assert.equal(isOptOutPrefix('Tenho Interesse'), false)
  assert.equal(isWhatsAppOptOutExactText('Sair do quarto até que horas?'), false)
  assert.equal(isWhatsAppOptOutExactText('Parar de tomar o remédio antes do exame?'), false)
  assert.equal(isWhatsAppOptOutExactText('sair'), true)
  assert.equal(isWhatsAppOptOutExactText('PARAR'), true)
})
