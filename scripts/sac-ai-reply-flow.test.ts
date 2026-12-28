import assert from 'node:assert/strict'
import { test, mock } from 'node:test'
import type { AiReplyDependencies } from '../src/lib/ai/ai-reply-flow'

const telegramRespostaIndisponivelCalls: Array<{ telefone: string; motivo: string; bot: string }> = []
mock.module('@/lib/db', { namedExports: { db: {} } })
mock.module('@/lib/ai/ai-bridge', { namedExports: { gerarResposta: async () => ({ ok: false, motivo: 'sem_config' }) } })
mock.module('@/lib/telegram-notify', { namedExports: {
  notifyGastaoAgendaIndisponivel: async () => {},
  notifyGastaoRespostaIndisponivel: async (opts: { telefone: string; motivo: string; bot: string }) => { telegramRespostaIndisponivelCalls.push(opts) },
} })
mock.module('@/lib/ai/bot-detector', { namedExports: { detectarBotDoOutroLado: () => ({ bot: false, sinais: [], pontos: 0, msgsLead: 1 }) } })
mock.module('@/lib/outbound-send', { namedExports: { sendOutboundForLead: async () => ({ ok: false, status: 502, message: null }) } })
mock.module('@/lib/agenda-autonomia', { namedExports: {
  marcarReuniao: async () => { throw new Error('transporte real proibido no teste') },
  remarcarReuniao: async () => { throw new Error('transporte real proibido no teste') },
  cancelarReuniao: async () => { throw new Error('transporte real proibido no teste') },
  buscarSlots: async () => { throw new Error('transporte real proibido no teste') },
} })
async function main() {
const { generateAndSendAiReply } = await import('../src/lib/ai-reply')
const { AUTONOMIA_OPENING_MESSAGE, AUTONOMIA_OPENING_ONLY_AGENT_KEY, pickAutonomiaOpeningMessage } = await import('../src/lib/ai/ai-reply-flow')
const { executarAcaoDetectada } = await import('../src/lib/ai/agenda-actions')

type Lead = NonNullable<Awaited<ReturnType<AiReplyDependencies['readLead']>>>
type Intent = NonNullable<Awaited<ReturnType<AiReplyDependencies['readIntent']>>>
function fixture() {
  let lead = { id: 20, companyId: 7, phone: '5511999000011', name: 'Teste', botPaused: false, botPausedBy: null, botControlVersion: 1, aiScheduleState: null, channel: 'whatsapp' } as Lead
  let intent: Intent | undefined
  let generateCount = 0
  let actionCount = 0
  let sendCount = 0
  let transportCount = 0
  let releaseCount = 0
  const auditEvents: Array<{ type: string; payload?: Record<string, unknown> }> = []
  let failNotice = false
  let companyPaused = false
  const deps: AiReplyDependencies = {
    acquireLock: async () => true,
    isCompanyPaused: async () => companyPaused,
    releaseLock: async () => { releaseCount++ },
    readLead: async () => ({ ...lead }),
    readConfig: async () => ({ companyId: 7, aiSystemPrompt: 'gate', aiAgentKey: 'autonomia' }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>,
    readCompany: async () => ({ id: 7, slug: 'autonomia' }) as Awaited<ReturnType<AiReplyDependencies['readCompany']>>,
    readHistory: async () => [{ id: 100, direction: 'inbound', content: 'Quero marcar', messageType: 'text', mediaUrl: null, sendState: null, externalId: null, createdAt: new Date('2026-10-08T12:00:00Z') }],
    readIntent: async () => intent,
    persistSchedule: async (_lead, state) => { lead = { ...lead, aiScheduleState: state } },
    pauseIfUnchanged: async (_lead, version, reason) => {
      if (lead.botPaused || lead.botControlVersion !== version) return undefined
      lead = { ...lead, botPaused: true, botPausedBy: reason, botControlVersion: version + 1 }
      return { ...lead }
    },
    detectBot: () => ({ bot: false, sinais: [], pontos: 0, msgsLead: 1 }),
    generate: async () => { generateCount++; return { ok: true, resposta: { ok: true, status: 'ok', resposta: 'Confirmado' } } },
    executeAction: async opts => { actionCount++; return { textoVisivel: opts.textoVisivel, novoState: { eventId: 'confirmed-event' } } },
    send: async input => {
      sendCount++
      intent = { id: 300, companyId: 7, leadId: 20, content: input.content, clientRequestId: input.clientRequestId, sendState: 'pending' } as Intent
      const allowed = !input.beforeTransport || await input.beforeTransport()
      if (!allowed) { intent = { ...intent, sendState: 'failed' }; return { ok: false, status: 409, message: intent } }
      transportCount++
      intent = { ...intent, sendState: failNotice ? 'failed' : 'accepted' }
      return { ok: !failNotice, status: failNotice ? 502 : 200, message: intent }
    },
    audit: async input => { auditEvents.push({ type: input.type, payload: input.payload }) },
  }
  return {
    deps,
    setCompanyPaused: (value: boolean) => { companyPaused = value },
    lead: () => lead,
    intent: () => intent,
    audit: () => auditEvents,
    pause: () => { lead = { ...lead, botPaused: true, botPausedBy: 'Operador', botControlVersion: (lead.botControlVersion ?? 0) + 1 } },
    setPauseChannel: (channel: string | null) => {
      lead = { ...lead, botPaused: true, botPausedAll: false, botPausedChannel: channel, botPausedBy: 'Atendente', channel: 'email' }
    },
    setLegacyPause: (channel: 'email' | 'whatsapp') => {
      lead = { ...lead, botPaused: true, botPausedAll: false, botPausedChannel: null, botPausedBy: 'Atendente', channel }
    },
    resume: () => { lead = { ...lead, botPaused: false, botPausedBy: null, botPausedChannel: null, botControlVersion: (lead.botControlVersion ?? 0) + 1 } },
    fail: (value: boolean) => { failNotice = value },
    setIntentState: (value: string) => { if (intent) intent = { ...intent, sendState: value } },
    setTrackingSource: (value: string | null) => { lead = { ...lead, trackingSource: value } },
    setChannel: (value: string) => { lead = { ...lead, channel: value } },
    counts: () => ({ generateCount, actionCount, sendCount, transportCount, releaseCount }),
  }
}

test('handler real envia resposta normal e libera lock', async () => {
  const f = fixture()
  await generateAndSendAiReply(20, f.deps)
  assert.equal(f.counts().transportCount, 1)
  assert.equal(f.intent()?.sendState, 'accepted')
  assert.equal(f.counts().releaseCount, 1)
  assert.deepEqual(f.audit().map(event => event.type), [
    'ai_reply_started',
    'ai_reply_interpreted',
    'ai_reply_sent',
  ])
})

test('geração falha num lead comum (bot normal, sem ser lead de anúncio em full-AI): fica em silêncio, SEM avisar o Gastão', async () => {
  // Achado do qa (28/12/2026): `!isAdLeadOpeningTurn` sozinho era verdadeiro
  // pra qualquer bot/lead comum (esta fixture: companyId 7, aiAgentKey
  // 'autonomia', sem trackingSource meta_ads), o que disparava o aviso novo
  // em TODA falha de geração de qualquer empresa. A condição certa amarra ao
  // flag `adLeadGoesFullAi`, que aqui é falso.
  telegramRespostaIndisponivelCalls.length = 0
  const f = fixture()
  f.deps.generate = async () => ({ ok: false, motivo: 'indisponivel' })
  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().sendCount, 0, 'sem IA, não manda nada')
  assert.equal(telegramRespostaIndisponivelCalls.length, 0, 'lead comum não pode disparar o aviso novo')
  assert.deepEqual(f.audit().map(event => event.type), [
    'ai_reply_started',
    'ai_reply_interpreted',
  ])
})

test('AutonomIA em abertura única envia a mensagem fixa uma vez, não chama IA e pausa o lead', async () => {
  const f = fixture()
  f.setTrackingSource('meta_ads')
  f.deps.readConfig = async () => ({
    companyId: 7,
    aiSystemPrompt: 'gate',
    aiAgentKey: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
  }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>
  f.deps.hasOtherConversationMessage = async () => false
  let senderName = ''
  let agentId = ''
  const send = f.deps.send
  f.deps.send = async input => {
    senderName = input.senderName || ''
    agentId = input.agentId || ''
    return send(input)
  }

  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.intent()?.content, AUTONOMIA_OPENING_MESSAGE)
  assert.equal(f.intent()?.clientRequestId, 'autonomia-opening:v1:7:20')
  assert.equal(senderName, 'Gastão')
  assert.equal(agentId, AUTONOMIA_OPENING_ONLY_AGENT_KEY)
  assert.equal(f.lead().botPaused, true)
  assert.equal(f.lead().botPausedBy, 'AutonomIA (abertura única enviada)')
  assert.deepEqual(f.counts(), { generateCount: 0, actionCount: 0, sendCount: 1, transportCount: 1, releaseCount: 1 })
  assert.deepEqual(f.audit().map(event => event.type), ['autonomia_opening_sent'])

  await generateAndSendAiReply(20, f.deps)
  assert.equal(f.counts().transportCount, 1, 'nova rodada não pode mandar uma segunda mensagem')
})

test('pickAutonomiaOpeningMessage escolhe a resposta certa por palavra-chave', () => {
  assert.match(pickAutonomiaOpeningMessage('Quero o diagnóstico gratuito'), /diagnóstico gratuito/)
  assert.match(pickAutonomiaOpeningMessage('Quero saber como funciona'), /assume tarefas como contratos/)
  assert.match(pickAutonomiaOpeningMessage('Quero saber o valor'), /pedido de valor/)
  assert.match(pickAutonomiaOpeningMessage('Quanto custa?'), /pedido de valor/)

  assert.equal(pickAutonomiaOpeningMessage('Quero marcar'), AUTONOMIA_OPENING_MESSAGE)
  assert.equal(pickAutonomiaOpeningMessage(''), AUTONOMIA_OPENING_MESSAGE)

  // Falso positivo que o qa apontou: "valorizar" não é pedido de preço.
  assert.equal(pickAutonomiaOpeningMessage('Quero valorizar meu negócio'), AUTONOMIA_OPENING_MESSAGE)
})

test('AutonomIA em abertura única responde ao pedido de diagnóstico com a pergunta certa', async () => {
  const f = fixture()
  f.setTrackingSource('meta_ads')
  f.deps.readConfig = async () => ({
    companyId: 7,
    aiSystemPrompt: 'gate',
    aiAgentKey: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
  }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>
  f.deps.hasOtherConversationMessage = async () => false
  f.deps.readHistory = async () => [{
    id: 100, direction: 'inbound', content: 'Quero o diagnóstico gratuito', messageType: 'text',
    mediaUrl: null, sendState: null, externalId: null, createdAt: new Date('2026-10-08T12:00:00Z'),
  }]

  await generateAndSendAiReply(20, f.deps)

  assert.match(f.intent()?.content ?? '', /diagnóstico gratuito/)
})

test('AutonomIA em abertura única falha fechado quando já existe conversa', async () => {
  const f = fixture()
  f.setTrackingSource('meta_ads')
  f.deps.readConfig = async () => ({
    companyId: 7,
    aiSystemPrompt: 'gate',
    aiAgentKey: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
  }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>
  f.deps.hasOtherConversationMessage = async () => true

  await generateAndSendAiReply(20, f.deps)

  assert.deepEqual(f.counts(), { generateCount: 0, actionCount: 0, sendCount: 0, transportCount: 0, releaseCount: 1 })
  assert.deepEqual(f.audit().map(event => event.type), ['autonomia_opening_skipped_existing_conversation'])
})

test('AutonomIA em abertura única não envia sem prova de primeira mensagem', async () => {
  const f = fixture()
  f.setTrackingSource('meta_ads')
  f.deps.readConfig = async () => ({
    companyId: 7,
    aiSystemPrompt: 'gate',
    aiAgentKey: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
  }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>
  f.deps.hasOtherConversationMessage = undefined

  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().transportCount, 0)
  assert.deepEqual(f.audit().map(event => event.type), ['autonomia_opening_skipped_unproven_first_message'])
})

test('AutonomIA em abertura única: lead que NÃO é de anúncio (mineração) cai no fluxo normal da Nina, não na abertura única', async () => {
  const f = fixture()
  // Sem trackingSource='meta_ads' (padrão da fixture): é o caso de mineração/
  // contato direto. Pedido do Gastão (24/12/2026): "mineração vai ser
  // atendido pela Nina" / "anúncio vai receber a primeira msg e só" — a
  // abertura única vale só pra meta_ads.
  f.deps.readConfig = async () => ({
    companyId: 7,
    aiSystemPrompt: 'gate',
    aiAgentKey: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
  }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>
  f.deps.hasOtherConversationMessage = async () => false

  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().generateCount, 1, 'mineração chama a IA de verdade, não a abertura fixa')
  assert.notEqual(f.intent()?.content, AUTONOMIA_OPENING_MESSAGE)
  assert.equal(f.lead().botPaused, false, 'mineração não pausa sozinha depois de 1 mensagem')
})

test('AutonomIA em abertura única não responde ao robô de recepção de outra empresa (pausa sem mandar a abertura)', async () => {
  const f = fixture()
  f.setTrackingSource('meta_ads')
  f.deps.readConfig = async () => ({
    companyId: 7,
    aiSystemPrompt: 'gate',
    aiAgentKey: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
  }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>
  f.deps.hasOtherConversationMessage = async () => false
  f.deps.detectBot = () => ({ bot: true, sinais: ['menu numerado'], pontos: 10, msgsLead: 1 })

  await generateAndSendAiReply(20, f.deps)

  assert.deepEqual(f.counts(), { generateCount: 0, actionCount: 0, sendCount: 0, transportCount: 0, releaseCount: 1 })
  assert.equal(f.lead().botPaused, true)
  assert.equal(f.lead().botPausedBy, 'Anti-loop (bot do outro lado detectado)')
  assert.deepEqual(f.audit().map(event => event.type), ['autonomia_opening_skipped_bot_detected'])
})

test('AutonomIA em abertura única: detectBot roda antes do retry de um envio anterior que falhou (decisão intencional, QA 25/12)', async () => {
  const f = fixture()
  f.setTrackingSource('meta_ads')
  f.deps.readConfig = async () => ({
    companyId: 7,
    aiSystemPrompt: 'gate',
    aiAgentKey: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
  }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>
  f.deps.hasOtherConversationMessage = async () => false
  f.deps.readIntent = async () => ({
    id: 300,
    companyId: 7,
    leadId: 20,
    content: AUTONOMIA_OPENING_MESSAGE,
    clientRequestId: 'autonomia-opening:v1:7:20',
    sendState: 'failed',
  }) as Awaited<ReturnType<AiReplyDependencies['readIntent']>>
  f.deps.detectBot = () => ({ bot: true, sinais: ['repetiu_literal'], pontos: 10, msgsLead: 3 })

  await generateAndSendAiReply(20, f.deps)

  assert.deepEqual(f.counts(), { generateCount: 0, actionCount: 0, sendCount: 0, transportCount: 0, releaseCount: 1 }, 'bot detectado pausa sem tentar reenviar o intent que falhou')
  assert.equal(f.lead().botPaused, true)
  assert.equal(f.lead().botPausedBy, 'Anti-loop (bot do outro lado detectado)')
  assert.deepEqual(f.audit().map(event => event.type), ['autonomia_opening_skipped_bot_detected'])
})

test('AutonomIA no Instagram: lead que NÃO é mineração fica pausado, sem resposta de IA', async () => {
  const f = fixture()
  // Pedido do Gastão (26/12/2026, áudio): "o bot está atendendo todo mundo no
  // Instagram... tinha que estar pausado pra todo mundo, só não pra
  // mineração". Achado real: seguidor sem relação com o negócio recebeu
  // resposta completa da Nina (trackingSource 'instagram_direct').
  f.setChannel('instagram')
  f.setTrackingSource('instagram_direct')
  f.deps.readConfig = async () => ({
    companyId: 7,
    aiSystemPrompt: 'gate',
    aiAgentKey: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
  }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>

  await generateAndSendAiReply(20, f.deps)

  assert.deepEqual(f.counts(), { generateCount: 0, actionCount: 0, sendCount: 0, transportCount: 0, releaseCount: 1 })
  assert.equal(f.lead().botPaused, true)
  assert.equal(f.lead().botPausedBy, 'Instagram pausado (não é lead de mineração)')
  assert.deepEqual(f.audit().map(event => event.type), ['ai_reply_skipped_instagram_not_mineracao'])
})

test('AutonomIA no Instagram: lead de mineração continua respondido pela Nina normalmente', async () => {
  const f = fixture()
  f.setChannel('instagram')
  f.setTrackingSource('mineracao_prospeccao')
  f.deps.readConfig = async () => ({
    companyId: 7,
    aiSystemPrompt: 'gate',
    aiAgentKey: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
  }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>

  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().generateCount, 1, 'mineração no Instagram continua caindo no fluxo normal da Nina')
  assert.equal(f.lead().botPaused, false)
})

test('AutonomIA no Instagram: lead de mineração com trackingSource "Minerador" (valor real do CRM) também continua respondido', async () => {
  // Achado do qa: um prefixo literal "mineracao" perderia esse valor real
  // (maiúsculo, gravado por sync-agents.ts bloco 5), que já causou o mesmo
  // bug duas vezes em produção na aba Mineração do Inbox. classifyChannelInMemory
  // é a fonte única que já trata isso (ver inbox-channel-filter.ts).
  const f = fixture()
  f.setChannel('instagram')
  f.setTrackingSource('Minerador')
  f.deps.readConfig = async () => ({
    companyId: 7,
    aiSystemPrompt: 'gate',
    aiAgentKey: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
  }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>

  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().generateCount, 1, 'trackingSource "Minerador" tem que contar como mineração')
  assert.equal(f.lead().botPaused, false)
})

test('AutonomIA no Instagram: lead de anúncio com telefone de teste/outreach isento continua pausado se a chave AUTONOMIA_AD_LEAD_FULL_AI estiver desligada', async () => {
  // Regressão achada pelo qa (27/12/2026) numa versão anterior deste patch:
  // o cálculo de "lead de anúncio vai pro atendimento completo" chegou a
  // depender também da isenção de telefone/e-mail de teste/outreach
  // (openingExemption), não só da chave nova. Isso furava este portão
  // (Instagram só mineração, ficha 28/30) pra esse telefone mesmo com a
  // chave AUTONOMIA_AD_LEAD_FULL_AI desligada — comportamento de produção
  // mudando sem a chave ligada, exatamente o que não pode acontecer.
  const f = fixture()
  f.setChannel('instagram')
  f.setTrackingSource('meta_ads')
  f.deps.readLead = async () => ({ ...f.lead(), phone: '5491151133210' })
  f.deps.readConfig = async () => ({
    companyId: 7,
    aiSystemPrompt: 'gate',
    aiAgentKey: AUTONOMIA_OPENING_ONLY_AGENT_KEY,
  }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>

  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().generateCount, 0, 'sem a chave ligada, continua pausado e não chama a IA')
  assert.equal(f.lead().botPaused, true)
  assert.equal(f.lead().botPausedBy, 'Instagram pausado (não é lead de mineração)')
})

test('chave de pausa da empresa ligada: não gera, não executa ação e não envia, mesmo com o lead despausado', async () => {
  const f = fixture()
  f.setCompanyPaused(true)
  await generateAndSendAiReply(20, f.deps)
  assert.equal(f.lead().botPaused, false, 'o lead não estava marcado: só a chave da empresa barra')
  assert.deepEqual(f.counts(), { generateCount: 0, actionCount: 0, sendCount: 0, transportCount: 0, releaseCount: 1 })
  assert.deepEqual(f.audit().map(event => event.type), ['ai_reply_skipped_company_pause'])
})

test('handoff pausado permite apenas recuperar transcrição da Nara, sem gerar nem enviar', async () => {
  const f = fixture()
  f.pause()
  let recovered = 0
  f.deps.transcribePausedAudio = async lead => {
    recovered++
    assert.equal(lead.botPaused, true)
  }
  await generateAndSendAiReply(20, f.deps)
  assert.equal(recovered, 1)
  assert.deepEqual(f.counts(), { generateCount: 0, actionCount: 0, sendCount: 0, transportCount: 0, releaseCount: 1 })
})

test('pausa explícita do WhatsApp não bloqueia o mesmo lead quando o fluxo atual é email', async () => {
  const f = fixture()
  f.setPauseChannel('whatsapp')
  await generateAndSendAiReply(20, f.deps)
  assert.equal(f.counts().generateCount, 1)
  assert.equal(f.counts().transportCount, 1)
  assert.equal(f.intent()?.sendState, 'accepted')
})

test('pausa explícita do email continua bloqueando o envio do email', async () => {
  const f = fixture()
  f.setPauseChannel('email')
  await generateAndSendAiReply(20, f.deps)
  assert.equal(f.counts().generateCount, 0)
  assert.equal(f.counts().transportCount, 0)
})

test('pausa legada sem canal continua bloqueando WhatsApp, mas não vaza para email', async () => {
  const email = fixture()
  email.setLegacyPause('email')
  await generateAndSendAiReply(20, email.deps)
  assert.equal(email.counts().transportCount, 1)

  const whatsapp = fixture()
  whatsapp.setLegacyPause('whatsapp')
  await generateAndSendAiReply(20, whatsapp.deps)
  assert.equal(whatsapp.counts().generateCount, 0)
  assert.equal(whatsapp.counts().transportCount, 0)
})

test('chave de pausa ligada DURANTE a geração descarta a resposta antes do transporte', async () => {
  const f = fixture()
  let release!: (value: Awaited<ReturnType<AiReplyDependencies['generate']>>) => void
  let started!: () => void
  const generating = new Promise<void>(resolve => { started = resolve })
  const bridge = new Promise<Awaited<ReturnType<AiReplyDependencies['generate']>>>(resolve => { release = resolve })
  f.deps.generate = () => { started(); return bridge }
  const work = generateAndSendAiReply(20, f.deps)
  await generating
  f.setCompanyPaused(true)
  release({ ok: true, resposta: { ok: true, status: 'ok', resposta: 'Não deve sair' } })
  await work
  assert.equal(f.counts().transportCount, 0)
})

test('falha ao ler a chave de pausa não envia (fail-closed)', async () => {
  const f = fixture()
  f.deps.isCompanyPaused = async () => { throw new Error('banco indisponível') }
  await generateAndSendAiReply(20, f.deps) // o handler registra o erro e encerra a rodada sem enviar
  assert.equal(f.counts().transportCount, 0)
  assert.equal(f.counts().generateCount, 0)
})

test('encerramento próprio pausa e ainda envia a confirmação final', async () => {
  const f = fixture()
  f.deps.generate = async () => ({ ok: true, resposta: { ok: true, status: 'ok', resposta: 'Time vai ajudar', encerrar: { motivo: 'Humano solicitado' } } })
  await generateAndSendAiReply(20, f.deps)
  assert.equal(f.lead().botPaused, true)
  assert.equal(f.lead().botControlVersion, 2)
  assert.equal(f.counts().transportCount, 1)
})

test('ação interpretada registra pedido e resultado sem guardar conteúdo', async () => {
  const f = fixture()
  f.deps.generate = async () => ({ ok: true, resposta: { ok: true, status: 'ok', resposta: 'Confirmado', acao_detectada: { tipo: 'book' } } })
  await generateAndSendAiReply(20, f.deps)
  assert.deepEqual(f.audit().map(event => event.type), [
    'ai_reply_started',
    'ai_reply_interpreted',
    'ai_action_requested',
    'ai_action_result',
    'ai_reply_sent',
  ])
  assert.deepEqual(Object.keys(f.audit()[2].payload || {}).sort(), ['actionType'])
})

test('pausa humana durante geração descarta ação e envio', async () => {
  const f = fixture()
  let release!: (value: Awaited<ReturnType<AiReplyDependencies['generate']>>) => void
  let started!: () => void
  const generating = new Promise<void>(resolve => { started = resolve })
  const bridge = new Promise<Awaited<ReturnType<AiReplyDependencies['generate']>>>(resolve => { release = resolve })
  f.deps.generate = () => { started(); return bridge }
  const work = generateAndSendAiReply(20, f.deps)
  await generating
  f.pause()
  release({ ok: true, resposta: { ok: true, status: 'ok', resposta: 'Não deve sair', acao_detectada: { tipo: 'book' } } })
  await work
  assert.equal(f.counts().actionCount, 0)
  assert.equal(f.counts().sendCount, 0)
})

test('ação confirmada durante pausa conserva estado e aviso recuperável sem transporte', async () => {
  const f = fixture()
  f.deps.generate = async () => ({ ok: true, resposta: { ok: true, status: 'ok', resposta: 'Agenda confirmada', acao_detectada: { tipo: 'book' } } })
  f.deps.executeAction = async () => { f.pause(); return { textoVisivel: 'Agenda confirmada', novoState: { eventId: 'confirmed-before-pause' } } }
  await generateAndSendAiReply(20, f.deps)
  assert.deepEqual(f.lead().aiScheduleState, { eventId: 'confirmed-before-pause' })
  assert.equal(f.counts().transportCount, 0)
  assert.equal(f.intent()?.content, 'Agenda confirmada')
  assert.equal(f.intent()?.sendState, 'failed')
})

test('aviso falho é reusado sem gerar ou executar novamente a ação', async () => {
  const f = fixture()
  const generate = f.deps.generate
  f.deps.generate = async opts => { const result = await generate(opts); return result.ok ? { ...result, resposta: { ...result.resposta, acao_detectada: { tipo: 'book' } } } : result }
  f.fail(true)
  await generateAndSendAiReply(20, f.deps)
  const key = f.intent()?.clientRequestId
  assert.equal(f.counts().actionCount, 1)
  f.fail(false)
  await generateAndSendAiReply(20, f.deps)
  assert.equal(f.counts().generateCount, 1)
  assert.equal(f.counts().actionCount, 1)
  assert.equal(f.intent()?.clientRequestId, key)
  assert.equal(f.intent()?.sendState, 'accepted')
})

test('aviso aceito não é enviado de novo', async () => {
  const f = fixture()
  await generateAndSendAiReply(20, f.deps)
  await generateAndSendAiReply(20, f.deps)
  assert.equal(f.counts().generateCount, 1)
  assert.equal(f.counts().transportCount, 1)
})

test('pausa humana após encerramento próprio impede o aviso final', async () => {
  const f = fixture()
  f.deps.generate = async () => ({ ok: true, resposta: { ok: true, status: 'ok', resposta: 'Final', encerrar: { motivo: 'Fim' } } })
  const send = f.deps.send
  f.deps.send = async input => { f.pause(); return send(input) }
  await generateAndSendAiReply(20, f.deps)
  assert.equal(f.counts().transportCount, 0)
  assert.equal(f.lead().botPausedBy, 'Operador')
})


for (const state of ['pending', 'uncertain']) {
  test(`aviso ${state} não dispara nova ação nem transporte`, async () => {
    const f = fixture()
    await generateAndSendAiReply(20, f.deps)
    f.setIntentState(state)
    await generateAndSendAiReply(20, f.deps)
    assert.equal(f.counts().generateCount, 1)
    assert.equal(f.counts().transportCount, 1)
  })
}

test('rodada usa a última mensagem recebida mesmo com outbound posterior', async () => {
  const f = fixture()
  const read = f.deps.readHistory
  f.deps.readHistory = async (...args) => [{ id: 101, direction: 'outbound', content: 'Aviso anterior', messageType: 'text', mediaUrl: null, sendState: null, externalId: null, createdAt: new Date('2026-10-08T13:00:00Z') }, ...await read(...args)]
  f.deps.generate = async opts => {
    assert.equal(opts.mensagem, 'Quero marcar')
    return { ok: true, resposta: { ok: true, status: 'ok', resposta: 'Resposta à solicitação' } }
  }
  await generateAndSendAiReply(20, f.deps)
  assert.equal(f.intent()?.clientRequestId, 'ai-reply:7:20:100')
})

test('áudio Meta vazio passa o id à ponte e persiste somente a transcrição devolvida', async () => {
  const f = fixture()
  f.deps.readConfig = async () => ({ companyId: 7, aiSystemPrompt: 'gate', aiAgentKey: 'autonomia', metaPhoneNumberId: '10987654321' }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>
  f.deps.readHistory = async () => [{
    id: 101, direction: 'inbound', content: null, messageType: 'audio', mediaUrl: 'wa-media:1234567890',
    sendState: null, externalId: null, createdAt: new Date('2026-10-08T12:00:00Z'),
  }]
  let transcription: { companyId: number; messageId: number; value: string } | null = null
  f.deps.persistInboundAudioTranscription = async (companyId, messageId, value) => { transcription = { companyId, messageId, value } }
  f.deps.generate = async opts => {
    assert.equal(opts.mensagem, '[áudio recebido]')
    assert.equal(opts.audioMediaId, '1234567890')
    assert.equal(opts.phoneNumberId, '10987654321')
    return { ok: true, resposta: { ok: true, status: 'ok', resposta: 'Entendi.', transcricao: 'Quero agendar.' } }
  }

  await generateAndSendAiReply(20, f.deps)
  assert.deepEqual(transcription, { companyId: 7, messageId: 101, value: 'Quero agendar.' })
})


test('intentos falhos, pendentes ou incertos não viram falas no histórico nem no detector', async () => {
  const f = fixture()
  const read = f.deps.readHistory
  const old = new Date('2026-10-08T11:00:00Z')
  f.deps.readHistory = async (...args) => [...await read(...args),
    ...['failed', 'pending', 'uncertain'].map((sendState, index) => ({ id: 90 + index, direction: 'outbound', content: 'Nunca enviado', messageType: 'text', mediaUrl: null, sendState, externalId: null, createdAt: old })),
    { id: 80, direction: 'outbound', content: 'Enviado e aceito', messageType: 'text', mediaUrl: null, sendState: 'accepted', externalId: 'provider-id', createdAt: old },
    { id: 70, direction: 'outbound', content: 'Histórico legado comprovado', messageType: 'text', mediaUrl: null, sendState: null, externalId: 'legacy-provider-id', createdAt: old },
  ]
  f.deps.detectBot = lines => { assert.equal(lines.some(line => line.text === 'Nunca enviado'), false); return { bot: false, sinais: [], pontos: 0, msgsLead: 1 } }
  f.deps.generate = async opts => {
    assert.deepEqual(opts.historico.map(turn => turn.text), ['Histórico legado comprovado', 'Enviado e aceito'])
    return { ok: true, resposta: { ok: true, status: 'ok', resposta: 'Resposta' } }
  }
  await generateAndSendAiReply(20, f.deps)
  assert.equal(f.counts().transportCount, 1)
})

test('agenda real revalida pausa depois de buscar slots e antes de marcar', async () => {
  let paused = false
  let booked = 0
  const result = await executarAcaoDetectada({
    acao: { tipo: 'book', nome: 'Teste', email: 'teste@example.com', start: '2030-01-10T15:00:00Z', end: '2030-01-10T15:30:00Z' },
    textoVisivel: 'Marcado', telefone: '5511999000011', nomeContato: 'Teste', state: {},
  }, {
    now: () => new Date('2026-10-08T00:00:00Z'),
    buscarSlotsFn: async () => { paused = true; return { ok: true, horarios: [{ start: '2030-01-10T15:00:00Z', end: '2030-01-10T15:30:00Z' }] } },
    marcarReuniaoFn: async () => { booked++; return { ok: true, event_id: 'bad' } },
    beforeExternalEffect: async () => !paused,
  })
  assert.equal(booked, 0)
  assert.deepEqual(result.novoState, {})
  assert.notEqual(result.textoVisivel, 'Marcado')
})


test('Isabela resolve bela sem tocar Nina ou Amanda', async () => {
  const f = fixture()
  f.deps.readConfig = async () => ({ companyId: 7, aiSystemPrompt: 'gate', aiAgentKey: 'bela' }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>
  f.deps.readCompany = async () => ({ id: 7, slug: 'isabela-fanini' }) as Awaited<ReturnType<AiReplyDependencies['readCompany']>>
  let resolvedBot = ''
  let sender = ''
  f.deps.generate = async opts => {
    resolvedBot = opts.bot
    return { ok: true, resposta: { ok: true, status: 'ok', resposta: 'Resposta Bela' } }
  }
  const send = f.deps.send
  f.deps.send = async input => {
    sender = input.senderName || ''
    return send(input)
  }

  await generateAndSendAiReply(20, f.deps)

  assert.equal(resolvedBot, 'bela')
  assert.equal(sender, 'Bela')
  assert.equal(f.counts().transportCount, 1)
})


// ---- Instagram: anexo/figurinha/compartilhamento é só registro e nunca vira a "mensagem atual" da IA ----
type HistoryRows = Awaited<ReturnType<AiReplyDependencies['readHistory']>>
const at = (minute: number) => new Date(Date.UTC(2026, 11, 12, 12, minute))
const row = (id: number, minute: number, over: Partial<HistoryRows[number]>): HistoryRows[number] => ({
  id, direction: 'inbound', content: null, messageType: 'text', mediaUrl: null, sendState: null, externalId: null, createdAt: at(minute), ...over,
})
function withChannel(f: ReturnType<typeof fixture>, channel: string, extra: Record<string, unknown> = {}) {
  const read = f.deps.readLead
  f.deps.readLead = async id => { const lead = await read(id); return lead && { ...lead, channel, ...extra } as Lead }
}
// histórico vem do mais novo para o mais antigo, como em readHistory
function withHistory(f: ReturnType<typeof fixture>, rows: HistoryRows) { f.deps.readHistory = async () => rows }
function spyGenerate(f: ReturnType<typeof fixture>) {
  const seen: { mensagem: string; historico: string[] }[] = []
  f.deps.generate = async opts => {
    seen.push({ mensagem: opts.mensagem, historico: opts.historico.map(turn => turn.text) })
    return { ok: true, resposta: { ok: true, status: 'ok', resposta: 'Resposta' } }
  }
  return seen
}

test('Instagram: texto seguido de figurinha continua respondendo ao texto', async () => {
  const f = fixture()
  withChannel(f, 'instagram')
  withHistory(f, [
    row(103, 5, { messageType: 'sticker', content: 'Enviou uma figurinha', mediaUrl: 'https://scontent.cdninstagram.com/s.png' }),
    row(102, 4, { messageType: 'sticker', content: 'Enviou um coração' }),
    row(100, 0, { content: 'Quanto custa o plano?' }),
  ])
  const seen = spyGenerate(f)
  await generateAndSendAiReply(20, f.deps)
  assert.deepEqual(seen, [{ mensagem: 'Quanto custa o plano?', historico: [] }])
  assert.equal(f.intent()?.clientRequestId, 'ai-reply:7:20:100')
  assert.equal(f.counts().transportCount, 1)
})

test('Instagram: figurinha ANTES do texto continua no histórico e o texto é a mensagem atual', async () => {
  const f = fixture()
  withChannel(f, 'instagram')
  withHistory(f, [row(101, 5, { content: 'Oi, tudo bem?' }), row(100, 0, { messageType: 'share', content: 'Compartilhou um reel: https://www.instagram.com/reel/x/' })])
  const seen = spyGenerate(f)
  await generateAndSendAiReply(20, f.deps)
  assert.deepEqual(seen, [{ mensagem: 'Oi, tudo bem?', historico: ['Compartilhou um reel: https://www.instagram.com/reel/x/'] }])
})

test('Instagram: só figurinha (ou imagem, vídeo, arquivo, compartilhamento, não suportado) não aciona a IA nem envia nada', async () => {
  for (const messageType of ['image', 'video', 'sticker', 'share', 'unsupported', 'document']) {
    const f = fixture()
    withChannel(f, 'instagram')
    withHistory(f, [row(100, 0, { messageType, content: 'Enviou algo' })])
    const seen = spyGenerate(f)
    await generateAndSendAiReply(20, f.deps)
    assert.equal(seen.length, 0, messageType)
    assert.deepEqual(f.counts(), { generateCount: 0, actionCount: 0, sendCount: 0, transportCount: 0, releaseCount: 1 }, messageType)
    assert.equal(f.audit().length, 0, messageType)
  }
})

test('Instagram: só figurinha depois de uma resposta já enviada não gera nova resposta', async () => {
  const f = fixture()
  withChannel(f, 'instagram')
  withHistory(f, [
    row(102, 6, { messageType: 'sticker', content: 'Enviou uma figurinha' }),
    row(101, 5, { direction: 'outbound', content: 'Custa R$ 100', sendState: 'accepted', externalId: 'ig-out-1' }),
  ])
  const seen = spyGenerate(f)
  await generateAndSendAiReply(20, f.deps)
  assert.equal(seen.length, 0)
  assert.equal(f.counts().transportCount, 0)
})

test('Instagram: lead de anúncio com 1ª mensagem em anexo continua acionando a IA (texto de sempre)', async () => {
  const f = fixture()
  withChannel(f, 'instagram', { trackingSource: 'instagram_ad' })
  withHistory(f, [row(100, 0, { messageType: 'image', content: 'Vim do anúncio do Instagram e quero saber mais.', mediaUrl: 'https://scontent.cdninstagram.com/a.jpg' })])
  const seen = spyGenerate(f)
  await generateAndSendAiReply(20, f.deps)
  assert.deepEqual(seen, [{ mensagem: 'Vim do anúncio do Instagram e quero saber mais.', historico: [] }])
  assert.equal(f.counts().transportCount, 1)
})

test('Instagram: lead de anúncio com texto e depois figurinha responde ao texto, não à figurinha', async () => {
  const f = fixture()
  withChannel(f, 'instagram', { trackingSource: 'instagram_ad' })
  withHistory(f, [row(101, 5, { messageType: 'sticker', content: 'Enviou uma figurinha' }), row(100, 0, { content: 'Quero saber o preço' })])
  const seen = spyGenerate(f)
  await generateAndSendAiReply(20, f.deps)
  assert.deepEqual(seen.map(item => item.mensagem), ['Quero saber o preço'])
})

test('WhatsApp e demais canais: comportamento igual ao de antes (mídia e figurinha continuam sendo a mensagem atual)', async () => {
  for (const [channel, messageType] of [['whatsapp', 'sticker'], ['whatsapp', 'image'], ['whatsapp', 'document'], ['whatsapp', 'video'], ['email', 'image']] as const) {
    const f = fixture()
    withChannel(f, channel)
    withHistory(f, [row(101, 5, { messageType, content: null }), row(100, 0, { content: 'Texto anterior' })])
    const seen = spyGenerate(f)
    await generateAndSendAiReply(20, f.deps)
    assert.deepEqual(seen, [{ mensagem: `[${messageType}]`, historico: ['Texto anterior'] }], `${channel}/${messageType}`)
    assert.equal(f.intent()?.clientRequestId, 'ai-reply:7:20:101')
  }
  // mensagem de WhatsApp de um lead que hoje está marcado como instagram: a linha manda (channel da mensagem)
  const mixed = fixture()
  withChannel(mixed, 'instagram')
  withHistory(mixed, [row(101, 5, { messageType: 'image', content: 'foto do contrato', channel: 'whatsapp' }), row(100, 0, { content: 'oi', channel: 'instagram' })])
  const seen = spyGenerate(mixed)
  await generateAndSendAiReply(20, mixed.deps)
  assert.deepEqual(seen.map(item => item.mensagem), ['foto do contrato'])
})


test('Instagram: lead de anúncio que volta com anúncio + anexo é respondido pela mensagem NOVA (como na base)', async () => {
  const f = fixture()
  withChannel(f, 'instagram', { trackingSource: 'instagram_ad' })
  withHistory(f, [
    row(103, 10, { messageType: 'image', content: 'Vim do anúncio do Instagram e quero saber mais.', mediaUrl: 'https://scontent.cdninstagram.com/b.jpg' }),
    row(102, 5, { direction: 'outbound', content: 'Custa R$ 100', sendState: 'accepted', externalId: 'ig-out-1' }),
    row(100, 0, { content: 'Quero saber o preço' }),
  ])
  const seen = spyGenerate(f)
  await generateAndSendAiReply(20, f.deps)
  assert.deepEqual(seen, [{ mensagem: 'Vim do anúncio do Instagram e quero saber mais.', historico: ['Quero saber o preço', 'Custa R$ 100'] }])
  assert.equal(f.intent()?.clientRequestId, 'ai-reply:7:20:103')
})

test('Instagram: anúncio + anexo com texto do próprio lead também é a mensagem atual; figurinha e share (rótulo) depois dele não', async () => {
  const f = fixture()
  withChannel(f, 'instagram', { trackingSource: 'instagram_ad' })
  withHistory(f, [
    row(105, 12, { messageType: 'sticker', content: 'Enviou uma figurinha' }),
    row(104, 11, { messageType: 'share', content: 'Compartilhou um reel: https://www.instagram.com/reel/x/' }),
    row(103, 10, { messageType: 'image', content: 'Esse é o valor do anúncio?', mediaUrl: 'https://scontent.cdninstagram.com/b.jpg' }),
    row(100, 0, { content: 'Oi' }),
  ])
  const seen = spyGenerate(f)
  await generateAndSendAiReply(20, f.deps)
  assert.deepEqual(seen.map(item => item.mensagem), ['Esse é o valor do anúncio?'])
})

test('Instagram sem anúncio: imagem com texto do lead depois de um texto NÃO vira a mensagem atual (só registro)', async () => {
  const f = fixture()
  withChannel(f, 'instagram', { trackingSource: 'instagram_direct' })
  withHistory(f, [row(103, 10, { messageType: 'image', content: 'olha essa foto' }), row(100, 0, { content: 'Quanto custa?' })])
  const seen = spyGenerate(f)
  await generateAndSendAiReply(20, f.deps)
  assert.deepEqual(seen.map(item => item.mensagem), ['Quanto custa?'])
})

}
main().catch(error => { console.error(error); process.exitCode = 1 })
