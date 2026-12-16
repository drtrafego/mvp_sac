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
 */
export async function notifyGastaoNovoLeadAutonomia(lead: { name: string | null; phone: string }): Promise<void> {
  const nome = lead.name?.trim() || 'sem nome'
  await sendTelegramToGastao(`Novo lead na AutonomIA (WhatsApp): ${nome} — ${lead.phone}`)
}
