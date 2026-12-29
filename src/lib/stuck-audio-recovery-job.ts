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
// já seguiu adiante). Esses casos avisam o Gastão em vez de ficarem
// invisíveis (notifyGastaoAudioTravadoSemRecuperacao).
import postgres from 'postgres'
import { sql } from 'drizzle-orm'
import { db } from '@/lib/db'
import { generateAndSendAiReply } from '@/lib/ai-reply'
import { notifyGastaoAudioTravadoSemRecuperacao } from '@/lib/telegram-notify'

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
  leadId: number
  phone: string
  // true = o áudio travado ainda é o último inbound do lead (seguro reprocessar).
  // false = o lead já tem inbound mais novo por cima (órfão: avisar, não reprocessar).
  recoverable: boolean
}

async function findStuckAudioCandidates(): Promise<StuckAudioCandidate[]> {
  const result = await db.execute(sql`
    with candidatos as (
      select lead_id, max(phone) as phone, min(created_at) as oldest_stuck_at
      from whatsapp_messages
      where direction = 'inbound'
        and message_type = 'audio'
        and coalesce(btrim(content), '') = ''
        and lead_id is not null
        and created_at < now() - make_interval(mins => ${STUCK_AUDIO_MIN_AGE_MINUTES})
        and created_at > now() - make_interval(hours => ${STUCK_AUDIO_MAX_AGE_HOURS})
      group by lead_id
      order by oldest_stuck_at asc
      limit ${STUCK_AUDIO_BATCH_LIMIT}
    ),
    ultimo_inbound as (
      select distinct on (c.lead_id) c.lead_id, wm.message_type, wm.content
      from candidatos c
      join whatsapp_messages wm on wm.lead_id = c.lead_id and wm.direction = 'inbound'
      order by c.lead_id, wm.created_at desc, wm.id desc
    )
    select c.lead_id, c.phone,
      (ui.message_type = 'audio' and coalesce(btrim(ui.content), '') = '') as recoverable
    from candidatos c
    join ultimo_inbound ui on ui.lead_id = c.lead_id
    order by c.oldest_stuck_at asc
  `)
  return unwrapExecRows<{ lead_id: number; phone: string; recoverable: boolean }>(result)
    .map(r => ({ leadId: r.lead_id, phone: r.phone, recoverable: r.recoverable }))
}

export async function runStuckAudioRecoveryJob(
  budgetMs: number = STUCK_AUDIO_RUN_BUDGET_MS,
): Promise<StuckAudioRecoveryJobResult> {
  const startedAt = Date.now()
  const candidates = await findStuckAudioCandidates()
  const recoverableIds = candidates.filter(c => c.recoverable).map(c => c.leadId)
  const orphanedCandidates = candidates.filter(c => !c.recoverable)
  const orphaned = orphanedCandidates.map(c => c.leadId)

  for (const candidate of orphanedCandidates) {
    await notifyGastaoAudioTravadoSemRecuperacao({ leadId: candidate.leadId, telefone: candidate.phone }).catch(() => {})
  }

  const stillStuck: number[] = []
  let budgetExceeded = false
  const processed: number[] = []
  for (const leadId of recoverableIds) {
    if (Date.now() - startedAt > budgetMs) {
      budgetExceeded = true
      break
    }
    try {
      await generateAndSendAiReply(leadId)
      processed.push(leadId)
    } catch (err) {
      console.error('[cron/stuck-audio-recovery] falha ao reprocessar lead', { leadId, err })
      stillStuck.push(leadId)
    }
  }

  const recheck = processed.length > 0 ? await findStuckAudioCandidates() : []
  const recheckIds = new Set(recheck.map(c => c.leadId))
  const recovered = processed.filter(id => !recheckIds.has(id)).length

  return {
    found: candidates.length,
    recovered,
    stillStuck,
    orphaned,
    budgetExceeded,
  }
}
