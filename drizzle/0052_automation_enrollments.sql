-- Migration 0052: inscrições do motor das Automações de venda (fatia 4) e colunas de ligação em message_jobs.
-- Só cria objetos novos e colunas opcionais. Não altera nem apaga dado existente. Também é criada em ensureSchema().
-- Aplicar ANTES do código (o cron lê todas as colunas de message_jobs).
CREATE TABLE IF NOT EXISTS automation_enrollments (
  id SERIAL PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  rule_id INTEGER NOT NULL,
  rule_version INTEGER NOT NULL,
  lead_id INTEGER NOT NULL REFERENCES recovery_leads(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  trigger_event TEXT NOT NULL,
  phone TEXT NOT NULL,
  transaction_id TEXT,
  product_external_id TEXT,
  event_key TEXT NOT NULL,
  event_occurred_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'ativa',
  stop_reason TEXT,
  stopped_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT automation_enrollments_rule_company_fk FOREIGN KEY (rule_id, company_id)
    REFERENCES automation_rules (id, company_id) ON DELETE CASCADE,
  CONSTRAINT automation_enrollments_status_check CHECK (status IN ('ativa','concluida','interrompida')),
  CONSTRAINT automation_enrollments_stop_reason_check CHECK (status <> 'interrompida' OR stop_reason IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS automation_enrollments_rule_phone_event_unique
  ON automation_enrollments (rule_id, phone, event_key);
CREATE INDEX IF NOT EXISTS automation_enrollments_company_phone_status_idx
  ON automation_enrollments (company_id, phone, status);
CREATE INDEX IF NOT EXISTS automation_enrollments_company_tx_idx
  ON automation_enrollments (company_id, transaction_id) WHERE transaction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS automation_enrollments_rule_created_idx
  ON automation_enrollments (company_id, rule_id, created_at);
ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS automation_rule_id INTEGER REFERENCES automation_rules(id) ON DELETE SET NULL;
ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS automation_step_id INTEGER;
ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS automation_enrollment_id INTEGER REFERENCES automation_enrollments(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS message_jobs_automation_enrollment_idx
  ON message_jobs (automation_enrollment_id) WHERE automation_enrollment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS message_jobs_automation_rule_created_idx
  ON message_jobs (automation_rule_id, created_at) WHERE automation_rule_id IS NOT NULL;
