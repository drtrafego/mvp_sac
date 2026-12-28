// Chave nova (AUTONOMIA_AD_LEAD_FULL_AI) pedida pelo Gastão em 27/12/2026, via
// Luana: lead de anúncio passa a receber a PRIMEIRA mensagem gerada de
// verdade pela Nina (com o anúncio no contexto), sem pausar depois, e cai na
// abertura fixa só se a geração falhar. A chave é lida uma vez na importação
// do módulo, por isso este teste fica isolado num arquivo próprio, com a
// variável de ambiente ligada ANTES de qualquer import (ver scripts para
// rodar: "node --experimental-test-module-mocks --import tsx --test
// scripts/sac-ai-reply-flow-ad-full-ai.test.ts").
process.env.AUTONOMIA_AD_LEAD_FULL_AI = 'true'

import assert from 'node:assert/strict'
import { test, mock } from 'node:test'
import type { AiReplyDependencies } from '../src/lib/ai/ai-reply-flow'
import type { BridgeRequestOptions } from '../src/lib/ai/ai-bridge'

const telegramRespostaIndisponivelCalls: Array<{ telefone: string; motivo: string; bot: string }> = []
mock.module('@/lib/db', { namedExports: { db: {} } })
mock.module('@/lib/ai/ai-bridge', { namedExports: { gerarResposta: async () => ({ ok: false, motivo: 'sem_config' }) } })
mock.module('@/lib/telegram-notify', { namedExports: {
  notifyGastaoAgendaIndisponivel: async () => {},
  notifyGastaoRespostaIndisponivel: async (opts: { telefone: string; motivo: string; bot: string }) => { telegramRespostaIndisponivelCalls.push(opts) },
} })
mock.module('@/lib/ai/bot-detector', { namedExports: { detectarBotDoOutroLado: () => ({ bot: false, sinais: [], pontos: 0, msgsLead: 1 }) } })
mock.module('@/lib/outbound-send', { namedExports: { sendOutboundForLead: async () => ({ ok: false, status: 502, message: null }) } })

async function main() {
const { generateAndSendAiReply } = await import('../src/lib/ai-reply')
const { AUTONOMIA_OPENING_MESSAGE, AUTONOMIA_OPENING_ONLY_AGENT_KEY, AUTONOMIA_AD_LEAD_FULL_AI_ENABLED } = await import('../src/lib/ai/ai-reply-flow')

assert.equal(AUTONOMIA_AD_LEAD_FULL_AI_ENABLED, true, 'a chave precisa estar ligada neste arquivo de teste')

type Lead = NonNullable<Awaited<ReturnType<AiReplyDependencies['readLead']>>>
type Intent = NonNullable<Awaited<ReturnType<AiReplyDependencies['readIntent']>>>

function fixture() {
  let lead = {
    id: 20, companyId: 7, phone: '5511999000011', name: 'Teste', botPaused: false, botPausedBy: null,
    botControlVersion: 1, aiScheduleState: null, channel: 'whatsapp', trackingSource: 'meta_ads',
    adName: 'IMG financeiro quadro branco 22/12',
    adsetName: '[WHATSAPP] [BR] [29-54] [PEQUENOS EMPRESARIOS] 22/12',
    metaAdId: '120212345678901234',
    ctwaClid: 'ARTesteClid123',
  } as Lead
  let intent: Intent | undefined
  let generateCount = 0
  let sendCount = 0
  let transportCount = 0
  let generateOk = true
  let lastGenerateOpts: BridgeRequestOptions | undefined
  const auditEvents: Array<{ type: string; payload?: Record<string, unknown> }> = []
  const deps: AiReplyDependencies = {
    acquireLock: async () => true,
    isCompanyPaused: async () => false,
    releaseLock: async () => {},
    readLead: async () => ({ ...lead }),
    readConfig: async () => ({ companyId: 7, aiSystemPrompt: 'gate', aiAgentKey: AUTONOMIA_OPENING_ONLY_AGENT_KEY }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>,
    readCompany: async () => ({ id: 7, slug: 'autonomia' }) as Awaited<ReturnType<AiReplyDependencies['readCompany']>>,
    readHistory: async () => [{
      id: 100, direction: 'inbound', content: 'Quero saber como funciona', messageType: 'text',
      mediaUrl: null, sendState: null, externalId: null, createdAt: new Date('2026-12-27T12:00:00Z'),
    }],
    readIntent: async () => intent,
    hasOtherConversationMessage: async () => false,
    persistSchedule: async (_lead, state) => { lead = { ...lead, aiScheduleState: state } },
    pauseIfUnchanged: async (_lead, version, reason) => {
      if (lead.botPaused || lead.botControlVersion !== version) return undefined
      lead = { ...lead, botPaused: true, botPausedBy: reason, botControlVersion: version + 1 }
      return { ...lead }
    },
    detectBot: () => ({ bot: false, sinais: [], pontos: 0, msgsLead: 1 }),
    generate: async (opts) => {
      generateCount++
      lastGenerateOpts = opts
      if (!generateOk) return { ok: false, motivo: 'erro' }
      return { ok: true, resposta: { ok: true, status: 'ok', resposta: 'Oi! Vi que você veio pelo anúncio do financeiro, me conta mais do seu negócio?' } }
    },
    executeAction: async opts => ({ textoVisivel: opts.textoVisivel, novoState: {} }),
    send: async input => {
      sendCount++
      intent = { id: 300, companyId: 7, leadId: 20, content: input.content, clientRequestId: input.clientRequestId, sendState: 'pending' } as Intent
      const allowed = !input.beforeTransport || await input.beforeTransport()
      if (!allowed) { intent = { ...intent, sendState: 'failed' }; return { ok: false, status: 409, message: intent } }
      transportCount++
      intent = { ...intent, sendState: 'accepted' }
      return { ok: true, status: 200, message: intent }
    },
    audit: async input => { auditEvents.push({ type: input.type, payload: input.payload }) },
  }
  return {
    deps,
    lead: () => lead,
    intent: () => intent,
    audit: () => auditEvents,
    setHasOtherConversationMessage: (value: boolean) => { deps.hasOtherConversationMessage = async () => value },
    setGenerateOk: (value: boolean) => { generateOk = value },
    lastGenerateOpts: () => lastGenerateOpts,
    counts: () => ({ generateCount, sendCount, transportCount }),
  }
}

test('chave ligada: lead de anúncio recebe a abertura gerada pela IA (não a fixa), com o anúncio no contexto, e não pausa', async () => {
  const f = fixture()
  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().generateCount, 1, 'tem que chamar a IA de verdade, não a abertura fixa')
  assert.notEqual(f.intent()?.content, AUTONOMIA_OPENING_MESSAGE)
  assert.match(f.intent()?.content ?? '', /anúncio do financeiro/)
  assert.equal(f.lead().botPaused, false, 'não pode pausar depois da abertura gerada')

  const sent = f.lastGenerateOpts()
  assert.ok(sent?.referral, 'precisa mandar referral pro bridge na abertura (contrato real confirmado pela Luana)')
  assert.equal(sent?.referral?.sourceId, '120212345678901234')
  assert.equal(sent?.referral?.headline, 'IMG financeiro quadro branco 22/12')
  assert.equal(sent?.referral?.body, '[WHATSAPP] [BR] [29-54] [PEQUENOS EMPRESARIOS] 22/12')
  assert.equal(sent?.referral?.ctwaClid, 'ARTesteClid123')
})

test('chave ligada: turno seguinte do mesmo lead de anúncio não repete o contexto do anúncio', async () => {
  const f = fixture()
  f.setHasOtherConversationMessage(true) // já existe conversa: não é mais abertura
  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().generateCount, 1)
  assert.equal(f.lastGenerateOpts()?.referral, undefined, 'turno seguinte não deve levar referral')
})

test('chave ligada: lead de post impulsionado (ad_name sem meta_ad_id) abre normal, mas sem referral — contrato exige source_id', async () => {
  // Achado do qa (27/12/2026): esse contrato (referral com source_id
  // obrigatório) é mais estreito que o campo antigo que eu tinha inventado
  // (que aceitava nome OU id). Lead de post impulsionado (click-to-whatsapp
  // via publicação, não anúncio puro) chega com ad_name preenchido e
  // meta_ad_id nulo (ver src/lib/whatsapp/ad-referral.ts). Decisão registrada
  // aqui: sem meta_ad_id não dá pra satisfazer o contrato da Luana (source_id
  // obrigatório), então esse lead abre pela IA normalmente, só sem o
  // referral — não é regressão, é o contrato real.
  const f = fixture()
  f.deps.readLead = async () => ({ ...f.lead(), metaAdId: null })
  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().generateCount, 1, 'mesmo sem meta_ad_id, o lead de anúncio ainda abre pela IA')
  assert.equal(f.lastGenerateOpts()?.referral, undefined, 'sem meta_ad_id não há como montar o referral (source_id obrigatório)')
})

test('chave ligada: Instagram de lead de anúncio não é bloqueado pelo portão de mineração', async () => {
  const f = fixture()
  f.deps.readLead = async () => ({ ...f.lead(), channel: 'instagram' })
  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().generateCount, 1, 'lead de anúncio no Instagram precisa passar, não ser pausado como "não é mineração"')
  assert.equal(f.lead().botPaused, false)
})

test('chave ligada: geração falha na abertura do lead de anúncio cai na abertura fixa como fallback', async () => {
  const f = fixture()
  f.setGenerateOk(false)
  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().generateCount, 1)
  assert.equal(f.counts().transportCount, 1, 'tem que mandar o fallback fixo mesmo com a IA falhando')
  // readHistory desta fixture manda "Quero saber como funciona"; pickAutonomiaOpeningMessage
  // reconhece essa frase e responde com a variante "como funciona", não a genérica.
  assert.match(f.intent()?.content ?? '', /assume tarefas como contratos/)
  assert.deepEqual(
    f.audit().map(e => e.type).filter(t => t.startsWith('autonomia_ad_lead_ai_failed')),
    ['autonomia_ad_lead_ai_failed_fallback_sent'],
  )
})

test('chave ligada: geração falha em turno SEGUINTE (não abertura) não manda a abertura fixa de novo, mas avisa o Gastão', async () => {
  telegramRespostaIndisponivelCalls.length = 0
  const f = fixture()
  f.setHasOtherConversationMessage(true)
  f.setGenerateOk(false)
  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().transportCount, 0, 'turno seguinte que falha fica em silêncio, não manda abertura fixa')
  assert.equal(telegramRespostaIndisponivelCalls.length, 1, 'incidente 96997/Eliana: esse caso específico precisa avisar o Gastão')
  assert.equal(telegramRespostaIndisponivelCalls[0].telefone, '5511999000011')
  assert.equal(telegramRespostaIndisponivelCalls[0].motivo, 'erro')
})

test('chave ligada: lead de OUTRO bot (Bela/Isabela) com trackingSource meta_ads não entra no atendimento de anúncio da AutonomIA nem recebe a fixa dela', async () => {
  // Achado do qa (27/12/2026): o cálculo original não olhava config.aiAgentKey,
  // só lead.trackingSource==='meta_ads' — qualquer bot com Meta Ads caía aqui.
  const f = fixture()
  f.deps.readConfig = async () => ({
    companyId: 7,
    aiSystemPrompt: 'gate',
    aiAgentKey: 'isabela-fanini',
  }) as Awaited<ReturnType<AiReplyDependencies['readConfig']>>
  f.setGenerateOk(false)
  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().transportCount, 0, 'lead de outro bot não pode receber a mensagem fixa da AutonomIA')
  assert.equal(f.intent(), undefined)
})

test('chave ligada: redelivery do webhook depois do fallback não manda a mensagem real em cima da fixa (sem dobrar)', async () => {
  // Achado do qa (27/12/2026): o fallback usava uma clientRequestId própria,
  // diferente da do fluxo normal (ai-reply:...), então o `existing`/retry do
  // fluxo normal nunca via que já tinha mandado a fixa — uma 2ª execução da
  // MESMA mensagem (redelivery), se a geração funcionasse dessa vez, mandava
  // as duas. Agora o fallback usa a mesma clientRequestId do fluxo normal.
  const f = fixture()
  f.setGenerateOk(false)
  await generateAndSendAiReply(20, f.deps) // 1ª execução: geração falha, manda a fixa (fallback)
  assert.equal(f.counts().transportCount, 1)
  assert.match(f.intent()?.content ?? '', /assume tarefas como contratos/)

  f.setGenerateOk(true) // 2ª execução (redelivery da MESMA mensagem): agora a geração funcionaria
  await generateAndSendAiReply(20, f.deps)

  assert.equal(f.counts().transportCount, 1, 'não pode mandar uma segunda mensagem pro mesmo turno de abertura')
  assert.equal(f.counts().generateCount, 1, 'redelivery não deve nem chamar a IA de novo, já tem intent gravado')
})
}

main()
