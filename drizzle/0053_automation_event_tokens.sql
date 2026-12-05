-- Migration 0053: chaves da API de eventos das Automações de venda (fatia 8).
-- Só cria tabela e índices novos. Não altera nem apaga dado existente.
-- Também é criada em ensureSchema() em src/lib/db/index.ts.

CREATE TABLE IF NOT EXISTS automation_event_tokens (
  id SERIAL PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ativo',
  exige_consentimento BOOLEAN NOT NULL DEFAULT TRUE,
  rate_window_start TIMESTAMPTZ,
  rate_count INTEGER NOT NULL DEFAULT 0,
  last_used_at TIMESTAMPTZ,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  CONSTRAINT automation_event_tokens_status_check CHECK (status IN ('ativo','revogado'))
);

CREATE UNIQUE INDEX IF NOT EXISTS automation_event_tokens_hash_unique
  ON automation_event_tokens (token_hash);

CREATE UNIQUE INDEX IF NOT EXISTS automation_event_tokens_company_active_unique
  ON automation_event_tokens (company_id)
  WHERE status = 'ativo';
