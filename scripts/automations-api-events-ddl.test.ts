// Testes de DDL da migração 0053_automation_event_tokens.sql (API-D1 a API-D6).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, describe, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { getTableColumns } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import { readMigrationSql, type TypedPg } from './automations-engine-harness'
import { createSacTestDatabase } from './sac-test-pglite'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SQL_0053 = readMigrationSql('0053_automation_event_tokens.sql')

function getPgErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const direct = (error as { code?: unknown }).code
  if (typeof direct === 'string') return direct
  const cause = (error as { cause?: { code?: unknown } }).cause
  return typeof cause?.code === 'string' ? cause.code : undefined
}

async function createBaseDb() {
  const fixture = await createSacTestDatabase([schema.companies])
  const pg = fixture.pg as unknown as TypedPg
  await pg.exec(SQL_0053)
  return { fixture, pg }
}

describe('DDL 0053 - automation_event_tokens (API-D1 a API-D6)', () => {
  let fetchMock: ReturnType<typeof mock.method>

  before(() => {
    fetchMock = mock.method(globalThis, 'fetch', async () => {
      throw new Error('Rede proibida no teste')
    })
  })

  after(() => {
    assert.equal(fetchMock.mock.callCount(), 0, 'nenhuma chamada externa de rede é permitida')
    fetchMock.mock.restore()
  })

  test('API-D1: aplica 0053 duas vezes sem erro, cria 12 colunas, defaults e 2 índices', async () => {
    const { fixture, pg } = await createBaseDb()
    try {
      await pg.exec(SQL_0053)

      const cols = await pg.query<{
        column_name: string
        data_type: string
        column_default: string | null
      }>(
        `
          SELECT column_name, data_type, column_default
          FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1::text
          ORDER BY ordinal_position
        `,
        ['automation_event_tokens'],
      )

      assert.equal(cols.rows.length, 12)
      assert.deepEqual(
        cols.rows.map(row => row.column_name),
        [
          'id',
          'company_id',
          'token_hash',
          'token_prefix',
          'status',
          'exige_consentimento',
          'rate_window_start',
          'rate_count',
          'last_used_at',
          'created_by',
          'created_at',
          'revoked_at',
        ],
      )

      const byName = new Map(cols.rows.map(row => [row.column_name, row]))
      assert.equal(byName.get('status')?.column_default?.includes('ativo'), true)
      assert.equal(byName.get('exige_consentimento')?.column_default, 'true')
      assert.equal(byName.get('rate_count')?.column_default, '0')
      assert.equal(byName.get('rate_window_start')?.data_type, 'timestamp with time zone')
      assert.equal(byName.get('last_used_at')?.data_type, 'timestamp with time zone')
      assert.equal(byName.get('created_at')?.data_type, 'timestamp with time zone')
      assert.equal(byName.get('revoked_at')?.data_type, 'timestamp with time zone')

      const indexes = await pg.query<{ indexname: string }>(
        `
          SELECT indexname
          FROM pg_indexes
          WHERE schemaname = 'public' AND tablename = $1::text
        `,
        ['automation_event_tokens'],
      )
      const indexNames = new Set(indexes.rows.map(row => row.indexname))
      assert.ok(indexNames.has('automation_event_tokens_hash_unique'))
      assert.ok(indexNames.has('automation_event_tokens_company_active_unique'))
    } finally {
      await fixture.close()
    }
  })

  test('API-D2: token_hash único falha com código 23505', async () => {
    const { fixture, pg } = await createBaseDb()
    try {
      await pg.query(`INSERT INTO companies (id, name, slug) VALUES ($1::int, $2::text, $3::text)`, [
        5329,
        'Demo SAC',
        'demo-sac',
      ])
      await pg.query(`INSERT INTO companies (id, name, slug) VALUES ($1::int, $2::text, $3::text)`, [
        5330,
        'Empresa B',
        'empresa-b',
      ])

      const sharedHash = 'a'.repeat(64)
      await pg.query(
        `INSERT INTO automation_event_tokens (company_id, token_hash, token_prefix) VALUES ($1::int, $2::text, $3::text)`,
        [5329, sharedHash, 'sacev_111111'],
      )

      await assert.rejects(
        () =>
          pg.query(
            `INSERT INTO automation_event_tokens (company_id, token_hash, token_prefix) VALUES ($1::int, $2::text, $3::text)`,
            [5330, sharedHash, 'sacev_111111'],
          ),
        (err: unknown) => getPgErrorCode(err) === '23505',
      )
    } finally {
      await fixture.close()
    }
  })

  test('API-D3: no máximo uma chave ativa por empresa, várias revogadas passam e empresas distintas convivem', async () => {
    const { fixture, pg } = await createBaseDb()
    try {
      await pg.query(`INSERT INTO companies (id, name, slug) VALUES ($1::int, $2::text, $3::text)`, [
        5329,
        'Demo SAC',
        'demo-sac',
      ])
      await pg.query(`INSERT INTO companies (id, name, slug) VALUES ($1::int, $2::text, $3::text)`, [
        5330,
        'Empresa B',
        'empresa-b',
      ])

      await pg.query(
        `INSERT INTO automation_event_tokens (company_id, token_hash, token_prefix, status) VALUES ($1::int, $2::text, $3::text, $4::text)`,
        [5329, '1'.repeat(64), 'sacev_aaaaaa', 'ativo'],
      )

      await assert.rejects(
        () =>
          pg.query(
            `INSERT INTO automation_event_tokens (company_id, token_hash, token_prefix, status) VALUES ($1::int, $2::text, $3::text, $4::text)`,
            [5329, '2'.repeat(64), 'sacev_bbbbbb', 'ativo'],
          ),
        (err: unknown) => getPgErrorCode(err) === '23505',
      )

      await pg.query(
        `INSERT INTO automation_event_tokens (company_id, token_hash, token_prefix, status) VALUES ($1::int, $2::text, $3::text, $4::text)`,
        [5329, '3'.repeat(64), 'sacev_cccccc', 'revogado'],
      )
      await pg.query(
        `INSERT INTO automation_event_tokens (company_id, token_hash, token_prefix, status) VALUES ($1::int, $2::text, $3::text, $4::text)`,
        [5329, '4'.repeat(64), 'sacev_dddddd', 'revogado'],
      )
      await pg.query(
        `INSERT INTO automation_event_tokens (company_id, token_hash, token_prefix, status) VALUES ($1::int, $2::text, $3::text, $4::text)`,
        [5330, '5'.repeat(64), 'sacev_eeeeee', 'ativo'],
      )

      const count = await pg.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM automation_event_tokens`,
      )
      assert.equal(count.rows[0].total, 4)
    } finally {
      await fixture.close()
    }
  })

  test('API-D4: CHECK de status rejeita valor inválido com código 23514', async () => {
    const { fixture, pg } = await createBaseDb()
    try {
      await pg.query(`INSERT INTO companies (id, name, slug) VALUES ($1::int, $2::text, $3::text)`, [
        5329,
        'Demo SAC',
        'demo-sac',
      ])

      await assert.rejects(
        () =>
          pg.query(
            `INSERT INTO automation_event_tokens (company_id, token_hash, token_prefix, status) VALUES ($1::int, $2::text, $3::text, $4::text)`,
            [5329, '6'.repeat(64), 'sacev_ffffff', 'xyz'],
          ),
        (err: unknown) => getPgErrorCode(err) === '23514',
      )
    } finally {
      await fixture.close()
    }
  })

  test('API-D5: ON DELETE CASCADE apaga as chaves ao remover a empresa', async () => {
    const { fixture, pg } = await createBaseDb()
    try {
      await pg.query(`INSERT INTO companies (id, name, slug) VALUES ($1::int, $2::text, $3::text)`, [
        5329,
        'Demo SAC',
        'demo-sac',
      ])
      await pg.query(
        `INSERT INTO automation_event_tokens (company_id, token_hash, token_prefix) VALUES ($1::int, $2::text, $3::text)`,
        [5329, '7'.repeat(64), 'sacev_gggggg'],
      )

      await pg.query(`DELETE FROM companies WHERE id = $1::int`, [5329])

      const remaining = await pg.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM automation_event_tokens WHERE company_id = $1::int`,
        [5329],
      )
      assert.equal(remaining.rows[0].total, 0)
    } finally {
      await fixture.close()
    }
  })

  test('API-D6: paridade entre schema.ts, SQL real da 0053 e ensureSchema em db/index.ts', async () => {
    const { fixture, pg } = await createBaseDb()
    try {
      const sqlCols = (
        await pg.query<{ column_name: string }>(
          `
            SELECT column_name
            FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1::text
          `,
          ['automation_event_tokens'],
        )
      ).rows
        .map(row => row.column_name)
        .sort()

      const schemaCols = Object.values(getTableColumns(schema.automationEventTokens))
        .map(col => col.name)
        .sort()

      assert.deepEqual(schemaCols, sqlCols)

      const schemaSource = fs.readFileSync(path.join(REPO_ROOT, 'src/lib/db/schema.ts'), 'utf8')
      const dbIndexSource = fs.readFileSync(path.join(REPO_ROOT, 'src/lib/db/index.ts'), 'utf8')

      assert.ok(schemaSource.includes("uniqueIndex('automation_event_tokens_company_active_unique')"))
      assert.ok(schemaSource.includes("uniqueIndex('automation_event_tokens_hash_unique')"))
      assert.ok(dbIndexSource.includes('CREATE TABLE IF NOT EXISTS automation_event_tokens'))
      assert.ok(
        dbIndexSource.includes(
          'CREATE UNIQUE INDEX IF NOT EXISTS automation_event_tokens_hash_unique',
        ),
      )
      assert.ok(
        dbIndexSource.includes(
          'CREATE UNIQUE INDEX IF NOT EXISTS automation_event_tokens_company_active_unique',
        ),
      )
    } finally {
      await fixture.close()
    }
  })
})
