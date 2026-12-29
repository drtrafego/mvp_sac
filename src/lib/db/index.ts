import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import { randomBytes } from 'crypto'
import * as schema from './schema'
import { createNeonDbPair } from './neon-client'
import { migrateMetaLeadFormsSettings } from './meta-leadforms-settings'
import { NINA_SOUL } from '../souls/nina'

type Db = ReturnType<typeof drizzle<typeof schema>>

let _db: Db | undefined
let _rawDb: Db | undefined
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _rawClient: any
let _migrationPromise: Promise<void> | null = null
let _metaLeadFormsMigration: Promise<void> | null = null

// ─── Consolidação AutonomIA: transferência + delete ATÔMICOS ─────────────────
// (26/09/2026, achado A07 P0 da auditoria Codex/gpt-6-astra). Antes, isto
// vivia dentro do Promise.allSettled de ensureSchema como 5 statements
// separados (INSERT autonomia, UPDATE recovery_leads, UPDATE
// whatsapp_messages, 3x DELETE de gastao-matos): allSettled dispara TODAS as
// queries do array em PARALELO, sem ordem garantida entre elas nem rollback
// conjunto (cada `client\`...\`` já executa a request assim que é chamado,
// antes mesmo do allSettled esperar), então o DELETE em cascata (FKs com
// ON DELETE CASCADE, ver schema.ts) podia rodar ANTES ou apesar de a
// transferência ter falhado silenciosamente, apagando lead/mensagem de
// cliente real que nunca chegou a ser migrado para a AutonomIA.
//
// Agora é UMA única query com múltiplos CTEs, extraída em função própria
// (testável isolada, sem depender do singleton _migrationPromise nem da
// lista gigante de ALTER TABLE de ensureSchema). Em Postgres uma query única
// (mesmo com vários CTEs de escrita) roda como uma transação implícita: se
// qualquer parte falhar, TUDO é revertido, nenhum DELETE acontece sem a
// transferência ter sido concluída primeiro.
//
// Testado com Postgres descartável real (scripts/db-consolidacao-
// autonomia.test.ts): cenário de sucesso completo, cenário de falha simulada
// no meio da transferência de mensagens (nada é apagado, rollback total
// confirmado), e execução repetida (idempotente, nenhuma empresa/lead/
// mensagem sobra pra mexer na segunda vez).
//
// Validação extra (defesa em profundidade, não só a atomicidade da
// transação): a contagem de leads/mensagens de gastao-matos ANTES
// (before_counts, contra o snapshot original, que os CTEs de leitura direta
// nunca veem afetado pelos UPDATEs irmãos porque todos os CTEs de uma mesma
// query usam o snapshot do início da query) é comparada com a contagem de
// linhas efetivamente movidas (RETURNING das próprias UPDATEs). Só bate = só
// então o DELETE de company_members/settings/companies roda; não bater vira
// log de erro e a origem fica preservada pra a próxima inicialização tentar
// de novo.
//
// casaldotrafego tem leads/mensagens migrados mas a EMPRESA em si não é
// apagada (mesmo comportamento de sempre, nunca mexemos nisso).
//
// LIMITAÇÃO conhecida 1 (achado do QA, 26/09/2026): safe_to_delete_gastao só
// valida a contagem do lado gastao-matos (before_counts / moved_*_gastao).
// Não é destrutivo, porque casaldotrafego nunca é apagada aqui, mas a
// garantia de "nenhum DELETE sem transferência confirmada" cobre só
// gastao-matos, não casaldotrafego — não afirmar cobertura completa dos dois
// lados.
//
// LIMITAÇÃO conhecida 2 (achado do QA, 26/09/2026): companies.id tem
// ON DELETE CASCADE a partir de outras ~7 tabelas além de recovery_leads e
// whatsapp_messages (syncCursors, gramadoReservations, recoverySequences,
// instagramCommentAutomations, instagramCommentLogs, agendaBlockedDates,
// metaConversionEvents — ver schema.ts). Se gastao-matos tiver linha em
// qualquer uma delas, o DELETE FROM companies cascateia e apaga sem ter sido
// migrado. NÃO é regressão desta função (o código antigo já tinha o mesmo
// buraco) — só não afirmar que "nenhum DELETE sem transferência confirmada"
// é garantia absoluta: ela cobre leads e mensagens, não as demais tabelas
// com cascade.
export async function consolidateAutonomiaCompany(client: any): Promise<void> {
  try {
    const [consolidation] = await client`
      WITH target_company AS (
        INSERT INTO companies (name, slug, plan)
        VALUES ('AutonomIA', 'autonomia', 'pro')
        ON CONFLICT (slug) DO UPDATE SET slug = companies.slug
        RETURNING id
      ),
      gastao_company AS (
        SELECT id FROM companies WHERE slug = 'gastao-matos'
      ),
      casal_company AS (
        SELECT id FROM companies WHERE slug = 'casaldotrafego'
      ),
      before_counts AS (
        SELECT
          (SELECT count(*) FROM recovery_leads WHERE company_id IN (SELECT id FROM gastao_company)) AS gastao_leads_before,
          (SELECT count(*) FROM whatsapp_messages WHERE company_id IN (SELECT id FROM gastao_company)) AS gastao_messages_before
      ),
      moved_leads_gastao AS (
        UPDATE recovery_leads
        SET company_id = (SELECT id FROM target_company)
        WHERE company_id IN (SELECT id FROM gastao_company)
        RETURNING id
      ),
      moved_leads_casal AS (
        UPDATE recovery_leads
        SET company_id = (SELECT id FROM target_company)
        WHERE company_id IN (SELECT id FROM casal_company)
        RETURNING id
      ),
      moved_messages_gastao AS (
        UPDATE whatsapp_messages
        SET company_id = (SELECT id FROM target_company)
        WHERE company_id IN (SELECT id FROM gastao_company)
        RETURNING id
      ),
      moved_messages_casal AS (
        UPDATE whatsapp_messages
        SET company_id = (SELECT id FROM target_company)
        WHERE company_id IN (SELECT id FROM casal_company)
        RETURNING id
      ),
      validated AS (
        SELECT
          (SELECT gastao_leads_before FROM before_counts) AS gastao_leads_before,
          (SELECT count(*) FROM moved_leads_gastao) AS gastao_leads_moved,
          (SELECT gastao_messages_before FROM before_counts) AS gastao_messages_before,
          (SELECT count(*) FROM moved_messages_gastao) AS gastao_messages_moved
      ),
      safe_to_delete_gastao AS (
        SELECT (
          (SELECT gastao_leads_before FROM validated) = (SELECT gastao_leads_moved FROM validated)
          AND (SELECT gastao_messages_before FROM validated) = (SELECT gastao_messages_moved FROM validated)
        ) AS ok
      ),
      deleted_members AS (
        DELETE FROM company_members
        WHERE company_id IN (SELECT id FROM gastao_company)
          AND (SELECT ok FROM safe_to_delete_gastao) = true
        RETURNING id
      ),
      deleted_settings AS (
        DELETE FROM settings
        WHERE company_id IN (SELECT id FROM gastao_company)
          AND (SELECT ok FROM safe_to_delete_gastao) = true
        RETURNING id
      ),
      deleted_company AS (
        DELETE FROM companies
        WHERE id IN (SELECT id FROM gastao_company)
          AND (SELECT ok FROM safe_to_delete_gastao) = true
        RETURNING id
      )
      SELECT
        (SELECT ok FROM safe_to_delete_gastao) AS safe_to_delete,
        (SELECT count(*) FROM moved_leads_gastao) + (SELECT count(*) FROM moved_leads_casal) AS leads_moved_total,
        (SELECT count(*) FROM moved_messages_gastao) + (SELECT count(*) FROM moved_messages_casal) AS messages_moved_total,
        (SELECT count(*) FROM deleted_members) AS members_deleted,
        (SELECT count(*) FROM deleted_settings) AS settings_deleted,
        (SELECT count(*) FROM deleted_company) AS company_deleted
    `
    if (consolidation && consolidation.safe_to_delete === false) {
      console.error(
        '[DB Schema Sync Error] Consolidação AutonomIA: a contagem de leads/mensagens transferidos de gastao-matos não bateu com o esperado. ' +
          'company_members/settings/companies de gastao-matos NÃO foram apagados nesta rodada (dado preservado); vai tentar de novo na próxima inicialização.',
      )
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(
      '[DB Schema Sync Error] Falha na consolidação atômica AutonomIA (gastao-matos/casaldotrafego -> autonomia): ' +
        'nada foi transferido nem apagado nesta rodada, a query inteira foi revertida (rollback automático):',
      message,
    )
  }
}

export type SchemaSqlClient = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>

const CRM_PARITY_REQUIRED_COLUMNS: ReadonlyArray<readonly ['recovery_leads' | 'settings', string]> = [
  ['recovery_leads', 'job_title'],
  ['recovery_leads', 'follow_up_has_time'],
  ['recovery_leads', 'ctwa_clid'],
  ['recovery_leads', 'ad_attribution_synced_at'],
  ['recovery_leads', 'ad_attribution_attempts'],
  ['recovery_leads', 'ad_attribution_last_error'],
  ['recovery_leads', 'meta_form_id'],
  ['recovery_leads', 'meta_leadgen_id'],
  ['recovery_leads', 'meta_form_name'],
  ['recovery_leads', 'form_data'],
  ['settings', 'meta_page_access_token'],
  ['settings', 'meta_leadgen_verify_token'],
]

function isLockTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  if ((err as { code?: unknown }).code === '55P03') return true
  const causeCode = (err as { cause?: { code?: unknown } }).cause?.code
  if (causeCode === '55P03') return true
  const message = err instanceof Error ? err.message : String((err as { message?: unknown }).message ?? '')
  return /lock timeout/i.test(message)
}

async function queryExistingCrmParityColumns(client: SchemaSqlClient): Promise<Set<string>> {
  const existingRows = (await client`
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (
        (table_name = 'recovery_leads' AND column_name IN (
          'job_title',
          'follow_up_has_time',
          'ctwa_clid',
          'ad_attribution_synced_at',
          'ad_attribution_attempts',
          'ad_attribution_last_error',
          'meta_form_id',
          'meta_leadgen_id',
          'meta_form_name',
          'form_data'
        ))
        OR (table_name = 'settings' AND column_name IN (
          'meta_page_access_token',
          'meta_leadgen_verify_token'
        ))
      )
  `) as Array<{ table_name: string; column_name: string }>
  return new Set((existingRows ?? []).map(row => `${row.table_name}.${row.column_name}`))
}

const CRM_PARITY_COLUMNS_MAX_ATTEMPTS = 4
const CRM_PARITY_COLUMNS_BACKOFF_MS: readonly number[] = [500, 1000, 2000]

const defaultColumnRetrySleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

// ─── Paridade de CRM — etapa CRÍTICA (colunas exigidas por SELECT * do Drizzle) ─
// 1. Consulta rápida somente leitura em information_schema.columns fixando
//    table_schema = 'public': se todas as 12 colunas já existem, retorna sem
//    emitir nenhum ALTER TABLE nem pedir lock.
// 2. Se faltar alguma coluna, executa uma única transação (DO $$) com
//    SET LOCAL lock_timeout = '3s' ANTES do pg_advisory_xact_lock (para que a
//    própria espera pelo advisory lock respeite o timeout), revalidando
//    information_schema.columns (table_schema = 'public') DENTRO da mesma
//    transação antes de cada ALTER TABLE public.*.
// 3. Se estourar lock_timeout (55P03), reconsulta o catálogo:
//    - Se TODAS as 12 colunas já existem (outra instância concluiu), retorna
//      sem novo DDL.
//    - Se ainda faltam colunas, repete a tentativa completa (até 4 tentativas
//      com backoff curto [500, 1000, 2000] ms). Se mesmo assim faltarem
//      colunas, rejeita a promessa para limpar _migrationPromise e permitir
//      retentativa na chamada seguinte (nunca memoriza sucesso faltando coluna).
export async function ensureCrmParityColumns(
  client: SchemaSqlClient,
  options?: {
    maxAttempts?: number
    backoffMs?: readonly number[]
    sleep?: (ms: number) => Promise<void>
  },
): Promise<void> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? CRM_PARITY_COLUMNS_MAX_ATTEMPTS)
  const backoffMs = options?.backoffMs ?? CRM_PARITY_COLUMNS_BACKOFF_MS
  const sleep = options?.sleep ?? defaultColumnRetrySleep

  const hasAllRequired = (existing: Set<string>) =>
    CRM_PARITY_REQUIRED_COLUMNS.every(([table, col]) => existing.has(`${table}.${col}`))

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const existing = await queryExistingCrmParityColumns(client)
    if (hasAllRequired(existing)) return

    try {
      await client`
        DO $$
        BEGIN
          SET LOCAL lock_timeout = '3s';
          PERFORM pg_advisory_xact_lock(hashtext('sac_crm_parity_columns_v1'));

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
        END
        $$
      `
      return
    } catch (err) {
      if (!isLockTimeoutError(err)) throw err

      // Outra instância pode ter concluído enquanto aguardávamos o lock:
      // reconsulta o catálogo e só segue sem DDL se TODAS as colunas já existirem.
      const refreshed = await queryExistingCrmParityColumns(client)
      if (hasAllRequired(refreshed)) return

      if (attempt >= maxAttempts) {
        throw err
      }

      const delay = backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] ?? 500
      await sleep(delay)
    }
  }
}

type ExpectedIndexSpec = {
  tablename: 'sheets_integrations' | 'recovery_leads'
  unique: boolean
}

const CRM_PARITY_INDEX_SPECS: Record<string, ExpectedIndexSpec> = {
  sheets_integrations_company_spreadsheet_sheet_unique: { tablename: 'sheets_integrations', unique: true },
  sheets_integrations_active_idx: { tablename: 'sheets_integrations', unique: false },
  recovery_leads_pending_ad_attribution_idx: { tablename: 'recovery_leads', unique: false },
  recovery_leads_company_leadgen_unique: { tablename: 'recovery_leads', unique: true },
}

type CatalogIndexRow = {
  indexname: string
  tablename: string
  is_unique: boolean
  is_valid: boolean
}

function assertValidIndexCatalogRows(rows: CatalogIndexRow[]): Set<string> {
  const validIndexes = new Set<string>()
  for (const row of rows) {
    const spec = CRM_PARITY_INDEX_SPECS[row.indexname]
    if (!spec) continue
    const compatible =
      row.tablename === spec.tablename &&
      row.is_valid === true &&
      (!spec.unique || row.is_unique === true)
    if (!compatible) {
      throw new Error(
        `Índice ${row.indexname} em public incompatível ` +
          `(esperado tabela=${spec.tablename}, unique=${spec.unique}, valid=true; ` +
          `encontrado tabela=${row.tablename}, unique=${row.is_unique}, valid=${row.is_valid})`,
      )
    }
    validIndexes.add(row.indexname)
  }
  return validIndexes
}

// ─── Paridade de CRM — etapa NÃO CRÍTICA (sheets_integrations e 4 índices) ───
// Fixa schema = 'public' no catálogo, qualifica public. nas tabelas/FKs, valida
// tabela/validade/unicidade via pg_indexes + pg_index (propagando colisões de
// homônimos), serializa via pg_advisory_xact_lock + SET LOCAL lock_timeout='3s'
// e não emite nenhum DDL quando os objetos já existem válidos em public.
export async function ensureCrmParityTablesAndIndexes(client: SchemaSqlClient): Promise<void> {
  const existingTables = (await client`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name = 'sheets_integrations'
  `) as Array<{ table_name: string }>
  const hasSheetsTable = (existingTables ?? []).some(row => row.table_name === 'sheets_integrations')

  const existingIndexRows = (await client`
    SELECT
      pi.indexname,
      pi.tablename,
      ix.indisunique AS is_unique,
      ix.indisvalid AS is_valid
    FROM pg_indexes pi
    JOIN pg_namespace n ON n.nspname = pi.schemaname
    JOIN pg_class c ON c.relname = pi.indexname AND c.relnamespace = n.oid
    JOIN pg_index ix ON ix.indexrelid = c.oid
    WHERE pi.schemaname = 'public'
      AND pi.indexname IN (
        'sheets_integrations_company_spreadsheet_sheet_unique',
        'sheets_integrations_active_idx',
        'recovery_leads_pending_ad_attribution_idx',
        'recovery_leads_company_leadgen_unique'
      )
  `) as CatalogIndexRow[]

  const validIndexes = assertValidIndexCatalogRows(existingIndexRows ?? [])

  const needsSheetsStage =
    !hasSheetsTable ||
    !validIndexes.has('sheets_integrations_company_spreadsheet_sheet_unique') ||
    !validIndexes.has('sheets_integrations_active_idx')

  if (needsSheetsStage) {
    await client`
      DO $$
      DECLARE
        v_tablename text;
        v_is_unique boolean;
        v_is_valid boolean;
      BEGIN
        SET LOCAL lock_timeout = '3s';
        PERFORM pg_advisory_xact_lock(hashtext('sac_crm_parity_non_critical_v1'));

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
      $$
    `
  }

  if (!validIndexes.has('recovery_leads_pending_ad_attribution_idx')) {
    await client`
      DO $$
      DECLARE
        v_tablename text;
        v_is_unique boolean;
        v_is_valid boolean;
      BEGIN
        SET LOCAL lock_timeout = '3s';
        PERFORM pg_advisory_xact_lock(hashtext('sac_crm_parity_non_critical_v1'));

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
      END
      $$
    `
  }

  if (!validIndexes.has('recovery_leads_company_leadgen_unique')) {
    await client`
      DO $$
      DECLARE
        v_tablename text;
        v_is_unique boolean;
        v_is_valid boolean;
      BEGIN
        SET LOCAL lock_timeout = '3s';
        PERFORM pg_advisory_xact_lock(hashtext('sac_crm_parity_non_critical_v1'));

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
      END
      $$
    `
  }
}

const CRM_PARITY_NON_CRITICAL_COOLDOWN_MS = 60_000

export type CrmParityNonCriticalState = {
  done: boolean
  inFlight: Promise<void> | null
  lastFailureAt: number | null
}

const _crmParityNonCriticalState: CrmParityNonCriticalState = {
  done: false,
  inFlight: null,
  lastFailureAt: null,
}

// Dispara a etapa NÃO CRÍTICA (sheets_integrations + 4 índices) fora do caminho
// crítico do boot: nunca lança nem bloqueia requisições. Em caso de falha,
// registra em console.error (sem segredos) e respeita cooldown em memória de
// 60s antes de tentar novamente.
export function triggerCrmParityNonCritical(
  client: SchemaSqlClient,
  options?: {
    state?: CrmParityNonCriticalState
    now?: () => number
    cooldownMs?: number
  },
): Promise<void> | null {
  const state = options?.state ?? _crmParityNonCriticalState
  if (state.done || state.inFlight) return state.inFlight
  const now = options?.now ?? Date.now
  const cooldownMs = options?.cooldownMs ?? CRM_PARITY_NON_CRITICAL_COOLDOWN_MS
  if (state.lastFailureAt !== null && now() - state.lastFailureAt < cooldownMs) {
    return null
  }
  const run = ensureCrmParityTablesAndIndexes(client)
    .then(() => {
      state.done = true
      state.lastFailureAt = null
    })
    .catch(err => {
      state.lastFailureAt = now()
      const message = err instanceof Error ? err.message : String(err)
      console.error(
        '[DB Schema Sync Error] Etapa não crítica de paridade CRM falhou (nova tentativa após cooldown de 60s):',
        message,
      )
    })
    .finally(() => {
      state.inFlight = null
    })
  state.inFlight = run
  return run
}

const _leadFormAuditNonCriticalState: CrmParityNonCriticalState = {
  done: false,
  inFlight: null,
  lastFailureAt: null,
}

// Etapa não crítica: a unicidade por referência vale só para submissões da Meta.
export async function ensureLeadFormAuditUniqueIndex(client: SchemaSqlClient): Promise<void> {
  const tables = (await client`
    SELECT to_regclass('public.sac_audit_events') IS NOT NULL AS available
  `) as Array<{ available: boolean }>
  if (!tables?.[0]?.available) return

  const existingIndexRows = (await client`
    SELECT
      pi.indexname,
      pi.tablename,
      ix.indisunique AS is_unique,
      ix.indisvalid AS is_valid
    FROM pg_indexes pi
    JOIN pg_namespace n ON n.nspname = pi.schemaname
    JOIN pg_class c ON c.relname = pi.indexname AND c.relnamespace = n.oid
    JOIN pg_index ix ON ix.indexrelid = c.oid
    WHERE pi.schemaname = 'public'
      AND pi.indexname IN (
        'sac_audit_events_company_meta_leadgen_ref_unique',
        'sac_audit_events_company_lead_form_ref_unique'
      )
  `) as CatalogIndexRow[]

  const existing = existingIndexRows?.find(row => row.indexname === 'sac_audit_events_company_meta_leadgen_ref_unique')
  const legacy = existingIndexRows?.find(row => row.indexname === 'sac_audit_events_company_lead_form_ref_unique')
  if (existing) {
    if (existing.tablename !== 'sac_audit_events' || !existing.is_unique || !existing.is_valid) {
      throw new Error('Índice sac_audit_events_company_meta_leadgen_ref_unique incompatível')
    }
    if (legacy?.tablename !== 'sac_audit_events') return
  }

  await client`
    DO $$
    DECLARE
      v_tablename text;
      v_is_unique boolean;
      v_is_valid boolean;
    BEGIN
      SET LOCAL lock_timeout = '3s';
      PERFORM pg_advisory_xact_lock(hashtext('sac_lead_form_audit_unique_v1'));

      SELECT pi.tablename, ix.indisunique, ix.indisvalid
      INTO v_tablename, v_is_unique, v_is_valid
      FROM pg_indexes pi
      JOIN pg_namespace n ON n.nspname = pi.schemaname
      JOIN pg_class c ON c.relname = pi.indexname AND c.relnamespace = n.oid
      JOIN pg_index ix ON ix.indexrelid = c.oid
      WHERE pi.schemaname = 'public'
        AND pi.indexname = 'sac_audit_events_company_meta_leadgen_ref_unique';

      IF FOUND THEN
        IF v_tablename <> 'sac_audit_events' OR NOT v_is_unique OR NOT v_is_valid THEN
          RAISE EXCEPTION 'Índice sac_audit_events_company_meta_leadgen_ref_unique incompatível';
        END IF;
      ELSE
        CREATE UNIQUE INDEX sac_audit_events_company_meta_leadgen_ref_unique
        ON public.sac_audit_events (company_id, reference_id)
        WHERE type = 'lead_form_submitted' AND reference_type = 'meta_leadgen' AND reference_id IS NOT NULL;
      END IF;

      IF EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'sac_audit_events'
          AND indexname = 'sac_audit_events_company_lead_form_ref_unique'
      ) THEN
        DROP INDEX public.sac_audit_events_company_lead_form_ref_unique;
      END IF;
    END
    $$
  `
}

export function triggerLeadFormAuditNonCritical(
  client: SchemaSqlClient,
  options?: {
    state?: CrmParityNonCriticalState
    now?: () => number
    cooldownMs?: number
  },
): Promise<void> | null {
  const state = options?.state ?? _leadFormAuditNonCriticalState
  if (state.done || state.inFlight) return state.inFlight
  const now = options?.now ?? Date.now
  const cooldownMs = options?.cooldownMs ?? CRM_PARITY_NON_CRITICAL_COOLDOWN_MS
  if (state.lastFailureAt !== null && now() - state.lastFailureAt < cooldownMs) {
    return null
  }
  const run = ensureLeadFormAuditUniqueIndex(client)
    .then(() => {
      state.done = true
      state.lastFailureAt = null
    })
    .catch(() => {
      state.lastFailureAt = now()
      console.error('[DB Schema Sync Error] Falha no índice de submissões Meta. Nova tentativa após o cooldown de 60s.')
    })
    .finally(() => {
      state.inFlight = null
    })
  state.inFlight = run
  return run
}

export async function ensureLeadNotificationSchema(client: SchemaSqlClient): Promise<void> {
  await client`
    DO $$
    BEGIN
      SET LOCAL lock_timeout = '3s';
      PERFORM pg_advisory_xact_lock(hashtext('sac_new_lead_email_schema'));
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'settings' AND column_name = 'notification_email'
      ) THEN
        ALTER TABLE public.settings ADD COLUMN IF NOT EXISTS notification_email text;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'recovery_leads' AND column_name = 'new_lead_notified_at'
      ) THEN
        ALTER TABLE public.recovery_leads ADD COLUMN IF NOT EXISTS new_lead_notified_at timestamp;
      END IF;
      IF to_regclass('public.new_lead_email_limits') IS NULL THEN
        CREATE TABLE IF NOT EXISTS public.new_lead_email_limits (
          company_id integer PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
          reservations timestamptz[] NOT NULL
        );
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'settings' AND column_name = 'new_lead_notifications_disabled'
      ) THEN
        ALTER TABLE public.settings ADD COLUMN IF NOT EXISTS new_lead_notifications_disabled boolean NOT NULL DEFAULT false;
      END IF;
    END
    $$
  `
}

function ensureCoreSchema(client: SchemaSqlClient): Promise<void> {
  if (!_migrationPromise) {
    _migrationPromise = (async () => {
      try {
        // O dashboard usa SELECT * em recovery_leads. Essas colunas precisam
        // existir antes de qualquer query do request; mantê-las fora do lote
        // best-effort evita que um erro não relacionado deixe o app consultar
        // um schema parcial e repetir SQLSTATE 42703.
        await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS first_human_message_at timestamptz`
        await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS first_human_message_channel text`
        await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS first_human_message_agent_key text`
        await client`CREATE INDEX IF NOT EXISTS recovery_leads_first_human_message_daily_idx ON recovery_leads (company_id, first_human_message_at, first_human_message_channel, first_human_message_agent_key)`
        await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS whatsapp_consent_status text NOT NULL DEFAULT 'unknown'`
        await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS whatsapp_consent_at timestamp`
        await client`ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS job_type text`
        await client`ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS idempotency_key text`
        await client`CREATE UNIQUE INDEX IF NOT EXISTS message_jobs_idempotency_key_unique ON message_jobs (idempotency_key)`

        // Tela inicial por empresa. Fica neste bloco sequencial (e não no lote best-effort) porque toda leitura de
        // `settings` seleciona as colunas do schema: com a coluna ausente a tela inteira cairia em SQLSTATE 42703.
        // Mesmo SQL de drizzle/0056_home_layout.sql, idempotente. NULL = comportamento de sempre.
        await client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS home_layout TEXT`
        await client`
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
          $$
        `

        // Paridade de CRM (drizzle/0057_crm_parity_additive.sql): colunas
        // aditivas em recovery_leads e settings. Consulta information_schema
        // antes de qualquer ALTER TABLE (zero ACCESS EXCLUSIVE quando já
        // existem) e aplica SET LOCAL lock_timeout = '3s' nos DDLs necessários.
        // Fica no bloco sequencial inicial, antes de Promise.allSettled, para
        // evitar SQLSTATE 42703 em queries SELECT * do Drizzle.
        await ensureCrmParityColumns(client)

        // Modo CRM (pedido do Gastão, 17/12/2026): marca base por empresa,
        // ainda não lida por nenhuma rota. NULL = SAC completo, 'crm' = modo
        // CRM. Mesmo padrão idempotente do home_layout acima.
        await client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS experience TEXT`
        await client`
          DO $$
          BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint
              WHERE conname = 'settings_experience_check' AND conrelid = 'settings'::regclass
            ) THEN
              ALTER TABLE settings ADD CONSTRAINT settings_experience_check
                CHECK (experience IS NULL OR experience IN ('crm'));
            END IF;
          END
          $$
        `

        // Tags de exceção de pausa do bot (drizzle/0058_bot_pause_exempt_tags.sql).
        // Fica no bloco sequencial porque leituras de settings usam baseSettingsColumns.
        await client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS bot_pause_exempt_tags text[] NOT NULL DEFAULT '{}'`
        await client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS bot_pause_exempt_since timestamptz NULL`

        await ensureLeadNotificationSchema(client)

        // Keep this DDL sequential: the indexes depend on the table and must
        // not race it inside the best-effort batch below.
        await client`
          CREATE TABLE IF NOT EXISTS sac_codex_jobs (
            id SERIAL PRIMARY KEY,
            job_id TEXT NOT NULL UNIQUE,
            gateway_job_id TEXT,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            idempotency_key TEXT NOT NULL,
            session_id TEXT NOT NULL,
            actor_id TEXT NOT NULL,
            input_kind TEXT NOT NULL,
            audio_sha256 TEXT,
            transcript TEXT NOT NULL,
            intent TEXT NOT NULL,
            target_text TEXT,
            media_id TEXT,
            media_url TEXT,
            context JSONB,
            status TEXT NOT NULL DEFAULT 'recebido',
            result JSONB,
            error_message TEXT,
            created_at TIMESTAMP NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
            confirmed_at TIMESTAMP,
            completed_at TIMESTAMP
          )
        `
        await client`CREATE UNIQUE INDEX IF NOT EXISTS sac_codex_jobs_company_idempotency_unique ON sac_codex_jobs (company_id, idempotency_key)`
        await client`CREATE INDEX IF NOT EXISTS sac_codex_jobs_company_status_updated_idx ON sac_codex_jobs (company_id, status, updated_at)`
        await client`ALTER TABLE sac_codex_jobs ADD COLUMN IF NOT EXISTS execution_claimed_at timestamp`

        await client`
          CREATE TABLE IF NOT EXISTS sac_audio_assets (
            id SERIAL PRIMARY KEY,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            lead_id INTEGER NOT NULL REFERENCES recovery_leads(id) ON DELETE CASCADE,
            idempotency_key TEXT NOT NULL,
            filename TEXT NOT NULL,
            mime_type TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            audio_data BYTEA NOT NULL,
            status TEXT NOT NULL DEFAULT 'recebido',
            transcript TEXT,
            transcription_provider TEXT,
            error_message TEXT,
            ai_insight JSONB,
            created_at TIMESTAMP DEFAULT NOW(),
            updated_at TIMESTAMP DEFAULT NOW()
          )
        `
        await client`CREATE UNIQUE INDEX IF NOT EXISTS sac_audio_assets_company_idempotency_unique ON sac_audio_assets (company_id, idempotency_key)`
        await client`CREATE INDEX IF NOT EXISTS sac_audio_assets_company_lead_created_idx ON sac_audio_assets (company_id, lead_id, created_at)`

        await client`
          CREATE TABLE IF NOT EXISTS checkout_products (
            id SERIAL PRIMARY KEY,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            platform TEXT NOT NULL,
            external_id TEXT NOT NULL,
            name TEXT,
            variables JSONB NOT NULL DEFAULT '{}'::jsonb,
            first_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
            last_seen_at TIMESTAMP NOT NULL DEFAULT NOW()
          )
        `
        await client`CREATE UNIQUE INDEX IF NOT EXISTS checkout_products_company_platform_external_unique ON checkout_products (company_id, platform, external_id)`

        // Automações de venda: tabelas e índices sequenciais (os índices e a FK composta dependem das tabelas).
        await client`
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
          )
        `
        await client`
          CREATE INDEX IF NOT EXISTS automation_rules_company_trigger_status_idx
            ON automation_rules (company_id, trigger_event, status)
        `
        await client`
          CREATE INDEX IF NOT EXISTS automation_rules_company_updated_idx
            ON automation_rules (company_id, updated_at)
        `
        await client`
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
            CONSTRAINT automation_steps_type_check_v2 CHECK (message_type IN ('template','text','verify','condition')),
            CONSTRAINT automation_steps_position_check_v2 CHECK (position BETWEEN 1 AND 12),
            CONSTRAINT automation_steps_delay_check CHECK (delay_minutes BETWEEN 0 AND 43200)
          )
        `
        await client`
          CREATE INDEX IF NOT EXISTS automation_steps_rule_position_idx
            ON automation_steps (rule_id, position)
        `
        await client`
          CREATE INDEX IF NOT EXISTS automation_steps_company_rule_idx
            ON automation_steps (company_id, rule_id)
        `
        // Fatia 11: "Verificar compra" (message_type 'verify') e até 12 blocos por automação. Banco que já existia troca as duas regras
        // antigas pelas v2. Idempotente: roda a cada deploy sem efeito depois da primeira vez (mesmo SQL de drizzle/0054).
        await client`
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
          $$
        `
        // Motor das Automações de venda (fatia 4): tabela de inscrições, índices e colunas em message_jobs.
        // Executado sequencialmente porque os índices e FKs dependem das tabelas acima.
        await client`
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
          )
        `
        await client`
          CREATE UNIQUE INDEX IF NOT EXISTS automation_enrollments_rule_phone_event_unique
            ON automation_enrollments (rule_id, phone, event_key)
        `
        await client`
          CREATE INDEX IF NOT EXISTS automation_enrollments_company_phone_status_idx
            ON automation_enrollments (company_id, phone, status)
        `
        await client`
          CREATE INDEX IF NOT EXISTS automation_enrollments_company_tx_idx
            ON automation_enrollments (company_id, transaction_id) WHERE transaction_id IS NOT NULL
        `
        await client`
          CREATE INDEX IF NOT EXISTS automation_enrollments_rule_created_idx
            ON automation_enrollments (company_id, rule_id, created_at)
        `
        await client`
          ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS automation_rule_id INTEGER REFERENCES automation_rules(id) ON DELETE SET NULL
        `
        await client`
          ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS automation_step_id INTEGER
        `
        await client`
          ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS automation_enrollment_id INTEGER REFERENCES automation_enrollments(id) ON DELETE SET NULL
        `
        await client`
          CREATE INDEX IF NOT EXISTS message_jobs_automation_enrollment_idx
            ON message_jobs (automation_enrollment_id) WHERE automation_enrollment_id IS NOT NULL
        `
        await client`
          CREATE INDEX IF NOT EXISTS message_jobs_automation_rule_created_idx
            ON message_jobs (automation_rule_id, created_at) WHERE automation_rule_id IS NOT NULL
        `
        // Fatia 12: fluxo em grafo. Mesmo SQL de drizzle/0055_automation_graph.sql, idempotente (roda a cada deploy sem efeito depois da primeira vez).
        await client`
          ALTER TABLE automation_rules ADD COLUMN IF NOT EXISTS flow_schema_version INTEGER NOT NULL DEFAULT 1
        `
        await client`
          ALTER TABLE automation_rules ADD COLUMN IF NOT EXISTS flow_graph JSONB
        `
        await client`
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
          $$
        `
        // Fatia 12: a regra de tipo MANTÉM o nome automation_steps_type_check_v2 e só passa a aceitar 'condition' (pergunta do grafo).
        // Motivo: o código da fatia 11 (que pode voltar num rollback) testa só pelo nome; com o mesmo nome ele não faz nada, e nunca
        // existem duas regras de tipo ao mesmo tempo. Mesmo SQL de drizzle/0055 (parte 2). Idempotente.
        await client`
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
          $$
        `
        await client`
          ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS automation_node_key TEXT
        `
        await client`
          ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS automation_branch TEXT
        `
        await client`
          CREATE UNIQUE INDEX IF NOT EXISTS message_jobs_automation_node_unique
            ON message_jobs (automation_enrollment_id, automation_node_key) WHERE automation_node_key IS NOT NULL
        `
        await client`
          CREATE INDEX IF NOT EXISTS automation_enrollments_active_idx
            ON automation_enrollments (company_id, id) WHERE status = 'ativa'
        `
        await client`
          CREATE TABLE IF NOT EXISTS automation_event_tokens (
            id SERIAL PRIMARY KEY,
            company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
            token_hash TEXT NOT NULL,
            token_prefix TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'ativo',
            exige_consentimento BOOLEAN NOT NULL DEFAULT TRUE,
            rate_window_start TIMESTAMPTZ,
            rate_count INTEGER NOT NULL DEFAULT 0,
            last_used_at TIMESTAMPTZ,
            created_by TEXT,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            revoked_at TIMESTAMPTZ,
            CONSTRAINT automation_event_tokens_status_check CHECK (status IN ('ativo','revogado'))
          )
        `
        await client`
          CREATE UNIQUE INDEX IF NOT EXISTS automation_event_tokens_hash_unique
            ON automation_event_tokens (token_hash)
        `
        await client`
          CREATE UNIQUE INDEX IF NOT EXISTS automation_event_tokens_company_active_unique
            ON automation_event_tokens (company_id)
            WHERE status = 'ativo'
        `

        await Promise.allSettled([
          // recovery_leads
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS channel text DEFAULT 'whatsapp'`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS bot_paused boolean DEFAULT false`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS bot_paused_at timestamp`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS bot_paused_by text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS bot_paused_all boolean DEFAULT false`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS bot_paused_channel text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS converted_by_job_id integer`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS converted_from text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS priority integer DEFAULT 0`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS follow_up_date timestamp`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS follow_up_note text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS pipeline_stage text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS responsible_agent text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS last_action_by text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS last_action_at timestamp DEFAULT NOW()`,
          // Metadados preservados do crm_leads nativo dos agentes. As outras
          // colunas da mesma carga (email, product_value e first_contact_at)
          // já fazem parte do schema base de recovery_leads.
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS company text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS notes text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS adset_name text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS ad_name text`,

          // whatsapp_messages
          client`ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS channel text DEFAULT 'whatsapp'`,
          client`ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS sender_name text`,
          client`ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS agent_id text`,
          client`ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS reasoning text`,
          client`ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS sent_email text`,
          client`CREATE INDEX IF NOT EXISTS whatsapp_messages_company_lead_created_id_idx ON whatsapp_messages (company_id, lead_id, created_at, id)`,
          client`CREATE INDEX IF NOT EXISTS whatsapp_messages_company_phone_created_id_idx ON whatsapp_messages (company_id, phone, created_at, id)`,
          client`CREATE INDEX IF NOT EXISTS whatsapp_messages_company_channel_phone_digits_idx ON whatsapp_messages (company_id, (coalesce(channel, 'whatsapp')), (regexp_replace(phone, '\\D', '', 'g')))` ,
          client`CREATE INDEX IF NOT EXISTS whatsapp_messages_company_direction_lead_idx ON whatsapp_messages (company_id, direction, lead_id)`,
          client`CREATE INDEX IF NOT EXISTS recovery_leads_company_activity_idx ON recovery_leads (company_id, COALESCE(last_action_at, updated_at, created_at) DESC, id DESC)`,
          client`CREATE INDEX IF NOT EXISTS recovery_leads_company_paused_idx ON recovery_leads (company_id, bot_paused)`,

          // Auditoria da conversa nativa do Hermes no painel do Inbox.
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS agent_conversation_id text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS agent_cost_usd numeric(18, 8)`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS agent_input_tokens bigint`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS agent_output_tokens bigint`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS agent_synced_at timestamptz`,

          // settings
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS brevo_api_key text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS brevo_sender_email text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS brevo_sender_name text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS instagram_username text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS instagram_account_id text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS instagram_access_token text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS instagram_verify_token text`,
          // Physical legacy name retained while the application contract calls
          // this value facebookPageId. It is not part of Instagram Direct.
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS instagram_page_id text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS instagram_app_secret text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS kiwify_webhook_token text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS uazapi_base_url text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS uazapi_instance_token text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS whatsapp_provider text DEFAULT 'meta'`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS supabase_database_url text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS agent_bia_api_key text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS agent_luana_api_key text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS agent_renato_api_key text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS agent_publicador_api_key text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS allowed_ips text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS pipeline_columns jsonb`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS sidebar_config jsonb`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS ai_system_prompt text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS meta_app_secret text`,
          // Gate de habilitado/desabilitado da integração Hotmart (30/09/2026),
          // ver comentário completo em schema.ts (settings.hotmartEnabled) e
          // no webhook (src/app/api/webhooks/hotmart/[slug]/route.ts).
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS hotmart_enabled boolean NOT NULL DEFAULT true`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS greenn_enabled boolean NOT NULL DEFAULT true`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS kiwify_enabled boolean NOT NULL DEFAULT true`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS zouti_enabled boolean NOT NULL DEFAULT true`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS ai_schedule_state jsonb`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS ai_reply_lock_at timestamp`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS availability_schedule jsonb`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS availability_schedule_manual boolean NOT NULL DEFAULT false`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS meta_ads_access_token text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS meta_ads_account_id text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS mining_tags jsonb`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS meta_pixel_id text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS ga4_enabled boolean NOT NULL DEFAULT false`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS ga4_measurement_id text`,
          client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS ga4_api_secret text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS google_click_id text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS google_gbraid text`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS google_wbraid text`,

          // ─── Nome de persona do bot no Inbox (22/09/2026) ──────────────────────
          // Ver comentário completo em src/lib/db/schema.ts (companies.agentDisplayName)
          // e drizzle/0012_companies_agent_display_name.sql (documental).
          client`ALTER TABLE companies ADD COLUMN IF NOT EXISTS agent_display_name text`,
          client`ALTER TABLE companies ADD COLUMN IF NOT EXISTS agent_display_name_manual boolean NOT NULL DEFAULT false`,

          // agent_activity_logs
          client`
            CREATE TABLE IF NOT EXISTS agent_activity_logs (
              id SERIAL PRIMARY KEY,
              company_id INTEGER REFERENCES companies(id) ON DELETE CASCADE,
              agent_name TEXT NOT NULL,
              agent_id TEXT,
              action TEXT NOT NULL,
              entity_type TEXT NOT NULL,
              entity_id TEXT,
              details JSONB,
              created_at TIMESTAMP DEFAULT NOW()
            )
          `,

          // message_jobs
          client`ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS external_wamid text`,
          client`ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS delivery_status text`,
          client`ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS message_order integer`,

          // Limpeza e correção definitiva de origens do Dr. Lucas (NUNCA é mineração)
          client`
            UPDATE recovery_leads 
            SET tracking_source = 'whatsapp_sac', event_type = 'atendimento' 
            WHERE (tracking_source ILIKE '%miner%' OR event_type ILIKE '%prospec%')
              AND company_id IN (SELECT id FROM companies WHERE slug ILIKE '%lucas%' OR name ILIKE '%lucas%')
          `,

          // Centralização das empresas dos Agentes:
          // A transferência de leads/mensagens de gastao-matos/casaldotrafego
          // para autonomia, e o DELETE definitivo de gastao-matos, SAÍRAM
          // deste array em 26/09/2026 (achado A07, auditoria Codex/gpt-6-astra,
          // ver bloco atômico logo depois deste Promise.allSettled). Motivo:
          // Promise.allSettled dispara todas as queries do array em PARALELO,
          // sem ordem garantida entre elas (cada `client\`...\`` já executa a
          // request assim que é chamado, antes mesmo do allSettled esperar);
          // a transferência podia terminar DEPOIS do DELETE em cascata, e uma
          // falha silenciosa (allSettled não aborta as demais) não impedia o
          // DELETE de rodar mesmo sem o dado ter sido migrado. Isso apagava
          // lead/mensagem de cliente real sem nunca ter chegado na AutonomIA.
          //
          // Garante as 5 empresas ativas do sistema: AutonomIA, Dr. Lucas, Gramado Plaza, Isabela Fanini e Amanda Felix
          // (autonomia é criada de novo aqui, redundante com o INSERT ...
          // ON CONFLICT DO NOTHING de dentro de consolidateAutonomiaCompany
          // logo abaixo do array — mantido assim de propósito, é idempotente
          // e sair daqui é risco à toa fora do escopo do achado A07).
          client`INSERT INTO companies (name, slug, plan) VALUES ('AutonomIA', 'autonomia', 'pro') ON CONFLICT (slug) DO NOTHING`,
          client`INSERT INTO companies (name, slug, plan) VALUES ('Gramado Plaza', 'gramado-plaza', 'pro') ON CONFLICT (slug) DO NOTHING`,
          client`INSERT INTO companies (name, slug, plan) VALUES ('Dr. Lucas', 'drlucas', 'pro') ON CONFLICT (slug) DO NOTHING`,
          client`INSERT INTO companies (name, slug, plan) VALUES ('Isabela Fanini', 'isabela-fanini', 'pro') ON CONFLICT (slug) DO NOTHING`,
          client`INSERT INTO companies (name, slug, plan) VALUES ('Amanda Felix', 'amanda', 'pro') ON CONFLICT (slug) DO NOTHING`,
          // Garante registro em settings para cada empresa
          client`INSERT INTO settings (company_id) SELECT id FROM companies ON CONFLICT (company_id) DO NOTHING`,

          // Fase 1 da resposta automática de IA (Nina/AutonomIA, 19/09/2026):
          // popula o SOUL só na primeira vez (nunca sobrescreve edição feita
          // depois pela tela de Configurações ou direto no banco).
          client`
            UPDATE settings
            SET ai_system_prompt = ${NINA_SOUL}
            FROM companies
            WHERE settings.company_id = companies.id
              AND companies.slug = 'autonomia'
              AND settings.ai_system_prompt IS NULL
          `,

          // Garante os proprietários, robôs e administradores como ativos de todas as empresas
          client`
            INSERT INTO company_members (company_id, email, name, role, status)
            SELECT c.id, 'amandafelixgolden@gmail.com', 'Amanda Felix', 'admin', 'ativo'
            FROM companies c
            WHERE NOT EXISTS (
              SELECT 1 FROM company_members cm 
              WHERE cm.company_id = c.id AND cm.email = 'amandafelixgolden@gmail.com'
            )
          `,
          client`
            INSERT INTO company_members (company_id, email, name, role, status)
            SELECT c.id, 'dr.trafego@gmail.com', 'Dr. Tráfego', 'admin', 'ativo'
            FROM companies c
            WHERE NOT EXISTS (
              SELECT 1 FROM company_members cm 
              WHERE cm.company_id = c.id AND cm.email = 'dr.trafego@gmail.com'
            )
          `,
          client`
            INSERT INTO company_members (company_id, email, name, role, status)
            SELECT c.id, 'agente.ia@casaldotrafego.com', 'Agente IA', 'admin', 'ativo'
            FROM companies c
            WHERE NOT EXISTS (
              SELECT 1 FROM company_members cm 
              WHERE cm.company_id = c.id AND cm.email = 'agente.ia@casaldotrafego.com'
            )
          `,
          client`
            INSERT INTO company_members (company_id, email, name, role, status)
            SELECT c.id, 'luana@casaldotrafego.com', 'Luana', 'admin', 'ativo'
            FROM companies c
            WHERE NOT EXISTS (
              SELECT 1 FROM company_members cm 
              WHERE cm.company_id = c.id AND cm.email = 'luana@casaldotrafego.com'
            )
          `,
          client`
            INSERT INTO company_members (company_id, email, name, role, status)
            SELECT c.id, 'renato@casaldotrafego.com', 'Renato', 'admin', 'ativo'
            FROM companies c
            WHERE NOT EXISTS (
              SELECT 1 FROM company_members cm 
              WHERE cm.company_id = c.id AND cm.email = 'renato@casaldotrafego.com'
            )
          `,
          client`
            INSERT INTO company_members (company_id, email, name, role, status)
            SELECT c.id, 'bia@casaldotrafego.com', 'Bia', 'admin', 'ativo'
            FROM companies c
            WHERE NOT EXISTS (
              SELECT 1 FROM company_members cm 
              WHERE cm.company_id = c.id AND cm.email = 'bia@casaldotrafego.com'
            )
          `,

          // ─── Instagram Comment-to-DM (Automações e Logs) ───────────────────────
          client`
            CREATE TABLE IF NOT EXISTS instagram_comment_automations (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              name TEXT NOT NULL,
              media_id TEXT,
              media_url TEXT,
              media_caption TEXT,
              keywords TEXT,
              match_type TEXT NOT NULL DEFAULT 'contains',
              dm_message TEXT NOT NULL,
              public_reply TEXT,
              hide_comment_after_reply BOOLEAN DEFAULT FALSE,
              active_hours_start TEXT,
              active_hours_end TEXT,
              is_active BOOLEAN DEFAULT TRUE,
              template_id TEXT,
              template_variables JSONB,
              consent_required BOOLEAN NOT NULL DEFAULT FALSE,
              meta_window_hours INTEGER NOT NULL DEFAULT 168,
              api_origin TEXT NOT NULL DEFAULT 'instagram_graph',
              total_triggered INTEGER DEFAULT 0,
              activated_at TIMESTAMP,
              created_at TIMESTAMP DEFAULT NOW(),
              updated_at TIMESTAMP DEFAULT NOW()
            )
          `,
          client`
            CREATE UNIQUE INDEX IF NOT EXISTS instagram_comment_automations_company_media_unique
            ON instagram_comment_automations (company_id, media_id)
            WHERE media_id IS NOT NULL AND media_id != ''
          `,
          client`
            CREATE TABLE IF NOT EXISTS instagram_comment_logs (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              automation_id INTEGER REFERENCES instagram_comment_automations(id) ON DELETE CASCADE,
              comment_id TEXT NOT NULL,
              commenter_id TEXT NOT NULL,
              commenter_username TEXT,
              media_id TEXT,
              comment_text TEXT,
              matched_keyword TEXT,
              dedupe_scope TEXT,
              status TEXT NOT NULL,
              error_message TEXT,
              sent_at TIMESTAMP,
              created_at TIMESTAMP DEFAULT NOW()
            )
          `,
          client`
            CREATE UNIQUE INDEX IF NOT EXISTS instagram_comment_logs_comment_unique 
            ON instagram_comment_logs (company_id, comment_id)
          `,
          client`
            CREATE UNIQUE INDEX IF NOT EXISTS instagram_comment_logs_user_media_unique
            ON instagram_comment_logs (automation_id, commenter_id, media_id)
          `,

          // ─── Gate de seguidor do Comment-to-DM (24/09/2026) ─────────────────────
          // Ver comentário completo em src/lib/db/schema.ts
          // (instagramCommentAutomations.requireFollowCheck e
          // recoveryLeads.pendingFollowCheckAutomationId).
          client`ALTER TABLE instagram_comment_automations ADD COLUMN IF NOT EXISTS require_follow_check BOOLEAN DEFAULT FALSE`,
          client`ALTER TABLE instagram_comment_automations ADD COLUMN IF NOT EXISTS template_id TEXT`,
          client`ALTER TABLE instagram_comment_automations ADD COLUMN IF NOT EXISTS template_variables JSONB`,
          client`ALTER TABLE instagram_comment_automations ADD COLUMN IF NOT EXISTS consent_required BOOLEAN NOT NULL DEFAULT FALSE`,
          client`ALTER TABLE instagram_comment_automations ADD COLUMN IF NOT EXISTS meta_window_hours INTEGER NOT NULL DEFAULT 168`,
          client`ALTER TABLE instagram_comment_automations ADD COLUMN IF NOT EXISTS api_origin TEXT NOT NULL DEFAULT 'instagram_graph'`,
          client`ALTER TABLE instagram_comment_automations ADD COLUMN IF NOT EXISTS trigger_type TEXT NOT NULL DEFAULT 'comment'`,
          client`ALTER TABLE instagram_comment_logs ADD COLUMN IF NOT EXISTS dedupe_scope TEXT`,
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS pending_follow_check_automation_id INTEGER REFERENCES instagram_comment_automations(id) ON DELETE SET NULL`,
          // FIX ALTO de QA (24/09/2026, 2ª rodada): contador de tentativas
          // sem confirmar, ver comentário completo em schema.ts.
          client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS pending_follow_check_attempts INTEGER DEFAULT 0`,

          // ─── Bloqueios de agenda por data (férias, congresso, feriado) ─────────
          // Fonte local usada pelo cron de follow-up. Para o Dr. Lucas, as
          // escritas manuais também são propagadas e confirmadas no Hermes.
          // Ver comentário completo no schema.ts em agendaBlockedDates.
          client`
            CREATE TABLE IF NOT EXISTS agenda_blocked_dates (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              date DATE NOT NULL,
              reason TEXT,
              created_at TIMESTAMP DEFAULT NOW()
            )
          `,
          client`
            CREATE UNIQUE INDEX IF NOT EXISTS agenda_blocked_dates_company_date_unique
            ON agenda_blocked_dates (company_id, date)
          `,

          // ─── Sync com Google Calendar real do Dr. Lucas (22/09/2026) ───────────
          // Ver comentário completo em schema.ts. Mecanismo REAL de produção é
          // aqui, não em drizzle/0011_*.sql (que é só documental) — é o
          // mesmo erro que atingiu recovery_leads antes, não repetir.
          client`ALTER TABLE agenda_blocked_dates ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual'`,
          client`ALTER TABLE agenda_blocked_dates ADD COLUMN IF NOT EXISTS external_ref text`,
          client`ALTER TABLE agenda_blocked_dates ADD COLUMN IF NOT EXISTS synced_at timestamp`,
          // Fix de QA (bug ALTO, 22/09/2026): reason vira campo calculado a
          // partir de bot_reason + google_reason, ver comentário em schema.ts.
          client`ALTER TABLE agenda_blocked_dates ADD COLUMN IF NOT EXISTS bot_reason text`,
          client`ALTER TABLE agenda_blocked_dates ADD COLUMN IF NOT EXISTS google_reason text`,

          // ─── Rate limit local da ponte de IA (Nina/Amanda, 19/09/2026) ─────────
          client`
            CREATE TABLE IF NOT EXISTS ai_bridge_calls (
              id SERIAL PRIMARY KEY,
              status TEXT NOT NULL,
              created_at TIMESTAMP DEFAULT NOW()
            )
          `,
          client`
            CREATE INDEX IF NOT EXISTS ai_bridge_calls_created_at_idx
            ON ai_bridge_calls (created_at)
          `,

          // ─── Saúde do SAC por empresa ───────────────────────────────────────
          // O índice parcial de incidentes garante uma única falha aberta por
          // funcionalidade mesmo quando duas abas fazem polling juntas.
          client`
            CREATE TABLE IF NOT EXISTS sac_health_checks (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              feature_key TEXT NOT NULL,
              label TEXT NOT NULL,
              description TEXT NOT NULL,
              status TEXT NOT NULL,
              severity TEXT NOT NULL,
              critical BOOLEAN NOT NULL DEFAULT FALSE,
              configured BOOLEAN NOT NULL DEFAULT FALSE,
              reason TEXT NOT NULL,
              latency_ms INTEGER,
              status_code INTEGER,
              checked_at TIMESTAMP NOT NULL DEFAULT NOW(),
              updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
              UNIQUE (company_id, feature_key)
            )
          `,
          client`CREATE INDEX IF NOT EXISTS sac_health_checks_company_checked_idx ON sac_health_checks (company_id, checked_at)`,
          client`
            CREATE TABLE IF NOT EXISTS sac_health_incidents (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              feature_key TEXT NOT NULL,
              label TEXT NOT NULL,
              severity TEXT NOT NULL,
              reason TEXT NOT NULL,
              fingerprint TEXT NOT NULL,
              is_open BOOLEAN NOT NULL DEFAULT TRUE,
              started_at TIMESTAMP NOT NULL DEFAULT NOW(),
              last_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
              recovered_at TIMESTAMP,
              last_check_id INTEGER,
              alert_sent_at TIMESTAMP,
              next_alert_at TIMESTAMP,
              recovery_alert_sent_at TIMESTAMP,
              last_alert_error TEXT
            )
          `,
          client`
            CREATE UNIQUE INDEX IF NOT EXISTS sac_health_incidents_open_feature_unique
            ON sac_health_incidents (company_id, feature_key) WHERE is_open = TRUE
          `,
          client`CREATE INDEX IF NOT EXISTS sac_health_incidents_company_started_idx ON sac_health_incidents (company_id, started_at)`,

          // ─── Meta Conversions API: log de envio de conversão (21/09/2026) ──────
          // Irmão de saída do webhook_received. uniqueIndex(company_id, event_id)
          // via UNIQUE inline garante que o mesmo evento (ex.: purchase_<txnId>)
          // nunca é mandado duas vezes, mesmo com retry. Ver src/lib/meta-conversions-api.ts.
          client`
            CREATE TABLE IF NOT EXISTS meta_conversion_events (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              lead_id INTEGER REFERENCES recovery_leads(id) ON DELETE SET NULL,
              event_name TEXT NOT NULL,
              event_id TEXT NOT NULL,
              pixel_id TEXT,
              status TEXT NOT NULL DEFAULT 'pending',
              http_status INTEGER,
              meta_response JSONB,
              error_message TEXT,
              attempts INTEGER NOT NULL DEFAULT 0,
              next_retry_at TIMESTAMP,
              created_at TIMESTAMP DEFAULT NOW(),
              sent_at TIMESTAMP,
              UNIQUE (company_id, event_id)
            )
          `,
          client`
            CREATE TABLE IF NOT EXISTS ga4_conversion_events (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              lead_id INTEGER REFERENCES recovery_leads(id) ON DELETE SET NULL,
              event_id TEXT NOT NULL,
              event_name TEXT NOT NULL,
              measurement_id TEXT NOT NULL,
              status TEXT NOT NULL DEFAULT 'pending',
              http_status INTEGER,
              ga4_response JSONB,
              error_message TEXT,
              attempts INTEGER NOT NULL DEFAULT 0,
              created_at TIMESTAMP DEFAULT NOW(),
              sent_at TIMESTAMP
            )
          `,
          client`CREATE UNIQUE INDEX IF NOT EXISTS ga4_conversion_events_company_event_unique ON ga4_conversion_events (company_id, event_id)`,

          // ─── Cursores de sync incremental Agents/CRM (22/09/2026) ─────────
          // Guarda uma linha por empresa + fonte + schema/chave da fonte. Usado
          // por sync-agents.ts para separar novidades de backfill histórico e
          // acabar com o LIMIT fixo que deixava histórico antigo preso para
          // sempre quando uma fonte tinha mais de 300 linhas.
          client`
            CREATE TABLE IF NOT EXISTS sync_cursors (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              source TEXT NOT NULL,
              source_key TEXT NOT NULL,
              newest_synced_at TIMESTAMP,
              newest_synced_id TEXT,
              backfill_before_at TIMESTAMP,
              backfill_before_id TEXT,
              last_run_at TIMESTAMP,
              created_at TIMESTAMP DEFAULT NOW(),
              updated_at TIMESTAMP DEFAULT NOW()
            )
          `,
          client`
            CREATE UNIQUE INDEX IF NOT EXISTS sync_cursors_company_source_key_unique
            ON sync_cursors (company_id, source, source_key)
          `,
          client`
            CREATE INDEX IF NOT EXISTS sync_cursors_source_lookup_idx
            ON sync_cursors (source, source_key)
          `,
          client`
            CREATE TABLE IF NOT EXISTS appointment_mirror (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              native_id TEXT NOT NULL,
              name TEXT NOT NULL,
              phone TEXT,
              phone_norm TEXT,
              consultation_at TIMESTAMPTZ NOT NULL,
              status TEXT NOT NULL,
              origin TEXT,
              cancelled_at TIMESTAMPTZ,
              source_synced_at TIMESTAMPTZ NOT NULL,
              mirrored_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
          `,
          client`
            CREATE UNIQUE INDEX IF NOT EXISTS appointment_mirror_company_native_unique
            ON appointment_mirror (company_id, native_id)
          `,
          client`
            CREATE INDEX IF NOT EXISTS appointment_mirror_company_phone_idx
            ON appointment_mirror (company_id, phone_norm)
          `,
          client`
            CREATE INDEX IF NOT EXISTS appointment_mirror_company_date_idx
            ON appointment_mirror (company_id, consultation_at)
          `,

          // Espelho da disponibilidade operacional dos bots nativos. Nunca é
          // lido pelos bots e portanto não controla atendimento real.
          client`
            CREATE TABLE IF NOT EXISTS native_availability_schedules (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE UNIQUE,
              schedule JSONB NOT NULL,
              source TEXT NOT NULL,
              source_label TEXT NOT NULL,
              source_cursor TEXT NOT NULL,
              captured_at TIMESTAMP NOT NULL,
              synced_at TIMESTAMP NOT NULL DEFAULT NOW(),
              created_at TIMESTAMP DEFAULT NOW(),
              updated_at TIMESTAMP DEFAULT NOW()
            )
          `,

          // Espelho de gramadoplazza.reservas. A fonte remota é lida pelo
          // cursor incremental de sync-agents.ts; esta tabela nunca recebe
          // nome nem telefone cru do hóspede.
          client`
            CREATE TABLE IF NOT EXISTS gramado_reservations (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              lead_id INTEGER REFERENCES recovery_leads(id) ON DELETE SET NULL,
              reserva_id TEXT NOT NULL,
              phone_norm TEXT,
              data DATE NOT NULL,
              horario_reservado TIME,
              horario_chegada TIME,
              pessoas INTEGER,
              valor_total NUMERIC(12,2),
              status TEXT NOT NULL,
              observacoes TEXT,
              mesas_unificadas BOOLEAN,
              atualizado_em TIMESTAMPTZ,
              synced_at TIMESTAMPTZ DEFAULT NOW()
            )
          `,
          client`
            CREATE UNIQUE INDEX IF NOT EXISTS gramado_reservations_company_reserva_unique
            ON gramado_reservations (company_id, reserva_id)
          `,
          client`
            CREATE INDEX IF NOT EXISTS gramado_reservations_lead_idx
            ON gramado_reservations (company_id, lead_id)
          `,
          client`
            CREATE INDEX IF NOT EXISTS gramado_reservations_phone_idx
            ON gramado_reservations (company_id, phone_norm)
          `,
        ])

        // Esta chave depende das colunas adicionadas acima; mantenha a criação
        // fora do Promise.allSettled para não haver corrida em banco existente.
        // O instante de ativação também fica fora do lote paralelo: em banco
        // novo a tabela acabou de ser criada acima; em banco existente, o
        // backfill só pode acontecer depois do ADD COLUMN.
        await client`ALTER TABLE instagram_comment_automations ADD COLUMN IF NOT EXISTS activated_at TIMESTAMP`
        await client`UPDATE instagram_comment_automations SET activated_at = created_at WHERE is_active = true AND activated_at IS NULL`
        await client`
          CREATE UNIQUE INDEX IF NOT EXISTS instagram_comment_automations_company_template_unique
          ON instagram_comment_automations (company_id, template_id)
          WHERE template_id IS NOT NULL AND template_id != ''
        `

        // ─── Credenciais de agente com entropia real (26/09/2026, achado de ────
        // auditoria de segurança P0, reproduzido) ───────────────────────────────
        // As duas UPDATEs que geravam agent_bia_api_key / agent_luana_api_key /
        // agent_renato_api_key / invite_token por md5(slug + id numérico) foram
        // REMOVIDAS do Promise.allSettled acima: quem soubesse o slug e o id da
        // empresa (nenhum dos dois é secreto) recalculava a credencial sozinho,
        // sem entropia privada nenhuma. A geração agora usa crypto.randomBytes
        // (Node), por isso roda fora de SQL puro, uma empresa de cada vez, só
        // para quem ainda está NULL — igual ao padrão de fora do
        // Promise.allSettled já usado abaixo (falha loga em vez de sumir).
        // Empresa que já tinha chave md5 antiga (provavelmente todas as de
        // produção hoje) CONTINUA com ela até ser rotacionada: ver
        // POST /api/admin/companies/[id]/rotate-key (uma empresa por vez, nunca
        // em massa sem autorização explícita).
        try {
          type PendingAgentKeyRow = {
            company_id: number
            slug: string
            agent_bia_api_key: string | null
            agent_luana_api_key: string | null
            agent_renato_api_key: string | null
          }
          const pendingKeys = (await client`
            SELECT s.company_id, c.slug,
                   s.agent_bia_api_key, s.agent_luana_api_key, s.agent_renato_api_key
            FROM settings s
            JOIN companies c ON c.id = s.company_id
            WHERE s.agent_bia_api_key IS NULL
               OR s.agent_luana_api_key IS NULL
               OR s.agent_renato_api_key IS NULL
          `) as PendingAgentKeyRow[]
          for (const row of pendingKeys) {
            if (!row.agent_bia_api_key) {
              await client`
                UPDATE settings SET agent_bia_api_key = ${'sac_bia_' + row.slug + '_' + randomBytes(24).toString('hex')}
                WHERE company_id = ${row.company_id} AND agent_bia_api_key IS NULL
              `
            }
            if (!row.agent_luana_api_key) {
              await client`
                UPDATE settings SET agent_luana_api_key = ${'sac_luana_' + row.slug + '_' + randomBytes(24).toString('hex')}
                WHERE company_id = ${row.company_id} AND agent_luana_api_key IS NULL
              `
            }
            if (!row.agent_renato_api_key) {
              await client`
                UPDATE settings SET agent_renato_api_key = ${'sac_renato_' + row.slug + '_' + randomBytes(24).toString('hex')}
                WHERE company_id = ${row.company_id} AND agent_renato_api_key IS NULL
              `
            }
          }

          type PendingInviteRow = { id: number; slug: string }
          const pendingInvites = (await client`
            SELECT id, slug FROM companies WHERE invite_token IS NULL
          `) as PendingInviteRow[]
          for (const row of pendingInvites) {
            await client`
              UPDATE companies SET invite_token = ${'sac_company_' + row.slug + '_' + randomBytes(24).toString('hex')}
              WHERE id = ${row.id} AND invite_token IS NULL
            `
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error('[DB Schema Sync Error] Falha ao gerar credenciais de agente com entropia real:', message)
        }

        // Consolidação AutonomIA (transferência + delete de gastao-matos):
        // função própria, ver comentário completo em consolidateAutonomiaCompany
        // no topo deste arquivo (achado A07, 26/09/2026).
        await consolidateAutonomiaCompany(client)

        // Upload e disparo são etapas separadas. Estas tabelas guardam o
        // draft e seus destinatários; message_jobs só nasce na confirmação.
        try {
          await client`
            CREATE TABLE IF NOT EXISTS mass_dispatch_batches (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              file_name TEXT,
              event_type TEXT NOT NULL,
              tracking_source TEXT NOT NULL,
              status TEXT NOT NULL DEFAULT 'draft',
              recipient_count INTEGER NOT NULL DEFAULT 0,
              confirmed_at TIMESTAMP,
              created_at TIMESTAMP DEFAULT NOW()
            )
          `
          await client`
            CREATE TABLE IF NOT EXISTS mass_dispatch_recipients (
              id SERIAL PRIMARY KEY,
              batch_id INTEGER NOT NULL REFERENCES mass_dispatch_batches(id) ON DELETE CASCADE,
              lead_id INTEGER NOT NULL REFERENCES recovery_leads(id) ON DELETE CASCADE,
              created_at TIMESTAMP DEFAULT NOW()
            )
          `
          await client`
            CREATE UNIQUE INDEX IF NOT EXISTS mass_dispatch_recipients_batch_lead_unique
            ON mass_dispatch_recipients (batch_id, lead_id)
          `
          await client`ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS mass_dispatch_batch_id INTEGER REFERENCES mass_dispatch_batches(id) ON DELETE SET NULL`
          await client`ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS message_snapshot JSONB`
          await client`ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0`
          await client`ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS processing_started_at TIMESTAMP`
          await client`
            CREATE UNIQUE INDEX IF NOT EXISTS message_jobs_mass_dispatch_unique
            ON message_jobs (mass_dispatch_batch_id, lead_id, message_id)
          `
          await client`ALTER TABLE mass_dispatch_batches ADD COLUMN IF NOT EXISTS dispatch_source text NOT NULL DEFAULT 'sequence'`
          await client`ALTER TABLE mass_dispatch_batches ADD COLUMN IF NOT EXISTS requested_count integer NOT NULL DEFAULT 0`
          await client`ALTER TABLE mass_dispatch_batches ADD COLUMN IF NOT EXISTS skipped_count integer NOT NULL DEFAULT 0`
          await client`ALTER TABLE mass_dispatch_batches ADD COLUMN IF NOT EXISTS template_name text`
          await client`ALTER TABLE mass_dispatch_batches ADD COLUMN IF NOT EXISTS template_language text`
          await client`ALTER TABLE mass_dispatch_batches ADD COLUMN IF NOT EXISTS template_variables_map jsonb`
          await client`ALTER TABLE mass_dispatch_batches ADD COLUMN IF NOT EXISTS template_snapshot jsonb`
          await client`ALTER TABLE mass_dispatch_batches ADD COLUMN IF NOT EXISTS updated_at timestamp`
          await client`
            CREATE UNIQUE INDEX IF NOT EXISTS message_jobs_direct_template_unique
            ON message_jobs (mass_dispatch_batch_id, lead_id)
            WHERE mass_dispatch_batch_id IS NOT NULL AND message_id IS NULL
          `
          await client`
            CREATE TABLE IF NOT EXISTS mass_dispatch_phone_cooldowns (
              meta_phone_number_id TEXT PRIMARY KEY,
              cooldown_until TIMESTAMP NOT NULL,
              reason TEXT,
              updated_at TIMESTAMP DEFAULT NOW()
            )
          `
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error('[DB Schema Sync Error] Falha ao criar infraestrutura de disparo em massa:', message)
        }

        // ─── Follow-up transacional de Pix pendente (60 min) ───────────────
        // O default unknown é deliberadamente fechado: uma instalação antiga
        // não pode começar a enviar templates sem que o opt-in seja registrado.
        try {
          await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS whatsapp_consent_status text NOT NULL DEFAULT 'unknown'`
          await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS whatsapp_consent_at timestamp`
          await client`ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS job_type text`
          await client`ALTER TABLE message_jobs ADD COLUMN IF NOT EXISTS idempotency_key text`
          await client`
            CREATE UNIQUE INDEX IF NOT EXISTS message_jobs_idempotency_key_unique
            ON message_jobs (idempotency_key)
          `
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error('[DB Schema Sync Error] Falha ao criar infraestrutura do follow-up Pix:', message)
        }

        // ─── Tags livres de lead (25/09/2026) ──────────────────────────────
        // Ver comentário completo em src/lib/db/schema.ts (leadTags) e no
        // contrato da rota src/app/api/leads/[leadId]/tags/route.ts.
        // Fora do Promise.allSettled acima de propósito (QA 25/09/2026, item
        // médio): aquele array nunca inspeciona o resultado de cada
        // statement, então uma falha ali some em silêncio — mesmo padrão já
        // usado abaixo para os índices de dedup de whatsapp_messages e
        // recovery_leads.
        try {
          await client`
            CREATE TABLE IF NOT EXISTS lead_tags (
              id SERIAL PRIMARY KEY,
              lead_id INTEGER NOT NULL REFERENCES recovery_leads(id) ON DELETE CASCADE,
              tag TEXT NOT NULL,
              scope_channel TEXT,
              created_at TIMESTAMP DEFAULT NOW(),
              created_by TEXT
            )
          `
          await client`
            ALTER TABLE lead_tags ADD COLUMN IF NOT EXISTS scope_channel TEXT
          `
          // Uma tentativa anterior, depois revertida, pode ter deixado tags
          // gerais duplicadas porque NULL não era protegido pelo índice.
          // Limpar antes do DROP + CREATE garante que dados legados não
          // façam a criação do índice correto falhar silenciosamente.
          await client`
            DELETE FROM lead_tags
            WHERE id IN (
              SELECT id
              FROM (
                SELECT
                  id,
                  ROW_NUMBER() OVER (
                    PARTITION BY lead_id, tag, COALESCE(scope_channel, '')
                    ORDER BY created_at ASC NULLS LAST, id ASC
                  ) AS duplicate_position
                FROM lead_tags
              ) AS ranked_lead_tags
              WHERE duplicate_position > 1
            )
          `
          // Uma versão revertida já usou este mesmo nome com uma definição
          // incorreta (sem COALESCE). DROP + CREATE é intencional: IF NOT
          // EXISTS preservaria silenciosamente o índice malformado.
          await client`
            DROP INDEX IF EXISTS lead_tags_lead_tag_scope_unique
          `
          await client`
            CREATE UNIQUE INDEX lead_tags_lead_tag_scope_unique
            ON lead_tags (lead_id, tag, COALESCE(scope_channel, ''))
          `
          await client`
            DROP INDEX IF EXISTS lead_tags_lead_tag_unique
          `
          await client`
            CREATE INDEX IF NOT EXISTS lead_tags_tag_idx
            ON lead_tags (tag)
          `
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error('[DB Schema Sync Error] Falha ao criar a tabela lead_tags ou seus índices:', message)
        }

        try {
          await client`ALTER TABLE instagram_comment_automations ADD COLUMN IF NOT EXISTS auto_tag TEXT`
          await client`CREATE UNIQUE INDEX IF NOT EXISTS instagram_comment_logs_direct_rule_user_unique ON instagram_comment_logs (automation_id, commenter_id) WHERE media_id IS NULL`
          await client`CREATE UNIQUE INDEX IF NOT EXISTS instagram_comment_logs_both_rule_user_unique ON instagram_comment_logs (automation_id, commenter_id) WHERE dedupe_scope = 'both'`
          await client`
            CREATE TABLE IF NOT EXISTS instagram_inbound_tag_rules (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              name TEXT NOT NULL,
              trigger TEXT NOT NULL CHECK (trigger IN ('direct', 'story_reply')),
              keywords TEXT,
              match_type TEXT NOT NULL DEFAULT 'contains' CHECK (match_type IN ('contains', 'exact', 'any')),
              tag TEXT NOT NULL,
              is_active BOOLEAN NOT NULL DEFAULT true,
              created_at TIMESTAMP DEFAULT NOW(),
              updated_at TIMESTAMP DEFAULT NOW()
            )
          `
          await client`
            CREATE INDEX IF NOT EXISTS instagram_inbound_tag_rules_company_trigger_idx
            ON instagram_inbound_tag_rules (company_id, trigger)
          `
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error('[DB Schema Sync Error] Falha ao criar regras de tag inbound do Instagram:', message)
        }

        // ─── Idempotência contra reentrega de webhook da Meta (20/09/2026, ────
        // ampliado 21/09/2026 pra incluir company_id, achado do QA 2ª rodada)
        // Fora do Promise.allSettled acima de propósito: aquele array nunca
        // inspeciona o resultado de cada statement, então uma falha ali some
        // em silêncio. Esta CREATE UNIQUE INDEX só falha se já existir
        // external_id duplicado (mesmo company_id+channel, direction='inbound')
        // em produção, e isso precisa aparecer no log em vez de sumir — sem o
        // índice, só a camada 1 (SELECT antes do insert, ver
        // src/lib/webhook-dedup.ts) protege contra reentrega, sem fechar a
        // corrida entre requisições concorrentes.
        //
        // O índice antigo (channel, external_id), sem company_id, é
        // removido primeiro: "CREATE UNIQUE INDEX IF NOT EXISTS" com um nome
        // novo não apaga o antigo sozinho, e mantê-lo não protegeria nada a
        // mais (o novo já cobre o mesmo par channel+external_id, só que
        // também escopado por empresa) e ficaria como índice morto.
        //
        // CONCURRENTLY foi tentado em 26/09/2026 (achado A07 da auditoria
        // Codex/gpt-6-astra) pra reduzir lock entre instâncias serverless
        // concorrentes, e revertido no mesmo dia (achado do QA sobre o
        // próprio fix A07): se a conexão cair no meio de um CREATE INDEX
        // CONCURRENTLY (plausível em serverless real: timeout, cold start
        // reciclado, Neon HTTP cortando a conexão), o índice fica no
        // catálogo com indisvalid=false (inválido, inútil) e o
        // "IF NOT EXISTS" do próximo cold start só olha se o NOME existe,
        // não se é válido — o índice fica quebrado PRA SEMPRE, em silêncio,
        // só um NOTICE que ninguém vê. Este índice específico protege
        // contra mensagem de WhatsApp duplicada: se quebrar sem avisar,
        // a proteção contra duplicata desliga sem ninguém saber. Sem
        // CONCURRENTLY o DROP/CREATE toma lock breve, mas é atômico e não
        // tem esse modo de falha silenciosa.
        try {
          await client`DROP INDEX IF EXISTS whatsapp_messages_inbound_external_id_unique`
          await client`
            CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_messages_inbound_company_channel_external_id_unique
            ON whatsapp_messages (company_id, channel, external_id)
            WHERE external_id IS NOT NULL AND direction = 'inbound'
          `
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error(
            '[DB Schema Sync Error] Falha ao criar whatsapp_messages_inbound_company_channel_external_id_unique ' +
              '(provável causa: já existe external_id duplicado em whatsapp_messages para o mesmo company_id+channel ' +
              "com direction='inbound'; rode " +
              "\"SELECT company_id, channel, external_id, count(*) FROM whatsapp_messages WHERE external_id IS NOT NULL AND direction='inbound' GROUP BY company_id, channel, external_id HAVING count(*) > 1\" " +
              'e resolva as duplicatas antes de tentar de novo):',
            message,
          )
        }

        // ─── Idempotência dos webhooks de atendimento contra lead duplicado ───
        // (21/09/2026, achado do QA 2ª rodada, severidade ALTA; predicado
        // ampliado com 'hermes' em 22/09/2026, achado CRÍTICO da 2ª rodada
        // seguinte): mesmo padrão do índice acima, fora do Promise.allSettled
        // de propósito para que uma falha apareça no log em vez de sumir.
        // O DROP antes do CREATE é indispensável aqui: sem ele, o índice
        // antigo (predicado sem 'hermes') já existe em produção e o
        // "IF NOT EXISTS" pula a criação, deixando o predicado velho pra
        // sempre, o que quebra com "there is no unique or exclusion
        // constraint matching ON CONFLICT" toda vez que uma rota (hermes,
        // whatsapp, instagram) fizer ON CONFLICT com o predicado novo. Só
        // falha se já existir company_id+phone duplicado entre leads de
        // atendimento (platform IN ('instagram','sac','hermes')) em
        // produção; leads de VENDA (hotmart etc.) não entram nessa condição
        // e não são afetados.
        //
        // CONCURRENTLY foi tentado em 26/09/2026 (achado A07) e revertido no
        // mesmo dia (achado do QA sobre o próprio fix A07, mesmo motivo do
        // bloco de whatsapp_messages logo acima): se a conexão cair no meio
        // de um CREATE INDEX CONCURRENTLY, o índice fica inválido no
        // catálogo em silêncio. Este bloco em particular usa o MESMO nome
        // no DROP e no CREATE, então cada cold start futuro já tenta
        // recriá-lo (se autocura sozinho), mas ainda assim fica uma janela
        // com o índice quebrado até o próximo cold start passar por aqui —
        // sem CONCURRENTLY não existe essa janela. Nota pra quem mexer aqui
        // de novo: este DROP+CREATE roda a CADA cold start (não só na
        // primeira vez), porque o DROP é incondicional; ficou assim de
        // propósito (mudar isso é risco à parte, fora de escopo) —
        // considerar no futuro checar antes se o índice já existe com a
        // definição certa, pra não reconstruir toda vez.
        try {
          await client`DROP INDEX IF EXISTS recovery_leads_chat_company_phone_unique`
          await client`
            CREATE UNIQUE INDEX IF NOT EXISTS recovery_leads_chat_company_phone_unique
            ON recovery_leads (company_id, phone)
            WHERE platform IN ('instagram', 'sac', 'hermes', 'import_planilha')
          `
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error(
            '[DB Schema Sync Error] Falha ao criar recovery_leads_chat_company_phone_unique ' +
              '(provável causa: já existe phone duplicado em recovery_leads para o mesmo company_id entre ' +
              "leads de atendimento ou planilha; rode " +
              "\"SELECT company_id, phone, count(*) FROM recovery_leads WHERE platform IN ('instagram','sac','hermes','import_planilha') GROUP BY company_id, phone HAVING count(*) > 1\" " +
              'e resolva as duplicatas (mesclar os leads e as mensagens do lead perdedor no vencedor) antes de tentar de novo):',
            message,
          )
        }

        // ─── SAC Lote 1: Card de contexto, notas, respostas, pendências e auditoria ─
        try {
          await client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS ai_agent_key TEXT`

          await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS request_summary TEXT`
          await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS request_message_id INTEGER`
          await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS commitment TEXT`
          await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS next_action TEXT`
          await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS human_owner_member_id INTEGER REFERENCES company_members(id) ON DELETE SET NULL`
          await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS next_action_due_at TIMESTAMP`
          await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS sac_case_state TEXT DEFAULT 'aberto'`
          await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS context_version INTEGER DEFAULT 1`
          await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS context_updated_by TEXT`
          await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS bot_control_version INTEGER DEFAULT 1`

          await client`ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS send_state TEXT`
          await client`ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS client_request_id TEXT`
          await client`ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS send_error TEXT`

          await client`
            CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_messages_company_client_req_unique
            ON whatsapp_messages (company_id, client_request_id)
            WHERE client_request_id IS NOT NULL
          `

          await client`
            CREATE TABLE IF NOT EXISTS sac_internal_notes (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              lead_id INTEGER NOT NULL REFERENCES recovery_leads(id) ON DELETE CASCADE,
              author_type TEXT NOT NULL DEFAULT 'human',
              author_id TEXT,
              author_name TEXT,
              body TEXT NOT NULL,
              created_at TIMESTAMP DEFAULT NOW(),
              updated_at TIMESTAMP DEFAULT NOW(),
              deleted_at TIMESTAMP
            )
          `
          await client`
            CREATE INDEX IF NOT EXISTS sac_internal_notes_company_lead_created_idx
            ON sac_internal_notes (company_id, lead_id, created_at)
          `

          await client`
            CREATE TABLE IF NOT EXISTS sac_approved_replies (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              title TEXT NOT NULL,
              shortcut TEXT,
              body TEXT NOT NULL,
              variables JSONB,
              approval_state TEXT NOT NULL DEFAULT 'draft',
              version INTEGER NOT NULL DEFAULT 1,
              approved_by TEXT,
              approved_at TIMESTAMP,
              created_at TIMESTAMP DEFAULT NOW(),
              updated_at TIMESTAMP DEFAULT NOW()
            )
          `
          await client`
            CREATE INDEX IF NOT EXISTS sac_approved_replies_company_state_idx
            ON sac_approved_replies (company_id, approval_state)
          `
          await client`
            CREATE UNIQUE INDEX IF NOT EXISTS sac_approved_replies_company_shortcut_unique
            ON sac_approved_replies (company_id, shortcut)
            WHERE shortcut IS NOT NULL
          `
          // drizzle/0035: chave de idempotência por tenant. O schema.ts já a seleciona;
          // sem a coluna, GET/POST /api/approved-replies devolvem 500.
          await client`ALTER TABLE sac_approved_replies ADD COLUMN IF NOT EXISTS idempotency_key TEXT`
          await client`
            CREATE UNIQUE INDEX IF NOT EXISTS sac_approved_replies_company_idempotency_unique
            ON sac_approved_replies (company_id, idempotency_key)
            WHERE idempotency_key IS NOT NULL
          `

          await client`
            CREATE TABLE IF NOT EXISTS sac_pending_items (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              lead_id INTEGER NOT NULL REFERENCES recovery_leads(id) ON DELETE CASCADE,
              rule_type TEXT NOT NULL,
              source_key TEXT NOT NULL,
              reason TEXT NOT NULL,
              human_owner_member_id INTEGER REFERENCES company_members(id) ON DELETE SET NULL,
              due_at TIMESTAMP,
              state TEXT NOT NULL DEFAULT 'pendente',
              created_at TIMESTAMP DEFAULT NOW(),
              resolved_at TIMESTAMP
            )
          `
          await client`
            CREATE UNIQUE INDEX IF NOT EXISTS sac_pending_items_company_lead_rule_source_unique
            ON sac_pending_items (company_id, lead_id, rule_type, source_key)
          `
          await client`
            CREATE INDEX IF NOT EXISTS sac_pending_items_company_state_due_idx
            ON sac_pending_items (company_id, state, due_at)
          `

          await client`
            CREATE TABLE IF NOT EXISTS sac_audit_events (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              lead_id INTEGER REFERENCES recovery_leads(id) ON DELETE CASCADE,
              type TEXT NOT NULL,
              actor_type TEXT NOT NULL,
              actor_id TEXT,
              actor_name TEXT,
              reference_type TEXT,
              reference_id TEXT,
              payload JSONB,
              occurred_at TIMESTAMP DEFAULT NOW()
            )
          `
          await client`
            CREATE INDEX IF NOT EXISTS sac_audit_events_company_lead_occurred_idx
            ON sac_audit_events (company_id, lead_id, occurred_at)
          `
          await client`ALTER TABLE settings ADD COLUMN IF NOT EXISTS sac_followup_stage_ids JSONB NOT NULL DEFAULT '[]'::jsonb`
          await client`ALTER TABLE recovery_leads ADD COLUMN IF NOT EXISTS sac_case_episode INTEGER NOT NULL DEFAULT 1`
          await client`ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS outbound_payload_hash TEXT`
          await client`ALTER TABLE whatsapp_messages ALTER COLUMN send_state DROP DEFAULT`
          await client`ALTER TABLE sac_approved_replies ALTER COLUMN approval_state SET DEFAULT 'draft'`
          await client`
            CREATE UNIQUE INDEX IF NOT EXISTS company_members_company_user_unique
            ON company_members (company_id, stack_auth_user_id) WHERE stack_auth_user_id IS NOT NULL
          `
          await client`
            DO $$ BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM pg_constraint
                WHERE conname = 'recovery_leads_request_message_id_fkey'
                  AND conrelid = 'recovery_leads'::regclass
              ) THEN
                ALTER TABLE recovery_leads ADD CONSTRAINT recovery_leads_request_message_id_fkey
                  FOREIGN KEY (request_message_id) REFERENCES whatsapp_messages(id)
                  ON DELETE SET NULL NOT VALID;
              END IF;
            END $$
          `
          // Chave persistente de pausa do bot por empresa/escopo (aditivo,
          // idempotente; espelha drizzle/0041_company_pause_switches.sql).
          await client`
            CREATE TABLE IF NOT EXISTS company_pause_switches (
              id SERIAL PRIMARY KEY,
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              scope TEXT NOT NULL,
              active BOOLEAN NOT NULL DEFAULT FALSE,
              paused_at TIMESTAMP,
              paused_by TEXT,
              reason TEXT,
              updated_at TIMESTAMP DEFAULT NOW()
            )
          `
          await client`
            CREATE UNIQUE INDEX IF NOT EXISTS company_pause_switches_company_scope_unique
            ON company_pause_switches (company_id, scope)
          `
          await client`
            CREATE TABLE IF NOT EXISTS sac_rule_states (
              company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
              lead_id INTEGER NOT NULL REFERENCES recovery_leads(id) ON DELETE CASCADE,
              rule_type TEXT NOT NULL,
              active BOOLEAN NOT NULL DEFAULT FALSE,
              fingerprint TEXT,
              occurrence_number INTEGER NOT NULL DEFAULT 0,
              updated_at TIMESTAMP DEFAULT NOW()
            )
          `
          await client`
            CREATE UNIQUE INDEX IF NOT EXISTS sac_rule_states_company_lead_rule_unique
            ON sac_rule_states (company_id, lead_id, rule_type)
          `
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          console.error('[DB Schema Sync Error] Falha ao criar infraestrutura SAC Lote 1:', message)
          throw err
        }
      } catch (err: any) {
        console.error('[DB Schema Sync Error]', err?.message || err)
        throw err
      }
    })().catch(error => {
      _migrationPromise = null
      throw error
    })
  }
  // Etapas não críticas de CRM e Meta: executadas fora do
  // caminho crítico do boot após as colunas críticas existirem; nunca bloqueia
  // nem faz falhar requisições, e em caso de erro tenta novamente no máximo a
  // cada 60s (cooldown em memória).
  void _migrationPromise
    .then(() => {
      triggerCrmParityNonCritical(client)
      triggerLeadFormAuditNonCritical(client)
    })
    .catch(() => {
      // Erro do boot crítico já é propagado pela promessa retornada abaixo.
    })
  return _migrationPromise
}

function ensureMetaLeadFormsSchema(client: SchemaSqlClient): Promise<void> {
  _metaLeadFormsMigration ??= migrateMetaLeadFormsSettings(client).catch(error => {
    _metaLeadFormsMigration = null
    console.error('[DB Schema Sync Error] Falha na migração de formulários Meta.')
    throw error
  })
  return _metaLeadFormsMigration
}

export async function ensureSchema(client: SchemaSqlClient): Promise<void> {
  await ensureCoreSchema(client)
  await ensureMetaLeadFormsSchema(client)
}

export async function ensureSchemaForQueries(client: SchemaSqlClient): Promise<void> {
  await ensureCoreSchema(client)
  // As consultas que precisam das colunas Meta aguardam a etapa crítica antes de usar o db.
  void ensureMetaLeadFormsSchema(client).catch(() => {})
}

function rawSchemaClient() {
  _rawClient ??= neon(process.env.DATABASE_URL!)
  return _rawClient
}

export function ensureMetaLeadFormsSettingsReady(): Promise<void> {
  return ensureSchema(rawSchemaClient())
}

export const db = new Proxy({} as Db, {
  get(_, prop) {
    if (!_db) {
      const rawClient = rawSchemaClient()
      const pair = createNeonDbPair(rawClient, ensureSchemaForQueries)
      _db = pair.wrapped
      _rawDb = pair.raw
    }
    if (prop === 'batch') {
      // batch precisa do cliente neon sem embrulho (ver neon-client.ts).
      return async (queries: Parameters<Db['batch']>[0]) => {
        await ensureSchemaForQueries(_rawClient)
        return _rawDb!.batch(queries)
      }
    }
    return Reflect.get(_db, prop)
  },
})
