-- Fatia 1 (Paridade de CRM): fundação aditiva de schema para public.recovery_leads,
-- public.settings e nova tabela public.sheets_integrations.
-- Documental: no boot, ensureSchema (src/lib/db/index.ts) aplica as 12 colunas
-- críticas via ensureCrmParityColumns e executa tabela/índices na etapa não
-- crítica via triggerCrmParityNonCritical (com cooldown de 60s).
-- Pode ser pré-aplicada em janela calma antes do deploy: serializa via
-- pg_advisory_xact_lock, aplica SET LOCAL lock_timeout = '3s', fixa o schema
-- public nas consultas de catálogo, qualifica public. nas tabelas/FKs e valida
-- tabela, validade (indisvalid) e unicidade (indisunique) dos índices.
-- Nenhum dado ou índice legado é removido ou alterado (inclusive
-- recovery_leads_chat_company_phone_unique).

DO $$
DECLARE
  v_tablename text;
  v_is_unique boolean;
  v_is_valid boolean;
BEGIN
  SET LOCAL lock_timeout = '3s';
  PERFORM pg_advisory_xact_lock(hashtext('sac_crm_parity_columns_v1'));
  PERFORM pg_advisory_xact_lock(hashtext('sac_crm_parity_non_critical_v1'));

  -- 1. Colunas aditivas em public.recovery_leads
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'recovery_leads' AND column_name = 'job_title'
  ) THEN
    ALTER TABLE public.recovery_leads ADD COLUMN IF NOT EXISTS job_title text;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'recovery_leads' AND column_name = 'follow_up_has_time'
  ) THEN
    ALTER TABLE public.recovery_leads ADD COLUMN IF NOT EXISTS follow_up_has_time boolean NOT NULL DEFAULT false;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'recovery_leads' AND column_name = 'ctwa_clid'
  ) THEN
    ALTER TABLE public.recovery_leads ADD COLUMN IF NOT EXISTS ctwa_clid text;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'recovery_leads' AND column_name = 'ad_attribution_synced_at'
  ) THEN
    ALTER TABLE public.recovery_leads ADD COLUMN IF NOT EXISTS ad_attribution_synced_at timestamp;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'recovery_leads' AND column_name = 'ad_attribution_attempts'
  ) THEN
    ALTER TABLE public.recovery_leads ADD COLUMN IF NOT EXISTS ad_attribution_attempts integer NOT NULL DEFAULT 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'recovery_leads' AND column_name = 'ad_attribution_last_error'
  ) THEN
    ALTER TABLE public.recovery_leads ADD COLUMN IF NOT EXISTS ad_attribution_last_error text;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'recovery_leads' AND column_name = 'meta_form_id'
  ) THEN
    ALTER TABLE public.recovery_leads ADD COLUMN IF NOT EXISTS meta_form_id text;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'recovery_leads' AND column_name = 'meta_leadgen_id'
  ) THEN
    ALTER TABLE public.recovery_leads ADD COLUMN IF NOT EXISTS meta_leadgen_id text;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'recovery_leads' AND column_name = 'meta_form_name'
  ) THEN
    ALTER TABLE public.recovery_leads ADD COLUMN IF NOT EXISTS meta_form_name text;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'recovery_leads' AND column_name = 'form_data'
  ) THEN
    ALTER TABLE public.recovery_leads ADD COLUMN IF NOT EXISTS form_data jsonb;
  END IF;

  -- 2. Colunas aditivas em public.settings
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'settings' AND column_name = 'meta_page_access_token'
  ) THEN
    ALTER TABLE public.settings ADD COLUMN IF NOT EXISTS meta_page_access_token text;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'settings' AND column_name = 'meta_leadgen_verify_token'
  ) THEN
    ALTER TABLE public.settings ADD COLUMN IF NOT EXISTS meta_leadgen_verify_token text;
  END IF;

  -- 3. Nova tabela public.sheets_integrations
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'sheets_integrations'
  ) THEN
    CREATE TABLE IF NOT EXISTS public.sheets_integrations (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
      spreadsheet_id text NOT NULL,
      sheet_name text,
      title text,
      is_active boolean NOT NULL DEFAULT true,
      last_synced_at timestamp,
      last_sync_status text,
      last_sync_count integer NOT NULL DEFAULT 0,
      last_sync_error text,
      created_at timestamp NOT NULL DEFAULT NOW(),
      updated_at timestamp NOT NULL DEFAULT NOW()
    );
  END IF;

  -- 4. Índices novos em public (sem CONCURRENTLY; valida tabela, validade e unicidade)
  SELECT pi.tablename, ix.indisunique, ix.indisvalid
  INTO v_tablename, v_is_unique, v_is_valid
  FROM pg_indexes pi
  JOIN pg_namespace n ON n.nspname = pi.schemaname
  JOIN pg_class c ON c.relname = pi.indexname AND c.relnamespace = n.oid
  JOIN pg_index ix ON ix.indexrelid = c.oid
  WHERE pi.schemaname = 'public'
    AND pi.indexname = 'recovery_leads_pending_ad_attribution_idx';

  IF FOUND THEN
    IF v_tablename <> 'recovery_leads' OR NOT v_is_valid THEN
      RAISE EXCEPTION 'Índice recovery_leads_pending_ad_attribution_idx em public incompatível (tabela=%, unique=%, valid=%)', v_tablename, v_is_unique, v_is_valid;
    END IF;
  ELSE
    CREATE INDEX recovery_leads_pending_ad_attribution_idx
      ON public.recovery_leads (company_id, created_at DESC)
      WHERE meta_ad_id IS NOT NULL AND ad_attribution_synced_at IS NULL;
  END IF;

  SELECT pi.tablename, ix.indisunique, ix.indisvalid
  INTO v_tablename, v_is_unique, v_is_valid
  FROM pg_indexes pi
  JOIN pg_namespace n ON n.nspname = pi.schemaname
  JOIN pg_class c ON c.relname = pi.indexname AND c.relnamespace = n.oid
  JOIN pg_index ix ON ix.indexrelid = c.oid
  WHERE pi.schemaname = 'public'
    AND pi.indexname = 'recovery_leads_company_leadgen_unique';

  IF FOUND THEN
    IF v_tablename <> 'recovery_leads' OR NOT v_is_unique OR NOT v_is_valid THEN
      RAISE EXCEPTION 'Índice recovery_leads_company_leadgen_unique em public incompatível (tabela=%, unique=%, valid=%)', v_tablename, v_is_unique, v_is_valid;
    END IF;
  ELSE
    CREATE UNIQUE INDEX recovery_leads_company_leadgen_unique
      ON public.recovery_leads (company_id, meta_leadgen_id)
      WHERE meta_leadgen_id IS NOT NULL;
  END IF;

  SELECT pi.tablename, ix.indisunique, ix.indisvalid
  INTO v_tablename, v_is_unique, v_is_valid
  FROM pg_indexes pi
  JOIN pg_namespace n ON n.nspname = pi.schemaname
  JOIN pg_class c ON c.relname = pi.indexname AND c.relnamespace = n.oid
  JOIN pg_index ix ON ix.indexrelid = c.oid
  WHERE pi.schemaname = 'public'
    AND pi.indexname = 'sheets_integrations_company_spreadsheet_sheet_unique';

  IF FOUND THEN
    IF v_tablename <> 'sheets_integrations' OR NOT v_is_unique OR NOT v_is_valid THEN
      RAISE EXCEPTION 'Índice sheets_integrations_company_spreadsheet_sheet_unique em public incompatível (tabela=%, unique=%, valid=%)', v_tablename, v_is_unique, v_is_valid;
    END IF;
  ELSE
    CREATE UNIQUE INDEX sheets_integrations_company_spreadsheet_sheet_unique
      ON public.sheets_integrations (company_id, spreadsheet_id, COALESCE(sheet_name, ''));
  END IF;

  SELECT pi.tablename, ix.indisunique, ix.indisvalid
  INTO v_tablename, v_is_unique, v_is_valid
  FROM pg_indexes pi
  JOIN pg_namespace n ON n.nspname = pi.schemaname
  JOIN pg_class c ON c.relname = pi.indexname AND c.relnamespace = n.oid
  JOIN pg_index ix ON ix.indexrelid = c.oid
  WHERE pi.schemaname = 'public'
    AND pi.indexname = 'sheets_integrations_active_idx';

  IF FOUND THEN
    IF v_tablename <> 'sheets_integrations' OR NOT v_is_valid THEN
      RAISE EXCEPTION 'Índice sheets_integrations_active_idx em public incompatível (tabela=%, unique=%, valid=%)', v_tablename, v_is_unique, v_is_valid;
    END IF;
  ELSE
    CREATE INDEX sheets_integrations_active_idx
      ON public.sheets_integrations (is_active, company_id);
  END IF;
END
$$;
