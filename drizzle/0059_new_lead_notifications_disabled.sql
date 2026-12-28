-- Desliga por empresa o e-mail de "novo lead" (notify-lead.ts) para quando
-- um bot já atende a conversa automaticamente. Pedido do Gastão (28/12/2026,
-- "esse aviso de leads novo no autonomia que eu não preciso mais é a nina
-- que está atendendo pode retirar").
-- Documental: ensureLeadNotificationSchema (src/lib/db/index.ts) aplica o
-- mesmo SQL idempotente no boot.

DO $$
BEGIN
  SET LOCAL lock_timeout = '3s';

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'settings' AND column_name = 'new_lead_notifications_disabled'
  ) THEN
    ALTER TABLE public.settings
      ADD COLUMN IF NOT EXISTS new_lead_notifications_disabled boolean NOT NULL DEFAULT false;
  END IF;
END
$$;
