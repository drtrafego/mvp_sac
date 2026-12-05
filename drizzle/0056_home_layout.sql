-- Tela inicial (Início) escolhida por empresa, em Configurações. NULL = a tela de hoje, sem nenhuma mudança.
-- Documental: quem aplica de verdade é ensureSchema (src/lib/db/index.ts), com o mesmo SQL. Tudo idempotente: roda a cada deploy
-- sem efeito depois da primeira vez. Nenhuma linha existente muda: toda empresa nasce com home_layout NULL.
ALTER TABLE settings ADD COLUMN IF NOT EXISTS home_layout TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'settings_home_layout_check' AND conrelid = 'settings'::regclass
  ) THEN
    ALTER TABLE settings ADD CONSTRAINT settings_home_layout_check
      CHECK (home_layout IS NULL OR home_layout IN ('atendimento', 'vendas'));
  END IF;
END
$$;
