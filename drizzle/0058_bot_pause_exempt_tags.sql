-- Tags de exceção de pausa do bot por empresa.
-- Quando a pausa geral ou de canal está ativa, leads que possuem uma tag
-- listada em bot_pause_exempt_tags (comparação via normalizeTag: trim +
-- lowercase, sem remoção de acento: anuncio != anúncio) continuam sendo
-- atendidos pelo bot.
-- bot_pause_exempt_since, quando preenchida, restringe a isenção a tags com
-- lead_tags.created_at >= bot_pause_exempt_since (NULL aceita qualquer data).
-- Documental: ensureCoreSchema (src/lib/db/index.ts) aplica o mesmo SQL
-- idempotente no boot para evitar SQLSTATE 42703 em leituras de settings.

DO $$
BEGIN
  SET LOCAL lock_timeout = '3s';

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'settings' AND column_name = 'bot_pause_exempt_tags'
  ) THEN
    ALTER TABLE public.settings
      ADD COLUMN IF NOT EXISTS bot_pause_exempt_tags text[] NOT NULL DEFAULT '{}';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'settings' AND column_name = 'bot_pause_exempt_since'
  ) THEN
    ALTER TABLE public.settings
      ADD COLUMN IF NOT EXISTS bot_pause_exempt_since timestamptz NULL;
  END IF;
END
$$;
