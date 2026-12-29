-- Preserva no SAC os identificadores públicos de Google Ads já existentes no
-- CRM antigo. Não cria token, não ativa integração e não envia conversões.
DO $$
BEGIN
  SET LOCAL lock_timeout = '3s';
  ALTER TABLE public.settings
    ADD COLUMN IF NOT EXISTS google_ads_customer_id text,
    ADD COLUMN IF NOT EXISTS google_ads_conversion_action_id text;
END
$$;
