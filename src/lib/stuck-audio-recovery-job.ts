// Achado real da Luana (29/12/2026, lead 96997 da AutonomIA): quando chegam
// 2+ áudios em sequência rápida, cada webhook dispara generateAndSendAiReply
// via after() (route.ts do webhook WhatsApp). A 1ª invocação pega o lock
// por lead (ai_reply_lock_at, ai-reply.ts) e processa; a 2ª, que chega
// enquanto a 1ª ainda está rodando, falha o lock e simplesmente retorna
// (ai-reply-flow.ts:220) — sem fila, sem retry. O áudio que ficou "para
// trás" nunca é transcrito nem respondido: fica com content NULL pra
// sempre. Este job é a rede de segurança: localiza esses leads e chama de
// novo a MESMA função de resposta (generateAndSendAiReply), que relê o
// histórico, acha a mensagem inbound mais recente de verdade e, se ainda
// for esse áudio travado, transcreve e responde — sem duplicar nada, porque
// reaproveita o lock e a lógica normal do fluxo.
//
// Limite real (achado do qa, 29/12/2026): em rajada de 3+ áudios no MESMO
// payload da Meta, só o mais recente volta a ser "o último inbound" —
// os áudios anteriores ficam travados e nunca mais são "o último", então
// nunca são escolhidos pra reprocesso (reabri-los pisaria numa conversa que
// já seguiu adiante). Esses casos permanecem no resumo como órfãos, mas não
// geram alerta Telegram: a notificação foi desativada para cessar o spam.
import postgres from 'postgres'
import { sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { generateAndSendAiReply } from '@/lib/ai-reply'

const STUCK_AUDIO_ORPHAN_NOTIFIED_EVENT_TYPE = 'stuck_audio_orphan_notified'

export const CRON_STUCK_AUDIO_RECOVERY_ADVISORY_LOCK_KEY = 77422005
// Folga real sobre a janela de expiração do lock (3 min, ai-reply.ts) —
// achado do qa: usar o mesmo número faria o job disputar o lock contra a
// própria tentativa original ainda em expiração no limite exato.
export const STUCK_AUDIO_MIN_AGE_MINUTES = 5
// Não reprocessa áudio muito antigo: sinal de outra causa (lead morto,
// número trocado), não desta corrida.
export const STUCK_AUDIO_MAX_AGE_HOURS = 6
// Conservador de propósito (achado do qa): cada generateAndSendAiReply pode
// chamar a ponte de IA, que tem timeout de até 150s (ai-bridge.ts); um lote
// grande processado em sequência estoura o maxDuration=60 do cron bem antes
// de chegar a 50. O orçamento de tempo abaixo é a proteção real; este limite
// é só o teto superior de candidatos buscados por execução.
export const STUCK_AUDIO_BATCH_LIMIT = 10
// Pára o loop e deixa o resto pra próxima corrida (5 em 5 min) em vez de
// arriscar ser interrompido no meio pelo timeout da função — nesse corte, o
// finally que libera o lock por lead (ai-reply-flow.ts) pode não rodar, e o
// próprio job reproduziria por alguns minutos o sintoma que existe pra corrigir.
export const STUCK_AUDIO_RUN_BUDGET_MS = 45_000

export interface StuckAudioRecoveryJobResult {
  found: number
  recovered: number
  stillStuck: number[]
  orphaned: number[]
  budgetExceeded: boolean
}

function unwrapExecRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[]
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: T[] }).rows
  }
  return []
}

export async function tryAcquireStuckAudioRecoveryLock(): Promise<ReturnType<typeof postgres> | null> {
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error('DATABASE_URL não configurado para advisory lock')
  const client = postgres(databaseUrl, { max: 1, idle_timeout: 60, prepare: false })
  try {
    const [row] = await client<{ locked: boolean }[]>`
      SELECT pg_try_advisory_lock(${CRON_STUCK_AUDIO_RECOVERY_ADVISORY_LOCK_KEY}) AS locked
    `
    if (row?.locked === true) return client
    await client.end({ timeout: 1 })
    return null
  } catch (err) {
    await client.end({ timeout: 1 }).catch(() => {})
    throw err
  }
}

export async function releaseStuckAudioRecoveryLock(client: ReturnType<typeof postgres>): Promise<void> {
  try {
    await client`SELECT pg_advisory_unlock(${CRON_STUCK_AUDIO_RECOVERY_ADVISORY_LOCK_KEY})`
  } catch (err) {
    console.error('[cron/stuck-audio-recovery] ALERTA: falha ao liberar advisory lock', err)
  } finally {
    await client.end({ timeout: 1 }).catch(() => {})
  }
}

interface StuckAudioCandidate {
  messageId: number
  leadId: number
  companyId: number
  phone: string
  // true = o áudio travado ainda é o último inbound do lead (seguro reprocessar).
  // false = o lead já tem inbound mais novo por cima (órfão: avisar, não reprocessar).
  recoverable: boolean
}

async function findStuckAudioCandidates(): Promise<StuckAudioCandidate[]> {
  const result = await db.execute(sql`
    with candidatos as (
      select wm.id as message_id, wm.lead_id, wm.company_id, wm.phone,
        wm.created_at as stuck_at, ultimo.id as ultimo_inbound_id
      from whatsapp_messages wm
      join settings s on s.company_id = wm.company_id
      join lateral (
        select latest.id
        from whatsapp_messages latest
        where latest.lead_id = wm.lead_id and latest.direction = 'inbound'
        order by latest.created_at desc, latest.id desc
        limit 1
      ) ultimo on true
      where wm.direction = 'inbound'
        and wm.message_type = 'audio'
        and coalesce(btrim(wm.content), '') = ''
        and wm.lead_id is not null
        and nullif(btrim(s.ai_system_prompt), '') is not null
        and nullif(btrim(s.ai_agent_key), '') is not null
        and wm.created_at < now() - make_interval(mins => ${STUCK_AUDIO_MIN_AGE_MINUTES})
        and wm.created_at > now() - make_interval(hours => ${STUCK_AUDIO_MAX_AGE_HOURS})
        and not exists (
          select 1 from sac_audit_events e
          where e.type = ${STUCK_AUDIO_ORPHAN_NOTIFIED_EVENT_TYPE}
            and e.reference_type = 'whatsapp_message'
            and e.reference_id = wm.id::text
        )
      order by (wm.id = ultimo.id) desc, wm.created_at asc, wm.id asc
      limit ${STUCK_AUDIO_BATCH_LIMIT}
    )
    select message_id, lead_id, company_id, phone,
      (message_id = ultimo_inbound_id) as recoverable
    from candidatos
    order by stuck_at asc, message_id asc
  `)
  return unwrapExecRows<{
    message_id: number
    lead_id: number
    company_id: number
    phone: string
    recoverable: boolean
  }>(result).map(r => ({
    messageId: r.message_id,
    leadId: r.lead_id,
    companyId: r.company_id,
    phone: r.phone,
    recoverable: r.recoverable,
  }))
}

async function findStillStuckMessageIds(messageIds: number[]): Promise<Set<number>> {
  if (messageIds.length === 0) return new Set()
  const result = await db.execute(sql`
    select id
    from whatsapp_messages
    where id in (${sql.join(messageIds.map(id => sql`${id}`), sql`, `)})
      and direction = 'inbound'
      and message_type = 'audio'
      and coalesce(btrim(content), '') = ''
  `)
  return new Set(unwrapExecRows<{ id: number }>(result).map(row => row.id))
}

async function claimOrphanNotification(candidate: StuckAudioCandidate): Promise<boolean> {
  const result = await db.execute(sql`
    insert into sac_audit_events (
      company_id, lead_id, type, actor_type, reference_type, reference_id, payload
    )
    select ${candidate.companyId}, ${candidate.leadId}, ${STUCK_AUDIO_ORPHAN_NOTIFIED_EVENT_TYPE},
      'system', 'whatsapp_message', ${String(candidate.messageId)},
      jsonb_build_object('state', 'claimed_before_send', 'messageId', cast(${candidate.messageId} as integer))
    where not exists (
      select 1 from sac_audit_events
      where type = ${STUCK_AUDIO_ORPHAN_NOTIFIED_EVENT_TYPE}
        and reference_type = 'whatsapp_message'
        and reference_id = ${String(candidate.messageId)}
    )
    on conflict do nothing
    returning id
  `)
  return unwrapExecRows<{ id: number }>(result).length > 0
}

export async function runStuckAudioRecoveryJob(
  budgetMs: number = STUCK_AUDIO_RUN_BUDGET_MS,
): Promise<StuckAudioRecoveryJobResult> {
  const startedAt = Date.now()
  const candidates = await findStuckAudioCandidates()
  const recoverableCandidates = candidates.filter(c => c.recoverable)
  const recoverableIds = [...new Set(recoverableCandidates.map(c => c.leadId))]
  const orphanedCandidates = candidates.filter(c => !c.recoverable)
  const orphaned = [...new Set(orphanedCandidates.map(c => c.leadId))]

  const stillStuck: number[] = []
  let budgetExceeded = false
  const processed: { leadId: number; messageId: number }[] = []
  for (const leadId of recoverableIds) {
    if (Date.now() - startedAt > budgetMs) {
      budgetExceeded = true
      break
    }
    try {
      await generateAndSendAiReply(leadId)
      const candidate = recoverableCandidates.find(c => c.leadId === leadId)
      if (candidate) processed.push({ leadId, messageId: candidate.messageId })
    } catch (err) {
      console.error('[cron/stuck-audio-recovery] falha ao reprocessar lead', { leadId, err })
      stillStuck.push(leadId)
    }
  }

  const recheckIds = await findStillStuckMessageIds(processed.map(item => item.messageId))
  stillStuck.push(...processed.filter(item => recheckIds.has(item.messageId)).map(item => item.leadId))
  const recovered = processed.filter(item => !recheckIds.has(item.messageId)).length

  return {
    found: candidates.length,
    recovered,
    stillStuck,
    orphaned,
    budgetExceeded,
  }
}
