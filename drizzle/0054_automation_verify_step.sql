-- Fatia 11 das Automações de venda: bloco "Verificar compra" e até 12 blocos por automação.
-- Documental: quem aplica de verdade é ensureSchema (src/lib/db/index.ts), com o mesmo SQL. Idempotente.
-- Troca as duas regras antigas (tipos 'template'|'text', posição 1..8) pelas v2 ('template'|'text'|'verify', posição 1..12).
DO $$
BEGIN
  ALTER TABLE automation_steps DROP CONSTRAINT IF EXISTS automation_steps_type_check;
  ALTER TABLE automation_steps DROP CONSTRAINT IF EXISTS automation_steps_position_check;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'automation_steps_type_check_v2' AND conrelid = 'automation_steps'::regclass
  ) THEN
    ALTER TABLE automation_steps ADD CONSTRAINT automation_steps_type_check_v2
      CHECK (message_type IN ('template','text','verify'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'automation_steps_position_check_v2' AND conrelid = 'automation_steps'::regclass
  ) THEN
    ALTER TABLE automation_steps ADD CONSTRAINT automation_steps_position_check_v2
      CHECK (position BETWEEN 1 AND 12);
  END IF;
END
$$;
