import { getTableColumns, sql } from 'drizzle-orm'
import { settings } from './schema'
import type { SchemaSqlClient } from './index'

// GET continua a exibir as configurações antigas durante um rollout parcial.
const {
  metaLeadsPageId, metaLeadsPageAccessToken, metaLeadsEnabled, ...baseSettingsColumns
} = getTableColumns(settings)

export { baseSettingsColumns }

export const settingsReadColumns = {
  ...baseSettingsColumns,
  metaLeadsPageId: sql<string | null>`to_jsonb(${settings})->>${metaLeadsPageId.name}`,
  metaLeadsPageAccessToken: sql<string | null>`to_jsonb(${settings})->>${metaLeadsPageAccessToken.name}`,
  metaLeadsEnabled: sql<boolean>`coalesce((to_jsonb(${settings})->>${metaLeadsEnabled.name})::boolean, false)`,
}

export function normalizeMetaLeadPageId(value: string | null | undefined): string | null {
  const pageId = value?.trim()
  return pageId && /^[0-9]{1,40}$/.test(pageId) ? pageId : null
}

export const META_LEAD_PAGE_CONFLICT = 'Página ativa em outra empresa.'

export function isMetaLeadPageConflict(error: unknown): boolean {
  for (let depth = 0; depth < 4 && error && typeof error === 'object'; depth++) {
    const { code, constraint, cause } = error as { code?: string; constraint?: string; cause?: unknown }
    if (code === '23505' && constraint === 'settings_meta_leads_active_page') return true
    error = cause
  }
  return false
}

export async function migrateMetaLeadFormsSettings(client: SchemaSqlClient): Promise<void> {
  const [state] = await client`
    SELECT EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgrelid = 'public.settings'::regclass AND tgname = 'settings_meta_leads_active_page'
    ) AND (
      SELECT count(*) = 3 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'settings'
        AND column_name IN ('meta_leads_page_id', 'meta_leads_page_access_token', 'meta_leads_enabled')
    ) AS ready
  ` as Array<{ ready: boolean }>
  if (state?.ready) return

  // O gatilho valida novas gravações mesmo se já houver duplicatas antigas.
  // A trava por Página serializa as duas APIs sem bloquear as demais empresas.
  await client`
    DO $migration$
    BEGIN
      SET LOCAL lock_timeout = '3s';
      PERFORM pg_advisory_xact_lock(hashtext('sac_meta_leadforms_settings_v1'));
      IF (SELECT count(*) FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'settings'
            AND column_name IN ('meta_leads_page_id', 'meta_leads_page_access_token', 'meta_leads_enabled')) < 3 THEN
        ALTER TABLE public.settings
          ADD COLUMN IF NOT EXISTS meta_leads_page_id text,
          ADD COLUMN IF NOT EXISTS meta_leads_page_access_token text,
          ADD COLUMN IF NOT EXISTS meta_leads_enabled boolean NOT NULL DEFAULT false;
      END IF;

      IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = 'public.settings'::regclass AND tgname = 'settings_meta_leads_active_page'
      ) THEN
        CREATE OR REPLACE FUNCTION public.sac_check_meta_leads_active_page() RETURNS trigger LANGUAGE plpgsql AS $check$
        DECLARE
          -- Mesmos caracteres de espaço aparados por String.trim().
          spaces constant text := U&'\\0009\\000A\\000B\\000C\\000D\\0020\\00A0\\1680\\2000\\2001\\2002\\2003\\2004\\2005\\2006\\2007\\2008\\2009\\200A\\2028\\2029\\202F\\205F\\3000\\FEFF';
          page_id text := btrim(NEW.meta_leads_page_id, spaces);
        BEGIN
          IF NEW.meta_leads_enabled AND page_id ~ '^[0-9]{1,40}$' THEN
            PERFORM pg_advisory_xact_lock(77422, hashtext(page_id));
            IF EXISTS (
              SELECT 1 FROM public.settings s
              WHERE s.company_id <> NEW.company_id AND s.meta_leads_enabled
                AND btrim(s.meta_leads_page_id, spaces) = page_id
            ) THEN
              RAISE EXCEPTION USING ERRCODE = '23505', CONSTRAINT = 'settings_meta_leads_active_page';
            END IF;
          END IF;
          RETURN NEW;
        END
        $check$;
        CREATE TRIGGER settings_meta_leads_active_page
          BEFORE INSERT OR UPDATE OF meta_leads_page_id, meta_leads_enabled, meta_leads_page_access_token
          ON public.settings FOR EACH ROW EXECUTE FUNCTION public.sac_check_meta_leads_active_page();
      END IF;
    END
    $migration$
  `
}
