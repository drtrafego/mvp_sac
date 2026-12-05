// Constantes centrais do motor das Automações de venda (fatia 4).
// Mantido propositalmente sem imports para ser seguro importar do cron, das rotas e dos testes puros.

// Identificador exclusivo dos jobs criados pelo motor novo em message_jobs.job_type.
export const AUTOMATION_JOB_TYPE = 'automation_step'

// Prefixo exclusivo da chave de idempotência para nunca colidir com isabela:, pix_followup_60m: ou boleto_followup_immediate:.
export const AUTOMATION_IDEMPOTENCY_PREFIX = 'auto:'

// Variável de ambiente que lista os IDs das empresas habilitadas no motor (vazia = motor desligado para todos).
export const AUTOMATION_ENGINE_COMPANIES_ENV = 'AUTOMATION_ENGINE_COMPANY_IDS'

// Empresas bloqueadas em código para nunca entrarem no motor novo, mesmo se o ID aparecer na variável (isolamento da Isabela).
export const AUTOMATION_EXCLUDED_COMPANY_SLUGS = ['isabela-fanini'] as const

// Teto de jobs do motor por execução do cron para proteger o maxDuration de 60 s.
export const MAX_AUTOMATION_JOBS_PER_RUN = 20

// Tolerância máxima de atraso de uma etapa antes de ser considerada velha demais e pulada na inscrição.
export const STALE_EVENT_GRACE_MINUTES = 60

// Piso mínimo de espera da primeira etapa em gatilhos de recuperação, igual ao legado da Hotmart.
export const MIN_FIRST_RECOVERY_DELAY_MINUTES = 30

// Intervalo mínimo entre o envio de uma etapa e a etapa seguinte da mesma inscrição.
export const MIN_STEP_SPACING_MINUTES = 5

// Fatia 10 (decisão do dono, 05/12/2026): não existe mais horário global de envio. Cada automação tem a sua janela
// opcional (send_window) e, sem janela, não há restrição de horário.

// "Pausar tudo": automação atrasada além desta tolerância (minutos) é espalhada quando a empresa reativa tudo.
export const AUTOMATION_UNPAUSE_TOLERANCE_MINUTES = 60

// Intervalo (minutos) entre um envio e o seguinte ao espalhar as automações atrasadas pela pausa. Nunca rajada.
export const AUTOMATION_UNPAUSE_SPREAD_MINUTES = 2

// Escopo de parada quando chega pagamento: 'produto' para só o mesmo produto ou transação; 'telefone' imita o legado (S1).
export const AUTOMATION_STOP_SCOPE: 'produto' | 'telefone' = 'produto'

// Carrinho abandonado nasce bloqueado por padrão até decisão explícita de liberação (S2).
export const AUTOMATION_CART_ENABLED = false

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
] as const

export type AutomationBlockCode = (typeof AUTOMATION_BLOCK_CODES)[number]
