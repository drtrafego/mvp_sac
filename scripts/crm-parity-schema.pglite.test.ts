// Fatia 1 (Paridade CRM): validação comportamental de schema aditivo,
// idempotência de drizzle/0057_crm_parity_additive.sql, índices únicos/parciais,
// separação crítico vs não-crítico com cooldown de 60s, serialização via
// pg_advisory_xact_lock, schema public fixo e máscara de metaPageAccessToken
// contra PGlite descartável. Nunca usa DATABASE_URL nem dados reais.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, mock, test } from 'node:test'
import { getTableColumns } from 'drizzle-orm'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/pglite'
import { PGlite } from '@electric-sql/pglite'
import * as dbIndex from '../src/lib/db/index'
import { createNeonDbPair } from '../src/lib/db/neon-client'
import * as schema from '../src/lib/db/schema'
import { maskSettingsRow, shouldWriteSettingsField } from '../src/lib/settings-mask'
import { createSacTestDatabase } from './sac-test-pglite'

const MIGRATION_PATH = resolve('drizzle/0057_crm_parity_additive.sql')

type SqlTagClient = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>

const FATIA1_SQL_PATTERN =
  /information_schema\.(columns|tables)|pg_indexes|pg_advisory_xact_lock|sheets_integrations|recovery_leads_pending_ad_attribution_idx|recovery_leads_company_leadgen_unique|\b(job_title|follow_up_has_time|ctwa_clid|ad_attribution_synced_at|ad_attribution_attempts|ad_attribution_last_error|meta_form_id|meta_leadgen_id|meta_form_name|form_data|meta_page_access_token|meta_leadgen_verify_token)\b/i

function createPgliteSqlAdapter(
  pg: PGlite,
  options?: {
    onlyFatia1OnPglite?: boolean
    faultOnSql?: (sqlText: string) => Error | null
    onQuery?: (sqlText: string) => void | Promise<void>
  },
) {
  const executed: string[] = []
  const client: SqlTagClient = async (strings, ...values) => {
    const sqlText = strings.reduce(
      (acc, part, idx) => acc + part + (idx < values.length ? `$${idx + 1}` : ''),
      '',
    )
    if (options?.onlyFatia1OnPglite && !FATIA1_SQL_PATTERN.test(sqlText) && !/^\s*SELECT\s+1\b/i.test(sqlText)) {
      return []
    }
    executed.push(sqlText)
    if (options?.onQuery) {
      await options.onQuery(sqlText)
    }
    const injectedError = options?.faultOnSql?.(sqlText) ?? null
    if (injectedError) {
      throw injectedError
    }
    const res = await pg.query(sqlText, values)
    return res.rows
  }
  return { client, executed }
}

function hasPgCode(code: string) {
  return (error: unknown): boolean => {
    if (typeof error !== 'object' || error === null) return false
    const direct = (error as { code?: unknown }).code
    if (direct === code) return true
    const cause = (error as { cause?: { code?: unknown } }).cause
    return cause?.code === code
  }
}

async function createLegacyFixture() {
  const pg = new PGlite()
  await pg.exec(`
    CREATE TABLE public.companies (
      id serial PRIMARY KEY,
      name text NOT NULL,
      slug text UNIQUE NOT NULL
    );

    CREATE TABLE public.settings (
      id serial PRIMARY KEY,
      company_id integer NOT NULL UNIQUE REFERENCES public.companies(id) ON DELETE CASCADE,
      meta_verify_token text,
      home_layout text
    );

    CREATE TABLE public.recovery_leads (
      id serial PRIMARY KEY,
      company_id integer NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
      platform text,
      event_type text NOT NULL,
      phone text NOT NULL,
      name text,
      email text,
      meta_ad_id text,
      status text DEFAULT 'pending',
      created_at timestamp DEFAULT NOW(),
      updated_at timestamp DEFAULT NOW()
    );

    CREATE UNIQUE INDEX recovery_leads_chat_company_phone_unique
      ON public.recovery_leads (company_id, phone)
      WHERE platform IN ('instagram', 'sac', 'hermes', 'import_planilha');

    INSERT INTO public.companies (id, name, slug) VALUES
      (1, 'Empresa Alfa Teste', 'empresa-alfa-teste'),
      (2, 'Empresa Beta Teste', 'empresa-beta-teste');

    INSERT INTO public.settings (company_id, meta_verify_token, home_layout) VALUES
      (1, 'verify-alfa-legado', 'vendas'),
      (2, 'verify-beta-legado', NULL);

    INSERT INTO public.recovery_leads (id, company_id, platform, event_type, phone, name, email, meta_ad_id, status) VALUES
      (10, 1, 'sac', 'atendimento', '5511999990001', 'Maria Teste', 'maria@exemplo.invalid', 'ad-legado-100', 'pending'),
      (11, 2, 'hotmart', 'PURCHASE_APPROVED', '5511999990002', 'Joao Teste', 'joao@exemplo.invalid', NULL, 'converted');
  `)

  const migrationSql = await readFile(MIGRATION_PATH, 'utf8')
  return {
    pg,
    migrationSql,
    async migrate() {
      await pg.exec(migrationSql)
    },
  }
}

describe('Fatia 1 — Schema aditivo CRM Parity e máscara de credenciais', () => {
  test('1. aplica 0057_crm_parity_additive.sql duas vezes com idempotência e preserva dados legados', async () => {
    const f = await createLegacyFixture()
    try {
      await f.migrate()
      await f.migrate()

      const { rows: legacyLeads } = await f.pg.query<{
        id: number
        company_id: number
        name: string
        phone: string
        status: string
        job_title: string | null
        follow_up_has_time: boolean
        ctwa_clid: string | null
        ad_attribution_synced_at: Date | null
        ad_attribution_attempts: number
        ad_attribution_last_error: string | null
        meta_form_id: string | null
        meta_leadgen_id: string | null
        meta_form_name: string | null
        form_data: Record<string, unknown> | null
      }>(`
        SELECT id, company_id, name, phone, status,
               job_title, follow_up_has_time, ctwa_clid,
               ad_attribution_synced_at, ad_attribution_attempts, ad_attribution_last_error,
               meta_form_id, meta_leadgen_id, meta_form_name, form_data
        FROM public.recovery_leads
        ORDER BY id
      `)
      assert.equal(legacyLeads.length, 2)
      assert.deepEqual(legacyLeads[0], {
        id: 10,
        company_id: 1,
        name: 'Maria Teste',
        phone: '5511999990001',
        status: 'pending',
        job_title: null,
        follow_up_has_time: false,
        ctwa_clid: null,
        ad_attribution_synced_at: null,
        ad_attribution_attempts: 0,
        ad_attribution_last_error: null,
        meta_form_id: null,
        meta_leadgen_id: null,
        meta_form_name: null,
        form_data: null,
      })
      assert.equal(legacyLeads[1].name, 'Joao Teste')
      assert.equal(legacyLeads[1].status, 'converted')
      assert.equal(legacyLeads[1].follow_up_has_time, false)
      assert.equal(legacyLeads[1].ad_attribution_attempts, 0)
      assert.equal(legacyLeads[1].job_title, null)

      const { rows: legacySettings } = await f.pg.query<{
        company_id: number
        meta_verify_token: string | null
        home_layout: string | null
        meta_page_access_token: string | null
        meta_leadgen_verify_token: string | null
      }>(`
        SELECT company_id, meta_verify_token, home_layout,
               meta_page_access_token, meta_leadgen_verify_token
        FROM public.settings
        ORDER BY company_id
      `)
      assert.deepEqual(legacySettings, [
        {
          company_id: 1,
          meta_verify_token: 'verify-alfa-legado',
          home_layout: 'vendas',
          meta_page_access_token: null,
          meta_leadgen_verify_token: null,
        },
        {
          company_id: 2,
          meta_verify_token: 'verify-beta-legado',
          home_layout: null,
          meta_page_access_token: null,
          meta_leadgen_verify_token: null,
        },
      ])

      const { rows: sheetsCols } = await f.pg.query<{ column_name: string }>(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'sheets_integrations'
        ORDER BY ordinal_position
      `)
      assert.deepEqual(
        sheetsCols.map(c => c.column_name),
        [
          'id',
          'company_id',
          'spreadsheet_id',
          'sheet_name',
          'title',
          'is_active',
          'last_synced_at',
          'last_sync_status',
          'last_sync_count',
          'last_sync_error',
          'created_at',
          'updated_at',
        ],
      )

      const { rows: indexes } = await f.pg.query<{ indexname: string; indexdef: string }>(`
        SELECT indexname, indexdef
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'recovery_leads_pending_ad_attribution_idx',
            'recovery_leads_company_leadgen_unique',
            'sheets_integrations_company_spreadsheet_sheet_unique',
            'sheets_integrations_active_idx',
            'recovery_leads_chat_company_phone_unique'
          )
        ORDER BY indexname
      `)
      assert.deepEqual(
        indexes.map(i => i.indexname),
        [
          'recovery_leads_chat_company_phone_unique',
          'recovery_leads_company_leadgen_unique',
          'recovery_leads_pending_ad_attribution_idx',
          'sheets_integrations_active_idx',
          'sheets_integrations_company_spreadsheet_sheet_unique',
        ],
      )
      const chatIdx = indexes.find(i => i.indexname === 'recovery_leads_chat_company_phone_unique')
      assert.ok(chatIdx?.indexdef.includes('import_planilha'), 'índice legado de chat não pode ser alterado')
    } finally {
      await f.pg.close()
    }
  })

  test('2. garante unicidade de (company_id, meta_leadgen_id) na mesma empresa e permite em empresas distintas ou NULL', async () => {
    const f = await createLegacyFixture()
    try {
      await f.migrate()

      await f.pg.query(`
        INSERT INTO public.recovery_leads (company_id, platform, event_type, phone, meta_leadgen_id)
        VALUES
          (1, 'meta_leadgen', 'leadgen', '5511999990011', NULL),
          (1, 'meta_leadgen', 'leadgen', '5511999990012', NULL)
      `)

      await f.pg.query(`
        INSERT INTO public.recovery_leads (company_id, platform, event_type, phone, meta_form_id, meta_leadgen_id, meta_form_name, form_data)
        VALUES (1, 'meta_leadgen', 'leadgen', '5511999990013', 'form-001', 'leadgen-abc-123', 'Formulário Teste', '{"cargo":"Diretora","_source":"meta"}'::jsonb)
      `)

      await assert.rejects(
        () => f.pg.query(`
          INSERT INTO public.recovery_leads (company_id, platform, event_type, phone, meta_leadgen_id)
          VALUES (1, 'meta_leadgen', 'leadgen', '5511999990014', 'leadgen-abc-123')
        `),
        hasPgCode('23505'),
      )

      await f.pg.query(`
        INSERT INTO public.recovery_leads (company_id, platform, event_type, phone, meta_leadgen_id)
        VALUES (2, 'meta_leadgen', 'leadgen', '5511999990015', 'leadgen-abc-123')
      `)

      const { rows } = await f.pg.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM public.recovery_leads WHERE meta_leadgen_id = 'leadgen-abc-123'`,
      )
      assert.equal(rows[0].count, 2)
    } finally {
      await f.pg.close()
    }
  })

  test('3. garante unicidade de sheets_integrations com COALESCE(sheet_name, \'\') e CASCADE ao remover empresa', async () => {
    const f = await createLegacyFixture()
    try {
      await f.migrate()

      const inserted = await f.pg.query<{
        id: number
        is_active: boolean
        last_sync_count: number
        created_at: Date
        updated_at: Date
      }>(`
        INSERT INTO public.sheets_integrations (company_id, spreadsheet_id, sheet_name, title)
        VALUES (1, 'sheet-id-sintetico-01', NULL, 'Planilha Principal')
        RETURNING id, is_active, last_sync_count, created_at, updated_at
      `)
      assert.equal(inserted.rows[0].is_active, true)
      assert.equal(inserted.rows[0].last_sync_count, 0)
      assert.ok(inserted.rows[0].created_at instanceof Date)
      assert.ok(inserted.rows[0].updated_at instanceof Date)

      await assert.rejects(
        () => f.pg.query(`
          INSERT INTO public.sheets_integrations (company_id, spreadsheet_id, sheet_name, title)
          VALUES (1, 'sheet-id-sintetico-01', NULL, 'Duplicata NULL')
        `),
        hasPgCode('23505'),
      )

      await assert.rejects(
        () => f.pg.query(`
          INSERT INTO public.sheets_integrations (company_id, spreadsheet_id, sheet_name, title)
          VALUES (1, 'sheet-id-sintetico-01', '', 'Duplicata Vazia')
        `),
        hasPgCode('23505'),
      )

      await f.pg.query(`
        INSERT INTO public.sheets_integrations (company_id, spreadsheet_id, sheet_name, title)
        VALUES
          (1, 'sheet-id-sintetico-01', 'Aba Leads', 'Leads'),
          (1, 'sheet-id-sintetico-01', 'Aba Vendas', 'Vendas')
      `)

      await f.pg.query(`
        INSERT INTO public.sheets_integrations (company_id, spreadsheet_id, sheet_name, title)
        VALUES (2, 'sheet-id-sintetico-01', NULL, 'Planilha Empresa 2')
      `)

      await f.pg.query(`DELETE FROM public.companies WHERE id = 2`)
      const { rows: remaining } = await f.pg.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM public.sheets_integrations WHERE company_id = 2`,
      )
      assert.equal(remaining[0].count, 0)
    } finally {
      await f.pg.close()
    }
  })

  test('4. maskSettingsRow mascara metaPageAccessToken e shouldWriteSettingsField bloqueia placeholder "****"', () => {
    const row = {
      companyId: 1,
      metaPageAccessToken: 'tok-pagina-sintetico-9876',
      metaLeadgenVerifyToken: 'verify-leadgen-sintetico-1234',
      metaVerifyToken: 'verify-whatsapp-sintetico-5678',
    }
    const masked = maskSettingsRow(row)

    assert.equal(masked.metaPageAccessToken, '****9876')
    assert.equal(masked.metaLeadgenVerifyToken, 'verify-leadgen-sintetico-1234')
    assert.equal(masked.metaVerifyToken, 'verify-whatsapp-sintetico-5678')

    assert.equal(maskSettingsRow({ metaPageAccessToken: 'abcd' }).metaPageAccessToken, '****')
    assert.equal(maskSettingsRow({ metaPageAccessToken: null }).metaPageAccessToken, '')

    assert.equal(shouldWriteSettingsField('metaPageAccessToken', '****abcd'), false)
    assert.equal(shouldWriteSettingsField('metaPageAccessToken', '****'), false)
    assert.equal(shouldWriteSettingsField('metaPageAccessToken', ''), false)
    assert.equal(shouldWriteSettingsField('metaPageAccessToken', null), false)
    assert.equal(shouldWriteSettingsField('metaPageAccessToken', 'tok-novo-sintetico-4321'), true)

    assert.equal(shouldWriteSettingsField('metaLeadgenVerifyToken', 'verify-leadgen-novo'), true)
  })

  test('5. schema Drizzle expõe todas as colunas/índices novos e roda SELECT sem SQLSTATE 42703 em PGlite', async () => {
    const leadCols = getTableColumns(schema.recoveryLeads)
    for (const key of [
      'jobTitle',
      'followUpHasTime',
      'ctwaClid',
      'adAttributionSyncedAt',
      'adAttributionAttempts',
      'adAttributionLastError',
      'metaFormId',
      'metaLeadgenId',
      'metaFormName',
      'formData',
    ]) {
      assert.ok(key in leadCols, `recoveryLeads deve expor coluna ${key}`)
    }

    const settingsCols = getTableColumns(schema.settings)
    assert.ok('metaPageAccessToken' in settingsCols, 'settings deve expor metaPageAccessToken')
    assert.ok('metaLeadgenVerifyToken' in settingsCols, 'settings deve expor metaLeadgenVerifyToken')

    const sheetsCols = getTableColumns(schema.sheetsIntegrations)
    for (const key of [
      'id',
      'companyId',
      'spreadsheetId',
      'sheetName',
      'title',
      'isActive',
      'lastSyncedAt',
      'lastSyncStatus',
      'lastSyncCount',
      'lastSyncError',
      'createdAt',
      'updatedAt',
    ]) {
      assert.ok(key in sheetsCols, `sheetsIntegrations deve expor coluna ${key}`)
    }

    const leadIndexNames = getTableConfig(schema.recoveryLeads).indexes.map(i => i.config.name)
    assert.ok(leadIndexNames.includes('recovery_leads_pending_ad_attribution_idx'))
    assert.ok(leadIndexNames.includes('recovery_leads_company_leadgen_unique'))

    const sheetsIndexNames = getTableConfig(schema.sheetsIntegrations).indexes.map(i => i.config.name)
    assert.ok(sheetsIndexNames.includes('sheets_integrations_company_spreadsheet_sheet_unique'))
    assert.ok(sheetsIndexNames.includes('sheets_integrations_active_idx'))

    const harness = await createSacTestDatabase([
      schema.companies,
      schema.settings,
      schema.recoveryLeads,
      schema.sheetsIntegrations,
    ])
    try {
      const db = drizzle(harness.pg, { schema })
      await db.insert(schema.companies).values({ id: 1, name: 'Empresa Teste', slug: 'empresa-teste' })
      await db.insert(schema.settings).values({
        companyId: 1,
        metaPageAccessToken: 'tok-sintetico-1111',
        metaLeadgenVerifyToken: 'verify-sintetico-2222',
      })
      await db.insert(schema.recoveryLeads).values({
        companyId: 1,
        platform: 'meta_leadgen',
        eventType: 'leadgen',
        phone: '5511999990099',
        name: 'Carla Teste',
        jobTitle: 'Gerente',
        ctwaClid: 'clid-sintetico-001',
        metaFormId: 'form-99',
        metaLeadgenId: 'leadgen-99',
        metaFormName: 'Lead Form Teste',
        formData: { pergunta_1: 'Sim', _meta: true },
      })
      await db.insert(schema.sheetsIntegrations).values({
        companyId: 1,
        spreadsheetId: 'sheet-drizzle-01',
        sheetName: 'Leads',
        title: 'Planilha Drizzle',
      })

      const [leadRow] = await db.select().from(schema.recoveryLeads)
      assert.equal(leadRow.jobTitle, 'Gerente')
      assert.equal(leadRow.followUpHasTime, false)
      assert.equal(leadRow.adAttributionAttempts, 0)
      assert.equal(leadRow.metaLeadgenId, 'leadgen-99')
      assert.deepEqual(leadRow.formData, { pergunta_1: 'Sim', _meta: true })

      const [settingsRow] = await db.select().from(schema.settings)
      assert.equal(maskSettingsRow(settingsRow).metaPageAccessToken, '****1111')
      assert.equal(maskSettingsRow(settingsRow).metaLeadgenVerifyToken, 'verify-sintetico-2222')

      const [sheetRow] = await db.select().from(schema.sheetsIntegrations)
      assert.equal(sheetRow.spreadsheetId, 'sheet-drizzle-01')
      assert.equal(sheetRow.isActive, true)
      assert.equal(sheetRow.lastSyncCount, 0)
    } finally {
      await harness.close()
    }
  })

  test('6. 55P03 persistente no boot crítico rejeita e permite retentativa; já falha na etapa não crítica nunca bloqueia SELECT 1 e respeita cooldown de 60s', async () => {
    const f = await createLegacyFixture()
    let fakeNow = 1_700_000_000_000
    const dateNowMock = mock.method(Date, 'now', () => fakeNow)
    const consoleErrorMock = mock.method(console, 'error', () => {})

    try {
      // Fase 0: 55P03 persistente nas colunas críticas quando colunas NUNCA aparecem ->
      // ensureSchema DEVE rejeitar (sem memorizar sucesso) e limpar _migrationPromise
      // para que a chamada seguinte tente novamente.
      const fCriticalFail = await createLegacyFixture()
      try {
        let persistent55P03Attempts = 0
        const failingCriticalAdapter = createPgliteSqlAdapter(fCriticalFail.pg, {
          onlyFatia1OnPglite: true,
          faultOnSql(sqlText) {
            if (/^\s*DO\s+\$\$/i.test(sqlText) && /sac_crm_parity_columns_v1/i.test(sqlText)) {
              persistent55P03Attempts++
              return Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
            }
            return null
          },
        })
        await assert.rejects(
          () => dbIndex.ensureSchema(failingCriticalAdapter.client),
          hasPgCode('55P03'),
          '55P03 persistente com colunas ainda ausentes deve rejeitar ensureSchema sem memorizar sucesso',
        )
        assert.equal(persistent55P03Attempts, 4, 'ensureCrmParityColumns deve tentar 4 vezes antes de rejeitar')
      } finally {
        await fCriticalFail.pg.close()
      }

      // Pré-popula duas linhas com o MESMO meta_leadgen_id na empresa 1 para provocar erro real 23505 no índice único
      await f.pg.exec(`
        ALTER TABLE public.recovery_leads ADD COLUMN meta_leadgen_id text;
        INSERT INTO public.recovery_leads (id, company_id, platform, event_type, phone, meta_leadgen_id) VALUES
          (201, 1, 'meta_leadgen', 'leadgen', '5511999990201', 'dup-leadgen-01'),
          (202, 1, 'meta_leadgen', 'leadgen', '5511999990202', 'dup-leadgen-01');
      `)

      let criticalColumnsChecks = 0
      let criticalColumnsDdlRuns = 0
      let leadgenIndexAttempts = 0
      const adapter = createPgliteSqlAdapter(f.pg, {
        onlyFatia1OnPglite: true,
        onQuery(sqlText) {
          if (/^\s*SELECT\b/i.test(sqlText) && /information_schema\.columns/i.test(sqlText) && /meta_page_access_token/i.test(sqlText)) {
            criticalColumnsChecks++
          }
          if (/^\s*DO\s+\$\$/i.test(sqlText) && /sac_crm_parity_columns_v1/i.test(sqlText)) {
            criticalColumnsDdlRuns++
          }
          if (/CREATE\s+UNIQUE\s+INDEX[\s\S]*recovery_leads_company_leadgen_unique/i.test(sqlText)) {
            leadgenIndexAttempts++
          }
        },
      })

      // Simula exatamente o fluxo de produção via createNeonDbPair(rawClient, ensureSchema):
      // cada consulta passa pelo proxy (ensureSchema -> query)
      const rawClient = Object.assign(
        (strings: TemplateStringsArray, ...values: unknown[]) => adapter.client(strings, ...values),
        {
          query: async (sqlText: string, params?: unknown[]) => {
            const res = await f.pg.query(sqlText, params)
            return res.rows
          },
        },
      )
      const pair = createNeonDbPair(rawClient, dbIndex.ensureSchema)
      assert.ok(pair.wrapped, 'createNeonDbPair deve construir cliente embrulhado')

      // Requisição 1 (próxima chamada após a rejeição 55P03 acima -> prova que _migrationPromise foi limpa e tentou de novo!):
      // SELECT 1 DEVE passar mesmo com 23505 no índice único da etapa não crítica
      await dbIndex.ensureSchema(adapter.client)
      const r1 = await f.pg.query<{ ok: number }>('SELECT 1 AS ok')
      assert.equal(r1.rows[0].ok, 1)

      // Aguarda a etapa não crítica em voo assentar (falhará no índice único por causa da duplicata 23505)
      await dbIndex.triggerCrmParityNonCritical(adapter.client)
      assert.equal(criticalColumnsChecks, 1, 'checagem crítica de colunas deve rodar uma única vez no boot')
      assert.equal(criticalColumnsDdlRuns, 1, 'bloco transacional de colunas deve rodar uma única vez no boot')
      assert.equal(leadgenIndexAttempts, 1, 'índice único deve ter sido tentado 1 vez na etapa não crítica')
      assert.ok(consoleErrorMock.mock.callCount() >= 1, 'erro da etapa não crítica deve ser logado com console.error')

      // sheets_integrations e o 1º índice parcial foram criados normalmente apesar da falha no índice único
      const { rows: sheetsRows } = await f.pg.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'sheets_integrations'`,
      )
      assert.equal(sheetsRows.length, 1)

      // Requisição 2 (10s depois, DENTRO do cooldown de 60s):
      // NÃO repete migração crítica e NÃO retenta etapa não crítica; SELECT 1 continua funcionando
      fakeNow += 10_000
      await dbIndex.ensureSchema(adapter.client)
      await dbIndex.triggerCrmParityNonCritical(adapter.client)
      const r2 = await f.pg.query<{ ok: number }>('SELECT 1 AS ok')
      assert.equal(r2.rows[0].ok, 1)
      assert.equal(criticalColumnsChecks, 1, 'requisição dentro do cooldown não pode repetir migração crítica')
      assert.equal(criticalColumnsDdlRuns, 1, 'requisição dentro do cooldown não pode repetir DDL de colunas')
      assert.equal(leadgenIndexAttempts, 1, 'requisição dentro do cooldown de 60s não pode retentar índice')

      // Remove a duplicata no banco e avança o relógio 60s (cooldown expirado)
      await f.pg.query(`DELETE FROM public.recovery_leads WHERE id = 202`)
      fakeNow += 50_000

      // Requisição 3 (60s após a falha): migração crítica segue sem repetir, etapa não crítica retenta e cria o índice!
      await dbIndex.ensureSchema(adapter.client)
      await dbIndex.triggerCrmParityNonCritical(adapter.client)
      const r3 = await f.pg.query<{ ok: number }>('SELECT 1 AS ok')
      assert.equal(r3.rows[0].ok, 1)
      assert.equal(criticalColumnsChecks, 1, 'após cooldown, migração crítica ainda não pode repetir')
      assert.equal(criticalColumnsDdlRuns, 1, 'após cooldown, DDL de colunas ainda não pode repetir')
      assert.equal(leadgenIndexAttempts, 2, 'após 60s de cooldown, etapa não crítica deve tentar novamente')

      const { rows: recoveredIdx } = await f.pg.query<{ indexname: string }>(`
        SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND tablename = 'recovery_leads' AND indexname = 'recovery_leads_company_leadgen_unique'
      `)
      assert.equal(recoveredIdx.length, 1, 'índice único deve existir após recuperação no retry pós-cooldown')

      // Requisição 4 (mais 120s depois): etapa não crítica já concluída -> ZERO novas tentativas
      fakeNow += 120_000
      const commandsBeforeReq4 = adapter.executed.length
      await dbIndex.ensureSchema(adapter.client)
      await dbIndex.triggerCrmParityNonCritical(adapter.client)
      assert.equal(adapter.executed.length, commandsBeforeReq4, 'após conclusão da etapa não crítica, nenhuma query extra deve rodar')
    } finally {
      dateNowMock.mock.restore()
      consoleErrorMock.mock.restore()
      await f.pg.close()
    }
  })

  test('7. dois boots intercalados serializam com pg_advisory_xact_lock sem executar ALTER redundante no Postgres', async () => {
    const f = await createLegacyFixture()
    try {
      // Event trigger nativo do Postgres que registra CADA comando ALTER TABLE realmente executado no servidor
      await f.pg.exec(`
        CREATE TABLE public.ddl_audit (tag text NOT NULL);
        CREATE FUNCTION public.record_ddl_audit() RETURNS event_trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO public.ddl_audit (tag) VALUES (tg_tag);
        END;
        $$;
        CREATE EVENT TRIGGER trg_crm_parity_ddl_audit ON ddl_command_start
          EXECUTE FUNCTION public.record_ddl_audit();
      `)

      let releaseA!: () => void
      let markAReadCatalog!: () => void
      const aCanContinue = new Promise<void>(r => { releaseA = r })
      const aReadCatalog = new Promise<void>(r => { markAReadCatalog = r })

      const adapterB = createPgliteSqlAdapter(f.pg)
      const adapterA = createPgliteSqlAdapter(f.pg)

      // Migrador A lê o catálogo (vê 0 colunas) e pausa ANTES do bloco transacional com pg_advisory_xact_lock
      const promiseA = dbIndex.ensureCrmParityColumns(async (strings, ...values) => {
        const sqlText = strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? `$${idx + 1}` : ''), '')
        if (/^\s*SELECT\b/i.test(sqlText) && /information_schema\.columns/i.test(sqlText)) {
          const rows = await adapterA.client(strings, ...values)
          markAReadCatalog()
          await aCanContinue
          return rows
        }
        assert.match(sqlText, /pg_advisory_xact_lock/i, 'bloco de DDL de colunas deve serializar com pg_advisory_xact_lock')
        assert.match(sqlText, /SET\s+LOCAL\s+lock_timeout\s*=\s*'3s'/i, 'bloco de DDL deve usar SET LOCAL lock_timeout = \'3s\'')
        return adapterA.client(strings, ...values)
      })

      await aReadCatalog
      // Migrador B chega depois, cria todas as 12 colunas e commita
      await dbIndex.ensureCrmParityColumns(adapterB.client)
      // Migrador A retoma com snapshot antigo do SELECT inicial, entra no bloco com pg_advisory_xact_lock
      // e revalida o catálogo na MESMA transação: ZERO ALTER TABLE redundante é executado!
      releaseA()
      await promiseA

      const { rows: ddlAudit } = await f.pg.query<{ tag: string }>(
        `SELECT tag FROM public.ddl_audit WHERE tag = 'ALTER TABLE'`,
      )
      assert.equal(
        ddlAudit.length,
        12,
        `dois boots intercalados devem executar exatamente 12 ALTER TABLE no total (0 redundantes), executaram ${ddlAudit.length}`,
      )

      // Com todas as colunas já existentes, uma nova chamada emite ZERO ALTER/CREATE (somente 1 SELECT no catálogo)
      const adapterC = createPgliteSqlAdapter(f.pg)
      await dbIndex.ensureCrmParityColumns(adapterC.client)
      assert.equal(adapterC.executed.filter(s => /\b(ALTER|CREATE|DO)\b/i.test(s)).length, 0)
      assert.equal(adapterC.executed.length, 1)
    } finally {
      await f.pg.close()
    }
  })

  test('8. com outro schema antes de public no search_path, fixa public no catálogo e qualifica public. sem criar tabelas/ALTERs redundantes', async () => {
    const f = await createLegacyFixture()
    try {
      await f.pg.exec(`
        CREATE SCHEMA review_first;
        SET search_path TO review_first, public;
      `)

      // Aplica 0057 com search_path apontando para review_first primeiro
      await f.migrate()

      // Nenhuma tabela criada em review_first
      const { rows: reviewTables } = await f.pg.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'review_first'`,
      )
      assert.deepEqual(reviewTables, [], 'nenhuma tabela pode ser criada no schema review_first')

      // sheets_integrations criada em public e FK aponta para public.companies
      const { rows: publicSheets } = await f.pg.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'sheets_integrations'`,
      )
      assert.equal(publicSheets.length, 1)

      // Com public já migrado e search_path = review_first, public: ZERO ALTER/CREATE emitido!
      const adapter = createPgliteSqlAdapter(f.pg)
      await dbIndex.ensureCrmParityColumns(adapter.client)
      await dbIndex.ensureCrmParityTablesAndIndexes(adapter.client)
      assert.equal(adapter.executed.filter(s => /\b(ALTER|CREATE)\b/i.test(s)).length, 0)
    } finally {
      await f.pg.close()
    }
  })

  test('9. rejeita índice homônimo em outra tabela (companies) ou sem unicidade esperada (em 0057 e ensureCrmParityTablesAndIndexes)', async () => {
    // Caso A: índice homônimo em public.companies -> tanto 0057 quanto ensureCrmParityTablesAndIndexes DEVEM falhar
    const fA = await createLegacyFixture()
    try {
      await fA.pg.exec(`CREATE INDEX recovery_leads_company_leadgen_unique ON public.companies (id)`)

      await assert.rejects(
        () => fA.migrate(),
        /recovery_leads_company_leadgen_unique|incompatível|companies/i,
        '0057 não pode aceitar índice homônimo em public.companies',
      )

      const adapterA = createPgliteSqlAdapter(fA.pg)
      await dbIndex.ensureCrmParityColumns(adapterA.client)
      await assert.rejects(
        () => dbIndex.ensureCrmParityTablesAndIndexes(adapterA.client),
        /recovery_leads_company_leadgen_unique|incompatível|companies/i,
        'ensureCrmParityTablesAndIndexes não pode aceitar índice homônimo em public.companies',
      )
    } finally {
      await fA.pg.close()
    }

    // Caso B: índice não-único com o nome do índice único em public.recovery_leads -> DEVE falhar
    const fB = await createLegacyFixture()
    try {
      await fB.pg.exec(`
        ALTER TABLE public.recovery_leads ADD COLUMN meta_leadgen_id text;
        CREATE INDEX recovery_leads_company_leadgen_unique ON public.recovery_leads (company_id, meta_leadgen_id);
      `)

      await assert.rejects(
        () => fB.migrate(),
        /recovery_leads_company_leadgen_unique|incompatível|unique/i,
        '0057 não pode aceitar índice não-único quando se espera índice único',
      )

      const adapterB = createPgliteSqlAdapter(fB.pg)
      await dbIndex.ensureCrmParityColumns(adapterB.client)
      await assert.rejects(
        () => dbIndex.ensureCrmParityTablesAndIndexes(adapterB.client),
        /recovery_leads_company_leadgen_unique|incompatível|unique/i,
        'ensureCrmParityTablesAndIndexes não pode aceitar índice não-único quando se espera índice único',
      )
    } finally {
      await fB.pg.close()
    }
  })

  test('10. banco com meta_form_id e meta_leadgen_id já existentes executa exatamente 10 ALTER TABLE e 0 DDL na segunda passagem', async () => {
    const f = await createLegacyFixture()
    try {
      await f.pg.exec(`
        ALTER TABLE public.recovery_leads ADD COLUMN meta_form_id text;
        ALTER TABLE public.recovery_leads ADD COLUMN meta_leadgen_id text;
        CREATE TABLE public.ddl_audit (tag text NOT NULL);
        CREATE FUNCTION public.record_ddl_audit_partial() RETURNS event_trigger LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO public.ddl_audit (tag) VALUES (tg_tag);
        END;
        $$;
        CREATE EVENT TRIGGER trg_crm_parity_partial_audit ON ddl_command_start
          EXECUTE FUNCTION public.record_ddl_audit_partial();
      `)

      const adapter = createPgliteSqlAdapter(f.pg)
      await dbIndex.ensureCrmParityColumns(adapter.client)
      await dbIndex.ensureCrmParityTablesAndIndexes(adapter.client)

      const { rows: alters } = await f.pg.query<{ tag: string }>(
        `SELECT tag FROM public.ddl_audit WHERE tag = 'ALTER TABLE'`,
      )
      assert.equal(alters.length, 10, 'deve executar exatamente 10 ALTER TABLE (pulando meta_form_id e meta_leadgen_id)')

      for (const ddl of adapter.executed.filter(s => /\b(ALTER|CREATE)\b/i.test(s))) {
        assert.match(ddl, /SET\s+LOCAL\s+lock_timeout\s*=\s*'3s'/i)
        assert.doesNotMatch(ddl, /\bCONCURRENTLY\b/i)
      }

      // Segunda passagem: ZERO ALTER/CREATE emitido
      const beforeSecond = adapter.executed.length
      await dbIndex.ensureCrmParityColumns(adapter.client)
      await dbIndex.ensureCrmParityTablesAndIndexes(adapter.client)
      const secondRun = adapter.executed.slice(beforeSecond)
      assert.equal(secondRun.filter(s => /\b(ALTER|CREATE)\b/i.test(s)).length, 0)
    } finally {
      await f.pg.close()
    }
  })

  test('11. SET LOCAL lock_timeout antecede pg_advisory_xact_lock em todos os blocos e 55P03 no boot crítico reconsulta catálogo sem falhar', async () => {
    // Parte A: verifica ordem SET LOCAL lock_timeout ANTES de pg_advisory_xact_lock no corpo DO $$ de 0057 e em todos os blocos DO $$ emitidos
    const migrationSql = await readFile(MIGRATION_PATH, 'utf8')
    const doStart0057 = migrationSql.indexOf('DO $$')
    assert.ok(doStart0057 >= 0, '0057 deve conter bloco DO $$')
    const doBody0057 = migrationSql.slice(doStart0057)
    const lockTimeoutPos0057 = doBody0057.indexOf("SET LOCAL lock_timeout = '3s'")
    const advisoryLockPos0057 = doBody0057.indexOf('pg_advisory_xact_lock')
    assert.ok(lockTimeoutPos0057 > 0 && advisoryLockPos0057 > 0, '0057 deve conter lock_timeout e pg_advisory_xact_lock')
    assert.ok(
      lockTimeoutPos0057 < advisoryLockPos0057,
      '0057 deve executar SET LOCAL lock_timeout ANTES do primeiro pg_advisory_xact_lock',
    )

    const fOrder = await createLegacyFixture()
    try {
      const adapterOrder = createPgliteSqlAdapter(fOrder.pg)
      await dbIndex.ensureCrmParityColumns(adapterOrder.client)
      await dbIndex.ensureCrmParityTablesAndIndexes(adapterOrder.client)
      const doBlocks = adapterOrder.executed.filter(s => /\bDO\s+\$\$/i.test(s))
      assert.equal(doBlocks.length, 4, 'devem ser emitidos 4 blocos DO $$ (colunas, sheets, índice atribuição, índice leadgen)')
      for (const block of doBlocks) {
        const ltPos = block.indexOf("SET LOCAL lock_timeout = '3s'")
        const advPos = block.indexOf('pg_advisory_xact_lock')
        assert.ok(ltPos > 0 && advPos > 0, `bloco DO $$ deve conter lock_timeout e advisory lock: ${block.slice(0, 120)}`)
        assert.ok(ltPos < advPos, `SET LOCAL lock_timeout deve anteceder pg_advisory_xact_lock no bloco: ${block.slice(0, 120)}`)
      }
    } finally {
      await fOrder.pg.close()
    }

    // Parte B: 55P03 (lock timeout) no boot crítico quando outra instância concluiu a migração ->
    // reconsulta o catálogo e segue sem DDL e sem falhar o boot
    const fTimeoutDone = await createLegacyFixture()
    const warnMock = mock.method(console, 'warn', () => {})
    try {
      let catalogReads = 0
      let doAttempts = 0
      const otherInstance = createPgliteSqlAdapter(fTimeoutDone.pg)
      const adapter = createPgliteSqlAdapter(fTimeoutDone.pg, {
        async onQuery(sqlText) {
          if (/^\s*SELECT\b/i.test(sqlText) && /information_schema\.columns/i.test(sqlText)) {
            catalogReads++
          }
          if (/^\s*DO\s+\$\$/i.test(sqlText) && /sac_crm_parity_columns_v1/i.test(sqlText)) {
            doAttempts++
            // Simula outra instância concluindo o DDL enquanto esta estourou lock_timeout no advisory lock
            await dbIndex.ensureCrmParityColumns(otherInstance.client)
          }
        },
        faultOnSql(sqlText) {
          if (/^\s*DO\s+\$\$/i.test(sqlText) && /sac_crm_parity_columns_v1/i.test(sqlText)) {
            return Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
          }
          return null
        },
      })

      await dbIndex.ensureCrmParityColumns(adapter.client)
      assert.equal(doAttempts, 1, 'não deve emitir DDL repetido após 55P03')
      assert.equal(catalogReads, 2, 'deve reconsultar information_schema.columns após 55P03')
    } finally {
      warnMock.mock.restore()
      await fTimeoutDone.pg.close()
    }

    // Parte C: outra instância segura o lock durante as tentativas 1 e 2 (55P03 com colunas ainda faltando)
    // e conclui a criação antes da tentativa 3 -> aplica backoff, reconsulta e resolve sem DDL extra!
    const fTimeoutRetryOk = await createLegacyFixture()
    try {
      let doAttempts = 0
      const sleeps: number[] = []
      const otherInstance = createPgliteSqlAdapter(fTimeoutRetryOk.pg)
      const adapter = createPgliteSqlAdapter(fTimeoutRetryOk.pg, {
        faultOnSql(sqlText) {
          if (/^\s*DO\s+\$\$/i.test(sqlText) && /sac_crm_parity_columns_v1/i.test(sqlText)) {
            doAttempts++
            if (doAttempts <= 2) {
              return Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
            }
          }
          return null
        },
      })

      await dbIndex.ensureCrmParityColumns(adapter.client, {
        async sleep(ms) {
          sleeps.push(ms)
          // Durante o 2º backoff a outra instância conclui a criação das 12 colunas
          if (sleeps.length === 2) {
            await dbIndex.ensureCrmParityColumns(otherInstance.client)
          }
        },
      })

      assert.equal(doAttempts, 2, 'deve tentar 2 vezes com 55P03 e na 3ª ver todas as colunas no catálogo sem novo DO $$')
      assert.deepEqual(sleeps, [500, 1000], 'deve aguardar backoff curto crescente entre tentativas de 55P03')
    } finally {
      await fTimeoutRetryOk.pg.close()
    }

    // Parte D: 55P03 persistente onde colunas NUNCA aparecem -> tenta 4 vezes com backoff [500, 1000, 2000] e REJEITA
    const fTimeoutNever = await createLegacyFixture()
    try {
      let doAttempts = 0
      const sleeps: number[] = []
      const adapter = createPgliteSqlAdapter(fTimeoutNever.pg, {
        faultOnSql(sqlText) {
          if (/^\s*DO\s+\$\$/i.test(sqlText) && /sac_crm_parity_columns_v1/i.test(sqlText)) {
            doAttempts++
            return Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
          }
          return null
        },
      })

      await assert.rejects(
        () => dbIndex.ensureCrmParityColumns(adapter.client, {
          async sleep(ms) {
            sleeps.push(ms)
          },
        }),
        hasPgCode('55P03'),
        'se colunas continuam ausentes após todas as tentativas com 55P03, deve rejeitar',
      )
      assert.equal(doAttempts, 4, 'deve esgotar 4 tentativas antes de rejeitar')
      assert.deepEqual(sleeps, [500, 1000, 2000], 'deve aplicar backoff entre as 4 tentativas')
    } finally {
      await fTimeoutNever.pg.close()
    }

    // Parte E: erro diferente de lock_timeout (ex.: 42501) continua sendo propagado na 1ª tentativa sem espera
    const fOtherErr = await createLegacyFixture()
    try {
      let doAttempts = 0
      const sleeps: number[] = []
      const adapter = createPgliteSqlAdapter(fOtherErr.pg, {
        faultOnSql(sqlText) {
          if (/^\s*DO\s+\$\$/i.test(sqlText) && /sac_crm_parity_columns_v1/i.test(sqlText)) {
            doAttempts++
            return Object.assign(new Error('permission denied for table recovery_leads'), { code: '42501' })
          }
          return null
        },
      })
      await assert.rejects(
        () => dbIndex.ensureCrmParityColumns(adapter.client, {
          async sleep(ms) {
            sleeps.push(ms)
          },
        }),
        hasPgCode('42501'),
      )
      assert.equal(doAttempts, 1)
      assert.deepEqual(sleeps, [])
    } finally {
      await fOtherErr.pg.close()
    }
  })
})
