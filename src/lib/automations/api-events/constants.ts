// Constantes da API pública de eventos das Automações de venda (fatia 8).
// Arquivo puro sem imports para ser reutilizado pelo contrato, rotas e interface.

export const API_EVENT_RATE_LIMIT_PER_MINUTE = 120
export const API_EVENT_MAX_BODY_BYTES = 65536
export const API_EVENT_MAX_ERRORS = 20
export const API_EVENT_MAX_FUTURE_MS = 300000
export const API_EVENT_MAX_PAST_DAYS = 365
export const API_EVENT_TOKEN_PREFIX = 'sacev_'
export const API_EVENT_PLATFORM = 'api_propria' as const
export const API_EVENT_SOURCE = 'api_propria' as const
export const API_EVENT_ALLOWED_LOG_HEADERS = ['content-type', 'user-agent'] as const
