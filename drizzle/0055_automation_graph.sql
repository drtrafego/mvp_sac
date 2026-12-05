-- Fatia 12 das Automações de venda: fluxo em GRAFO (blocos soltos, linhas, perguntas com saídas Sim e Não).
-- Documental: quem aplica de verdade é ensureSchema (src/lib/db/index.ts), com o mesmo SQL. Tudo idempotente: roda a cada deploy
-- sem efeito depois da primeira vez. Nenhuma linha existente muda: toda regra nasce com flow_schema_version = 1 (motor de fila de sempre).
--
-- 1. automation_rules: versão do desenho (1 = fila, 2 = grafo) e o próprio grafo (blocos, posições x/y, linhas). NULL = fluxo sem grafo salvo.
ALTER TABLE automation_rules ADD COLUMN IF NOT EXISTS flow_schema_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE automation_rules ADD COLUMN IF NOT EXISTS flow_graph JSONB;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'automation_rules_flow_version_check' AND conrelid = 'automation_rules'::regclass
  ) THEN
    ALTER TABLE automation_rules ADD CONSTRAINT automation_rules_flow_version_check
      CHECK (flow_schema_version IN (1, 2));
  END IF;
END
$$;

-- 2. automation_steps: a regra de tipo MANTÉM o nome automation_steps_type_check_v2 e passa a aceitar 'condition' (pergunta do grafo:
--    "respondeu?" e "tem a tag?"). Mesmo nome de propósito: o código da fatia 11 (que pode voltar num rollback) testa só pelo nome,
--    então com o mesmo nome ele não faz nada, e nunca existem duas regras de tipo ao mesmo tempo (nada de _v3).
--    Em banco novo, a 0054 cria a v2 sem 'condition' e este bloco a redefine em seguida. O arquivo drizzle/0054 NÃO muda.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'automation_steps_type_check_v2' AND conrelid = 'automation_steps'::regclass
      AND pg_get_constraintdef(oid) NOT LIKE '%condition%'
  ) THEN
    ALTER TABLE automation_steps DROP CONSTRAINT automation_steps_type_check_v2;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'automation_steps_type_check_v2' AND conrelid = 'automation_steps'::regclass
  ) THEN
    ALTER TABLE automation_steps ADD CONSTRAINT automation_steps_type_check_v2
      CHECK (message_type IN ('template','text','verify','condition'));
  END IF;
END
$$;

-- 3. message_jobs: de qual bloco do grafo o envio nasceu e por qual saída a pessoa seguiu ('saida', 'sim' ou 'nao'). NULL nos envios de fila.
ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS automation_node_key TEXT;
ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS automation_branch TEXT;

-- Um bloco nunca nasce duas vezes para a mesma inscrição (idempotência do avanço e do reconciliador). Parcial: não pesa nos envios antigos.
CREATE UNIQUE INDEX IF NOT EXISTS message_jobs_automation_node_unique
  ON message_jobs (automation_enrollment_id, automation_node_key)
  WHERE automation_node_key IS NOT NULL;

-- 4. Reconciliador do cron: inscrições ATIVAS por empresa, sem varrer as concluídas.
CREATE INDEX IF NOT EXISTS automation_enrollments_active_idx
  ON automation_enrollments (company_id, id)
  WHERE status = 'ativa';

-- ROLLBACK (manual, só depois de apagar ou converter as regras v2; ver Seção G do projeto):
--   1. Regras v2 -> fila ou apagadas:   UPDATE automation_rules SET status = 'pausada' WHERE flow_schema_version = 2;
--      (o motor v2 para de avançar; envios já na fila saem como estão. Para voltar à fila, reabrir e salvar uma fila no editor.)
--   2. DELETE FROM automation_steps WHERE message_type = 'condition';
--   3. Regra de tipo: NÃO precisa voltar nada. O nome é o mesmo da fatia 11 (automation_steps_type_check_v2), então o código antigo não recria nem
--      briga com ela. Só depois do passo 2 (sem linhas 'condition') dá para voltar a definição antiga, se alguém quiser:
--      ALTER TABLE automation_steps DROP CONSTRAINT automation_steps_type_check_v2;
--      ALTER TABLE automation_steps ADD CONSTRAINT automation_steps_type_check_v2 CHECK (message_type IN ('template','text','verify'));
--   4. DROP INDEX IF EXISTS message_jobs_automation_node_unique;  DROP INDEX IF EXISTS automation_enrollments_active_idx;
--   5. As colunas novas podem ficar (inofensivas). Para tirar: ALTER TABLE message_jobs DROP COLUMN automation_node_key, DROP COLUMN automation_branch;
--      ALTER TABLE automation_rules DROP CONSTRAINT automation_rules_flow_version_check, DROP COLUMN flow_graph, DROP COLUMN flow_schema_version;
