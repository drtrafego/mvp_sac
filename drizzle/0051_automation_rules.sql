-- Migration 0051: regras e etapas da aba "Automações de venda" (fatias 2 e 3).
-- Só cria tabelas novas. Não altera nem apaga dado existente. Também é criada em ensureSchema().
-- Aplicar antes do código.
CREATE TABLE IF NOT EXISTS automation_rules (
  id SERIAL PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  platform TEXT,
  trigger_event TEXT NOT NULL,
  product_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'rascunho',
  send_window JSONB,
  stop_on JSONB NOT NULL DEFAULT '{"pagamento":true,"reembolso":true,"resposta":false}'::jsonb,
  max_per_contact_24h INTEGER NOT NULL DEFAULT 2,
  version INTEGER NOT NULL DEFAULT 1,
  revision INTEGER NOT NULL DEFAULT 1,
  created_by TEXT,
  updated_by TEXT,
  activated_by TEXT,
  activated_at TIMESTAMPTZ,
  paused_by TEXT,
  paused_at TIMESTAMPTZ,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT automation_rules_status_check CHECK (status IN ('rascunho','ativa','pausada','arquivada')),
  CONSTRAINT automation_rules_max_contact_check CHECK (max_per_contact_24h BETWEEN 1 AND 5),
  CONSTRAINT automation_rules_product_ids_array_check CHECK (jsonb_typeof(product_ids) = 'array'),
  CONSTRAINT automation_rules_id_company_unique UNIQUE (id, company_id)
);
CREATE INDEX IF NOT EXISTS automation_rules_company_trigger_status_idx
  ON automation_rules (company_id, trigger_event, status);
CREATE INDEX IF NOT EXISTS automation_rules_company_updated_idx
  ON automation_rules (company_id, updated_at);
CREATE TABLE IF NOT EXISTS automation_steps (
  id SERIAL PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  rule_id INTEGER NOT NULL,
  step_key UUID NOT NULL,
  position INTEGER NOT NULL,
  delay_minutes INTEGER NOT NULL,
  message_type TEXT NOT NULL,
  template_name TEXT,
  template_language TEXT,
  template_variables_map JSONB NOT NULL DEFAULT '{}'::jsonb,
  template_snapshot JSONB,
  content TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT automation_steps_rule_company_fk FOREIGN KEY (rule_id, company_id)
    REFERENCES automation_rules (id, company_id) ON DELETE CASCADE,
  CONSTRAINT automation_steps_type_check CHECK (message_type IN ('template','text')),
  CONSTRAINT automation_steps_position_check CHECK (position BETWEEN 1 AND 8),
  CONSTRAINT automation_steps_delay_check CHECK (delay_minutes BETWEEN 0 AND 43200)
);
CREATE INDEX IF NOT EXISTS automation_steps_rule_position_idx ON automation_steps (rule_id, position);
CREATE INDEX IF NOT EXISTS automation_steps_company_rule_idx ON automation_steps (company_id, rule_id);
