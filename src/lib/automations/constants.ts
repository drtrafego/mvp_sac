// Constantes centrais do motor das Automações de venda (fatia 4).
// Mantido propositalmente sem imports para ser seguro importar do cron, das rotas e dos testes puros.

// Identificador exclusivo dos jobs criados pelo motor novo em message_jobs.job_type.
export const AUTOMATION_JOB_TYPE = 'automation_step'

// Prefixo exclusivo da chave de idempotência para nunca colidir com isabela:, pix_followup_60m: ou boleto_followup_immediate:.
export const AUTOMATION_IDEMPOTENCY_PREFIX = 'auto:'

// Variável de ambiente que lista os IDs das empresas habilitadas no motor (vazia = motor desligado para todos).
export const AUTOMATION_ENGINE_COMPANIES_ENV = 'AUTOMATION_ENGINE_COMPANY_IDS'

// Empresas bloqueadas em código para nunca entrarem no motor novo, mesmo se o ID aparecer na variável.
// A lista está VAZIA desde 08/12/2026 (dono: "isabela vai fazer parte da automações sim"): a Isabela Fanini entra no motor como
// qualquer outra empresa, quando o ID dela estiver em AUTOMATION_ENGINE_COMPANY_IDS. O mecanismo e o estado 'excluida' continuam
// existindo para uma futura empresa isolada: basta pôr o slug aqui. O tipo é explícito porque `[] as const` vira `readonly []` e
// o `.map`/`.some` sobre `never` não compilaria.
export const AUTOMATION_EXCLUDED_COMPANY_SLUGS: readonly string[] = []

// Plataformas que, para uma empresa, AINDA seguem no fluxo antigo: a rota do webhook dela nunca chama o motor para essa plataforma,
// então uma automação ativada ali jamais dispararia. A ativação é barrada (PLATAFORMA_NO_FLUXO_ANTIGO) para a tela não prometer o que
// não entrega. O mapa está VAZIO desde 10/12/2026 (dono: "pode fazer"): a rota da Kiwify da Isabela deixou de ter `if (!isIsabela)`
// ao redor de runAutomationEngineForPlatform e runAutomationStopsForPlatform, e esta entrada saiu JUNTO. Hoje nenhuma empresa tem
// plataforma presa ao fluxo antigo. O mecanismo (tipo, getPlatformsOnLegacyFlow e a barragem na ativação) continua existindo. Para
// prender de novo uma plataforma de uma empresa: pôr aqui `'slug-da-empresa': ['plataforma']` E o guard na rota do webhook daquela
// plataforma, SEMPRE juntos (se só um dos dois entrar, a tela promete automação que não dispara, ou o motor roda sem a tela saber).
// Chave: slug da empresa em minúsculas. Valor: plataformas (mesmos valores de ENGINE_PLATFORMS).
export const AUTOMATION_PLATFORMS_BLOCKED_BY_COMPANY: Readonly<Record<string, readonly string[]>> = {}

// Teto de jobs do motor por execução do cron para proteger o maxDuration de 60 s.
export const MAX_AUTOMATION_JOBS_PER_RUN = 20

// Tolerância máxima de atraso de uma etapa antes de ser considerada velha demais e pulada na inscrição.
export const STALE_EVENT_GRACE_MINUTES = 60

// Fatia 11 (dono, 05/12/2026: "eu não quero nada travado"): não existe mais piso de espera. A primeira etapa espera o que o dono
// escolher, inclusive 0 (sai na hora).

// Espaçamento SUGERIDO entre duas mensagens seguidas. Só vira AVISO na tela (validate.ts). O envio nunca espera por ele.
export const MIN_STEP_SPACING_MINUTES = 5

// Quando um passo anterior da mesma inscrição ainda está na fila (pendente ou em processamento), o seguinte tenta de novo depois
// deste intervalo. É só ORDEM (nunca sai antes do anterior), não é espaçamento.
export const STEP_ORDER_RETRY_MINUTES = 5

// Etapa "Verificar compra" (fatia 11): valor gravado em automation_steps.message_type e em message_snapshot.messageType.
export const AUTOMATION_VERIFY_STEP_TYPE = 'verify'

// Status final de um envio de verificação concluído sem encerrar a inscrição. Não usa 'sent' nem 'cancelled' porque os painéis do SAC
// contam esses dois globalmente.
export const AUTOMATION_VERIFY_DONE_STATUS = 'checked'

// Fatia 12 (fluxo em grafo): bloco de PERGUNTA ("a pessoa respondeu?" e "a pessoa tem a tag X?"). Valor gravado em
// automation_steps.message_type e em message_snapshot.messageType. A configuração da pergunta mora em automation_steps.content (JSON)
// e é copiada para message_snapshot.condition na hora de criar o envio.
export const AUTOMATION_CONDITION_STEP_TYPE = 'condition'

// Fatia 10 (decisão do dono, 05/12/2026): não existe mais horário global de envio. Cada automação tem a sua janela
// opcional (send_window) e, sem janela, não há restrição de horário.

// "Reativar tudo": envio de automação pendente e atrasado além desta tolerância curta (minutos) é DESCARTADO (apagado). Nunca é
// reenviado nem reespalhado (dono, 05/12/2026: "nada para trás, o que for para trás elimina"). Atraso até a tolerância é só fila
// normal do cron e segue como está.
export const AUTOMATION_UNPAUSE_DISCARD_TOLERANCE_MINUTES = 10

// Escopo de parada quando chega pagamento: 'produto' para só o mesmo produto ou transação; 'telefone' imita o legado (S1).
export const AUTOMATION_STOP_SCOPE: 'produto' | 'telefone' = 'produto'

// Carrinho abandonado nasce bloqueado por padrão até decisão explícita de liberação (S2).
export const AUTOMATION_CART_ENABLED = false

// Liberação POR EMPRESA do carrinho abandonado (dono, 10/12/2026, Telegram 15916: "pode liberar" para a Isabela). As demais
// empresas seguem bloqueadas pela constante global acima. Chave: slug da empresa em minúsculas.
export const AUTOMATION_CART_ENABLED_COMPANIES: ReadonlySet<string> = new Set(['isabela-fanini'])

/** Carrinho abandonado liberado para esta empresa? Global ligado ou slug na lista. Slug vazio/desconhecido = bloqueado. */
export function isCartEnabledForCompany(companySlug: string | null | undefined): boolean {
  if (AUTOMATION_CART_ENABLED) return true
  const slug = typeof companySlug === 'string' ? companySlug.trim().toLowerCase() : ''
  return slug !== '' && AUTOMATION_CART_ENABLED_COMPANIES.has(slug)
}

// Gatilhos de recuperação (precisam bater com isRecoveryTrigger() do catalog.ts para todos os 6 gatilhos).
export const RECOVERY_TRIGGERS = [
  'boleto_gerado',
  'pix_gerado',
  'carrinho_abandonado',
  'cartao_recusado',
  'compra_cancelada',
] as const

// Motivos válidos gravados em automation_enrollments.stop_reason quando status = 'interrompida'.
export type AutomationStopReason =
  | 'pagou'
  | 'reembolso'
  | 'opt_out'
  | 'opt_out_revisao'
  | 'respondeu'
  | 'substituida'
  | 'regra_inativa'
  | 'cancelado_fora_do_motor'
  | 'descartada_pela_pausa'

// Códigos estruturados gravados no prefixo "[codigo] mensagem" em message_jobs.error para leitura pelo histórico (fatia 6).
export const AUTOMATION_BLOCK_CODES = [
  'motor_desligado',
  'empresa_divergente',
  'inscricao_inexistente',
  'inscricao_encerrada',
  'regra_inativa',
  'snapshot_invalido',
  'lead_inexistente',
  'opt_out',
  'opt_out_revisao',
  'pagou',
  'reembolso',
  'respondeu',
  'substituida',
  'aguardando_passo_anterior',
  'limite_24h',
  'fora_da_janela',
  'janela_24h_meta',
  'provedor_sem_modelo',
  'provedor_desconhecido',
  'modelo_nao_aprovado',
  'variavel_sem_valor',
  'texto_vazio',
  'limite_por_execucao',
  'verificacao_falhou',
] as const

export type AutomationBlockCode = (typeof AUTOMATION_BLOCK_CODES)[number]
