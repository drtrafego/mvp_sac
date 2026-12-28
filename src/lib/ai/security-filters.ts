// Travas de segurança que sobraram do lado do SAC depois da mudança de
// arquitetura (19/09/2026): a geração de texto passou a vir da ponte da
// Luana (ai-bridge.ts), que já aplica as travas de vazamento/sinal interno
// do receiver.py antes de devolver a resposta. O que fica aqui é só a trava
// que depende de uma informação que SÓ o SAC tem, que é o resultado real da
// chamada à API de agenda: nunca deixar a fala anunciar "fechado!" quando a
// reunião não existe de verdade (ver src/lib/ai/agenda-actions.ts).
//
// Origem e histórico completo de cada regra em
// /opt/gastaomatos/luana/whatsapp_bridge/receiver.py (FECHAMENTO_RE,
// texto_pede_dados, texto_de_recusa).

const FECHAMENTO_RE =
  /(fechad[oa]|agendad[oa]|marcad[oa]|reservad[oa]|guardad[oa]|separad[oa]|garantid[oa]|confirmad[oa]|bloquei|reservei|agendei|marquei|deixei separ|(?:t[áa]|est[áa])\s+na\s+(?:minha\s+)?agenda|na\s+agenda\s+d[oe])/i

// A fala não pode anunciar fechamento quando o evento não existe de verdade
// (sem e-mail ainda, ou a API de agenda recusou).
export function pareceFechamento(texto: string): boolean {
  return FECHAMENTO_RE.test(texto || '')
}

export function textoPedeDados(nome?: string | null): string {
  const n = (nome || '').trim()
  if (n) {
    return `Ah, ${n}, tudo bem? 😊 Pra eu marcar e te enviar o convite do Google Meet, qual é o seu e-mail?`
  }
  return 'Por favor, preciso do seu nome e do seu e-mail pra eu marcar e te enviar o convite do Google Meet.'
}

// Achado real do Gastão/Luana (28/12/2026, caso Eliana Gratão, lead 96997):
// depois do marcarReuniao/remarcarReuniao voltar OK de verdade, a fala
// visível que ia pro lead continuava sendo o texto da ponte GERADO ANTES de
// saber o resultado real (ex. "falta só confirmar o sistema registrar com
// seu e-mail") — nunca uma confirmação de fato. Substitui a fala inteira
// quando a agenda confirma de verdade, com dia/hora em Brasília e a duração
// real do slot (não fixa; cada empresa pode configurar outra duração em
// `AGENDA_SLOT_MINUTES`). O link do Google Meet não é citado literalmente
// aqui porque a API de agenda não devolve esse link pro SAC hoje — o convite
// por e-mail do Google Calendar já carrega o link sozinho.
export function textoConfirmacaoAgenda(opts: { start: string; end: string; email: string; remarcado?: boolean }): string {
  const inicio = new Date(opts.start)
  const fim = new Date(opts.end)
  const diaSemana = inicio.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', weekday: 'long' })
  const diaMes = inicio.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' })
  const hora = inicio.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })
  const duracaoMin = Math.round((fim.getTime() - inicio.getTime()) / 60_000)
  const duracao = duracaoMin >= 60 && duracaoMin % 60 === 0
    ? `${duracaoMin / 60} hora${duracaoMin === 60 ? '' : 's'}`
    : `${duracaoMin} minutos`
  const verbo = opts.remarcado ? 'Remarquei' : 'Prontinho, marquei'
  return `${verbo} pra ${diaSemana}, ${diaMes} às ${hora} (horário de Brasília), uma call de ${duracao}. Já mandei o convite com o link do Google Meet pro seu e-mail (${opts.email}).`
}

// Substitui a fala inteira quando a agenda recusa ou falha: nunca deixa ir
// junto o "fechado!" de uma reserva que não nasceu.
export function textoDeRecusa(erro?: string | null): string {
  switch (erro) {
    case 'horario_no_passado':
      return 'Esse horário já passou 😅 Me escolhe outro dos que eu te mandei que eu registro agora mesmo pra você.'
    case 'antecedencia_insuficiente':
      return 'Esse já ficou em cima da hora pra eu garantir direito. Me escolhe outro dos que te mandei que eu registro na hora.'
    case 'horario_ocupado':
    case 'horario_invalido':
    case 'slot_invalido':
    case 'data_e_feriado':
    case 'data_bloqueada':
      return 'Opa, esse horário acabou de sair da agenda. Me fala outro dos que te passei que eu registro na hora pra você.'
    case 'email_obrigatorio':
      return 'Pra eu marcar e te enviar o convite do Google Meet, me passa por favor o seu e-mail.'
    default:
      // Pedido do Gastão (27/12/2026, via Luana): falha de infra na consulta
      // da agenda (ex. API fora do ar) não pode soar como horário ocupado.
      // Cai aqui todo motivo que não é um dos códigos nomeados acima
      // (inclui 'agenda_indisponivel' e qualquer erro bruto da API real).
      return 'Deu uma instabilidade aqui agora pra confirmar isso na agenda. Deixa que eu confirmo esse horário em instantes e te aviso por aqui mesmo.'
  }
}
