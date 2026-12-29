// Aviso interno ao Gastão por Telegram quando eventos específicos acontecem
// em produção. Não é o bot de atendimento: é o canal pessoal dele
// (@carlos_gastao_bot), usado só para ele ser avisado de algo que só ele
// decide. Nunca lança erro para quem chamou: um aviso que falha não pode
// derrubar o webhook real.
const GASTAO_TELEGRAM_CHAT_ID = '761469173'

async function sendTelegramToGastao(text: string): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN
  if (!token) {
    console.error('[Telegram Notify] TELEGRAM_BOT_TOKEN ausente, aviso não enviado')
    return
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: GASTAO_TELEGRAM_CHAT_ID, text }),
    })
    if (!res.ok) {
      console.error('[Telegram Notify] Telegram recusou o envio', { status: res.status })
    }
  } catch (err) {
    console.error('[Telegram Notify] falha ao enviar aviso', err)
  }
}

/**
 * Pedido do Gastão em 16/12/2026 (mensagem de voz 16478): ele quer continuar
 * sabendo, pelo Telegram, toda vez que um lead novo chegar na AutonomIA pelo
 * WhatsApp, mesmo com a Nina mandando a abertura automática sozinha — ele
 * quer decidir se precisa falar com aquela pessoa também.
 *
 * Lead que veio de anúncio Meta NÃO passa mais por aqui: o cron
 * `vigia_lead_autonomia.py` (pedido de 11/12/2026, msg 16030) já avisa esse
 * caso com mais diagnóstico, e o Gastão pediu em 19/12/2026 (msg 16836,
 * resposta ao item "2" do vigia) pra manter só um aviso por lead — ver quem
 * chama esta função.
 */
export async function notifyGastaoNovoLeadAutonomia(lead: { name: string | null; phone: string }): Promise<void> {
  const nome = lead.name?.trim() || 'sem nome'
  await sendTelegramToGastao(`Novo lead na AutonomIA (WhatsApp): ${nome} — ${lead.phone}`)
}

/**
 * Mesmo critério "lead da campanha" do cron `vigia_lead_autonomia.py`
 * (CRITERIO), pra decidir ali e aqui exatamente o mesmo conjunto de leads.
 * Mudou num lugar, muda no outro.
 */
/**
 * Pedido do Gastão em 27/12/2026 (via Luana, depois do incidente do lead
 * 96262: nginx do Hermes com IP de container desatualizado derrubou a
 * checagem de agenda e a Nina disse "esse horário acabou de sair" pra um
 * horário livre): quando a consulta real de horários falha de verdade (502,
 * JSON inválido, API fora do ar), avisar na hora, não só logar.
 */
export async function notifyGastaoAgendaIndisponivel(opts: { telefone: string; motivo: string }): Promise<void> {
  await sendTelegramToGastao(
    `Agenda da Nina fora do ar: não deu pra confirmar horário pro lead ...${opts.telefone.slice(-4)} (motivo: ${opts.motivo}). Confira hermes.casaldotrafego.com/autonomia/agenda/slots.`,
  )
}

/**
 * Pedido da Luana (28/12/2026, incidente do lead 96997/Eliana): quando a
 * ponte de geração (gerarResposta) falha num turno que NÃO é a abertura do
 * lead de anúncio, o fluxo hoje só loga e sai em silêncio — ninguém sabe que
 * aquele lead ficou sem resposta. Mesmo padrão de notifyGastaoAgendaIndisponivel:
 * avisa na hora, não espera alguém notar no banco.
 */
export async function notifyGastaoRespostaIndisponivel(opts: { telefone: string; motivo: string; bot: string }): Promise<void> {
  await sendTelegramToGastao(
    `Nina (${opts.bot}) não respondeu: a ponte de geração falhou (motivo: ${opts.motivo}) pro lead ...${opts.telefone.slice(-4)}. Confira sac_audit_events (ai_reply_interpreted) e responda se precisar.`,
  )
}

/**
 * Achado do qa (29/12/2026, revisão do job stuck-audio-recovery-job.ts):
 * em rajada de 3+ áudios no mesmo payload da Meta, só o mais recente volta a
 * ser "o último inbound" do lead — os áudios anteriores ficam travados
 * (content nulo) e nunca mais são escolhidos pra reprocesso automático,
 * porque reabri-los pisaria numa conversa que já seguiu adiante. Em vez de
 * ficarem invisíveis, avisa aqui pra conferência manual.
 */
export async function notifyGastaoAudioTravadoSemRecuperacao(opts: { leadId: number; telefone: string }): Promise<void> {
  await sendTelegramToGastao(
    `Áudio travado sem reprocesso automático: lead ${opts.leadId} (...${opts.telefone.slice(-4)}) tem um áudio antigo sem transcrição que não é mais a mensagem mais recente da conversa (rajada de vários áudios seguidos). Confira o Inbox desse lead.`,
  )
}

export function isLeadFromMetaCampaign(lead: {
  trackingSource: string | null
  metaCampaignId: string | null
  metaLeadgenId: string | null
  metaFormId: string | null
  utmCampaign: string | null
}): boolean {
  return (
    ['meta_ads', 'instagram_ad', 'facebook_ad'].includes(lead.trackingSource ?? '') ||
    lead.metaCampaignId != null ||
    lead.metaLeadgenId != null ||
    lead.metaFormId != null ||
    Boolean(lead.utmCampaign)
  )
}
