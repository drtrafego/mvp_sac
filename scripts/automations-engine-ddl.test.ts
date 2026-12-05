import assert from 'node:assert/strict'
import { after, before, describe, mock, test } from 'node:test'
import { getTableColumns } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import {
  TEST_ACTIVATED_AT,
  TEST_LEAD_NAME,
  TEST_PHONE,
  TEST_PHONE_ALT,
  TEST_T0,
  readMigrationSql,
} from './automations-engine-harness'
import { createSacTestDatabase } from './sac-test-pglite'
import type { TypedPg } from './automations-engine-harness'

const SQL_0051 = readMigrationSql('0051_automation_rules.sql')
const SQL_0052 = readMigrationSql('0052_automation_enrollments.sql')

// Recria message_jobs exatamente no estado pré-0052 de produção (com FK de lead e
// índice único de idempotency_key, sem as 3 colunas novas) para validar ALTER TABLE real.
const PRE_0052_MESSAGE_JOBS_SQL = `
  CREATE TABLE message_jobs (
    id SERIAL PRIMARY KEY,
    lead_id INTEGER REFERENCES recovery_leads(id) ON DELETE CASCADE,
    message_id INTEGER,
    upsell_content TEXT,
    scheduled_for TIMESTAMP NOT NULL,
    sent_at TIMESTAMP,
    status TEXT DEFAULT 'pending',
    error TEXT,
    check_before_send BOOLEAN DEFAULT false,
    external_wamid TEXT,
    delivery_status TEXT,
    message_order INTEGER,
    job_type TEXT,
    idempotency_key TEXT,
    mass_dispatch_batch_id INTEGER,
    message_snapshot JSONB,
    retry_count INTEGER NOT NULL DEFAULT 0,
    processing_started_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT NOW()
  );
  CREATE UNIQUE INDEX message_jobs_idempotency_key_unique ON message_jobs (idempotency_key);
`

async function createPre0052Database() {
  const fixture = await createSacTestDatabase([schema.companies, schema.recoveryLeads])
  await (fixture.pg as TypedPg).exec(PRE_0052_MESSAGE_JOBS_SQL)
  return fixture
}

function getPgErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const direct = (error as { code?: unknown }).code
  if (typeof direct === 'string') return direct
  const cause = (error as { cause?: { code?: unknown } }).cause
  return typeof cause?.code === 'string' ? cause.code : undefined
}

describe('DDL 0052 — automation_enrollments e colunas do motor em message_jobs', () => {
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

  test('DDL-1: aplica 0051 e 0052 duas vezes sem erro e cria 16 colunas, 3 colunas em message_jobs e 7 índices', async () => {
    const fixture = await createPre0052Database()
    try {
      await (fixture.pg as TypedPg).exec(SQL_0051)
      await (fixture.pg as TypedPg).exec(SQL_0052)
      // Segunda aplicação prova idempotência completa.
      await (fixture.pg as TypedPg).exec(SQL_0051)
      await (fixture.pg as TypedPg).exec(SQL_0052)

      const enrollmentCols = await (fixture.pg as TypedPg).query<{ column_name: string }>(
        `
          SELECT column_name
          FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1
          ORDER BY ordinal_position
        `,
        ['automation_enrollments'],
      )
      assert.equal(enrollmentCols.rows.length, 16)
      assert.deepEqual(
        enrollmentCols.rows.map(row => row.column_name),
        [
          'id',
          'company_id',
          'rule_id',
          'rule_version',
          'lead_id',
          'platform',
          'trigger_event',
          'phone',
          'transaction_id',
          'product_external_id',
          'event_key',
          'event_occurred_at',
          'status',
          'stop_reason',
          'stopped_at',
          'created_at',
        ],
      )

      const jobCols = await (fixture.pg as TypedPg).query<{ column_name: string }>(
        `
          SELECT column_name
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = $1
            AND column_name = ANY($2::text[])
          ORDER BY column_name
        `,
        ['message_jobs', ['automation_rule_id', 'automation_step_id', 'automation_enrollment_id']],
      )
      assert.deepEqual(
        jobCols.rows.map(row => row.column_name),
        ['automation_enrollment_id', 'automation_rule_id', 'automation_step_id'],
      )

      const indexes = await (fixture.pg as TypedPg).query<{ indexname: string }>(
        `
          SELECT indexname
          FROM pg_indexes
          WHERE schemaname = 'public'
            AND tablename = ANY($1::text[])
        `,
        [['automation_enrollments', 'message_jobs']],
      )
      const indexNames = new Set(indexes.rows.map(row => row.indexname))
      const expected0052Indexes = [
        'automation_enrollments_pkey',
        'automation_enrollments_rule_phone_event_unique',
        'automation_enrollments_company_phone_status_idx',
        'automation_enrollments_company_tx_idx',
        'automation_enrollments_rule_created_idx',
        'message_jobs_automation_enrollment_idx',
        'message_jobs_automation_rule_created_idx',
      ]
      assert.equal(expected0052Indexes.length, 7)
      for (const indexName of expected0052Indexes) {
        assert.ok(indexNames.has(indexName), `índice esperado ausente: ${indexName}`)
      }
    } finally {
      await fixture.close()
    }
  })

  test('DDL-2: message_jobs pré-0052 preserva 3 linhas legadas intactas e aceita INSERT legado', async () => {
    const fixture = await createPre0052Database()
    try {
      await (fixture.pg as TypedPg).query(
        `INSERT INTO companies (id, name, slug) VALUES ($1, $2, $3)`,
        [1, 'Empresa Demo', 'empresa-demo'],
      )
      const leadRes = await (fixture.pg as TypedPg).query<{ id: number }>(
        `INSERT INTO recovery_leads (company_id, name, phone, platform, event_type, status)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [1, TEST_LEAD_NAME, TEST_PHONE, 'hotmart', 'boleto', 'pending'],
      )
      const leadId = leadRes.rows[0].id

      const t1 = '2026-12-07 13:30:00'
      const t2 = '2026-12-08 13:00:00'
      const t3 = '2026-12-09 13:00:00'

      await (fixture.pg as TypedPg).query(
        `INSERT INTO message_jobs (lead_id, scheduled_for, status, idempotency_key, message_order)
         VALUES ($1, $2::timestamp, 'pending', 'isabela:101', 1),
                ($1, $3::timestamp, 'sent', 'pix_followup_60m:202', 2),
                ($1, $4::timestamp, 'cancelled', NULL, 3)`,
        [leadId, t1, t2, t3],
      )

      await (fixture.pg as TypedPg).exec(SQL_0051)
      await (fixture.pg as TypedPg).exec(SQL_0052)

      const existing = await (fixture.pg as TypedPg).query<{
        status: string
        scheduled_for: Date
        idempotency_key: string | null
        automation_rule_id: number | null
        automation_step_id: number | null
        automation_enrollment_id: number | null
      }>(
        `
          SELECT j.status, j.scheduled_for, j.idempotency_key,
                 j.automation_rule_id, j.automation_step_id, j.automation_enrollment_id
          FROM message_jobs j
          JOIN recovery_leads rl ON rl.id = j.lead_id
          WHERE rl.company_id = $1
          ORDER BY j.id
        `,
        [1],
      )

      assert.equal(existing.rows.length, 3)
      assert.deepEqual(
        existing.rows.map(row => row.status),
        ['pending', 'sent', 'cancelled'],
      )
      assert.deepEqual(
        existing.rows.map(row => row.idempotency_key),
        ['isabela:101', 'pix_followup_60m:202', null],
      )
      for (const row of existing.rows) {
        assert.ok(row.scheduled_for instanceof Date)
        assert.equal(row.automation_rule_id, null)
        assert.equal(row.automation_step_id, null)
        assert.equal(row.automation_enrollment_id, null)
      }

      // INSERT legado (sem citar as 3 colunas novas) continua funcionando normalmente.
      await (fixture.pg as TypedPg).query(
        `INSERT INTO message_jobs (lead_id, scheduled_for, status, message_order)
         VALUES ($1, $2::timestamp, 'pending', 4)`,
        [leadId, '2026-12-10 13:00:00'],
      )
      const allAfterInsert = await (fixture.pg as TypedPg).query<{
        automation_rule_id: number | null
        automation_step_id: number | null
        automation_enrollment_id: number | null
      }>(
        `
          SELECT j.*
          FROM message_jobs j
          JOIN recovery_leads rl ON rl.id = j.lead_id
          WHERE rl.company_id = $1
          ORDER BY j.id DESC
          LIMIT 1
        `,
        [1],
      )
      assert.equal(allAfterInsert.rows[0].automation_rule_id, null)
      assert.equal(allAfterInsert.rows[0].automation_step_id, null)
      assert.equal(allAfterInsert.rows[0].automation_enrollment_id, null)
    } finally {
      await fixture.close()
    }
  })

  test('DDL-3: índice único (rule_id, phone, event_key) bloqueia duplicata e permite outro telefone ou outra regra', async () => {
    const fixture = await createPre0052Database()
    try {
      await (fixture.pg as TypedPg).exec(SQL_0051)
      await (fixture.pg as TypedPg).exec(SQL_0052)

      await (fixture.pg as TypedPg).query(`INSERT INTO companies (id, name, slug) VALUES ($1, $2, $3)`, [
        1,
        'Empresa A',
        'empresa-a',
      ])
      const lead1 = (
        await (fixture.pg as TypedPg).query<{ id: number }>(
          `INSERT INTO recovery_leads (company_id, name, phone, platform, event_type, status)
           VALUES ($1, $2, $3, 'hotmart', 'boleto', 'pending') RETURNING id`,
          [1, TEST_LEAD_NAME, TEST_PHONE],
        )
      ).rows[0].id
      const lead2 = (
        await (fixture.pg as TypedPg).query<{ id: number }>(
          `INSERT INTO recovery_leads (company_id, name, phone, platform, event_type, status)
           VALUES ($1, $2, $3, 'hotmart', 'boleto', 'pending') RETURNING id`,
          [1, TEST_LEAD_NAME, TEST_PHONE_ALT],
        )
      ).rows[0].id

      const rule1 = (
        await (fixture.pg as TypedPg).query<{ id: number }>(
          `INSERT INTO automation_rules (company_id, name, platform, trigger_event, status, activated_at)
           VALUES ($1, 'Regra 1', 'hotmart', 'boleto_gerado', 'ativa', $2) RETURNING id`,
          [1, TEST_ACTIVATED_AT.toISOString()],
        )
      ).rows[0].id
      const rule2 = (
        await (fixture.pg as TypedPg).query<{ id: number }>(
          `INSERT INTO automation_rules (company_id, name, platform, trigger_event, status, activated_at)
           VALUES ($1, 'Regra 2', 'hotmart', 'boleto_gerado', 'ativa', $2) RETURNING id`,
          [1, TEST_ACTIVATED_AT.toISOString()],
        )
      ).rows[0].id

      const insertEnrollment = (ruleId: number, leadId: number, phone: string, eventKey: string) =>
        (fixture.pg as TypedPg).query(
          `INSERT INTO automation_enrollments (
             company_id, rule_id, rule_version, lead_id, platform, trigger_event,
             phone, transaction_id, event_key, event_occurred_at, status
           ) VALUES ($1, $2, 1, $3, 'hotmart', 'boleto_gerado', $4, 'HP001', $5, $6, 'ativa')`,
          [1, ruleId, leadId, phone, eventKey, TEST_T0.toISOString()],
        )

      await insertEnrollment(rule1, lead1, TEST_PHONE, 'tx:HP001')

      // Mesma tripla (rule_id, phone, event_key) deve violar 23505.
      await assert.rejects(
        () => insertEnrollment(rule1, lead1, TEST_PHONE, 'tx:HP001'),
        error => getPgErrorCode(error) === '23505',
      )

      // Mesma regra e mesmo evento com outro telefone passa.
      await insertEnrollment(rule1, lead2, TEST_PHONE_ALT, 'tx:HP001')

      // Outra regra com a mesma tripla de telefone e evento passa.
      await insertEnrollment(rule2, lead1, TEST_PHONE, 'tx:HP001')
    } finally {
      await fixture.close()
    }
  })

  test('DDL-4: CHECKs, FK composta multi-empresa e CASCADE ao apagar o lead', async () => {
    const fixture = await createPre0052Database()
    try {
      await (fixture.pg as TypedPg).exec(SQL_0051)
      await (fixture.pg as TypedPg).exec(SQL_0052)

      await (fixture.pg as TypedPg).query(
        `INSERT INTO companies (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)`,
        [1, 'Empresa A', 'empresa-a', 2, 'Empresa B', 'empresa-b'],
      )
      const leadA = (
        await (fixture.pg as TypedPg).query<{ id: number }>(
          `INSERT INTO recovery_leads (company_id, name, phone, platform, event_type, status)
           VALUES ($1, $2, $3, 'hotmart', 'boleto', 'pending') RETURNING id`,
          [1, TEST_LEAD_NAME, TEST_PHONE],
        )
      ).rows[0].id
      const leadB = (
        await (fixture.pg as TypedPg).query<{ id: number }>(
          `INSERT INTO recovery_leads (company_id, name, phone, platform, event_type, status)
           VALUES ($1, $2, $3, 'hotmart', 'boleto', 'pending') RETURNING id`,
          [2, TEST_LEAD_NAME, TEST_PHONE],
        )
      ).rows[0].id
      const ruleA = (
        await (fixture.pg as TypedPg).query<{ id: number }>(
          `INSERT INTO automation_rules (company_id, name, platform, trigger_event, status, activated_at)
           VALUES ($1, 'Regra A', 'hotmart', 'boleto_gerado', 'ativa', $2) RETURNING id`,
          [1, TEST_ACTIVATED_AT.toISOString()],
        )
      ).rows[0].id

      // CHECK: status inválido 'x' é recusado.
      await assert.rejects(
        () =>
          (fixture.pg as TypedPg).query(
            `INSERT INTO automation_enrollments (
               company_id, rule_id, rule_version, lead_id, platform, trigger_event,
               phone, event_key, event_occurred_at, status
             ) VALUES ($1, $2, 1, $3, 'hotmart', 'boleto_gerado', $4, 'tx:CHK1', $5, 'x')`,
            [1, ruleA, leadA, TEST_PHONE, TEST_T0.toISOString()],
          ),
        error => getPgErrorCode(error) === '23514',
      )

      // CHECK: status 'interrompida' sem stop_reason é recusado.
      await assert.rejects(
        () =>
          (fixture.pg as TypedPg).query(
            `INSERT INTO automation_enrollments (
               company_id, rule_id, rule_version, lead_id, platform, trigger_event,
               phone, event_key, event_occurred_at, status, stop_reason
             ) VALUES ($1, $2, 1, $3, 'hotmart', 'boleto_gerado', $4, 'tx:CHK2', $5, 'interrompida', NULL)`,
            [1, ruleA, leadA, TEST_PHONE, TEST_T0.toISOString()],
          ),
        error => getPgErrorCode(error) === '23514',
      )

      // FK composta: empresa B não pode referenciar regra pertencente à empresa A.
      await assert.rejects(
        () =>
          (fixture.pg as TypedPg).query(
            `INSERT INTO automation_enrollments (
               company_id, rule_id, rule_version, lead_id, platform, trigger_event,
               phone, event_key, event_occurred_at, status
             ) VALUES ($1, $2, 1, $3, 'hotmart', 'boleto_gerado', $4, 'tx:FK1', $5, 'ativa')`,
            [2, ruleA, leadB, TEST_PHONE, TEST_T0.toISOString()],
          ),
        error => getPgErrorCode(error) === '23503',
      )

      // CASCADE: apagar o lead apaga a inscrição e o job vinculado a ele.
      const enrId = (
        await (fixture.pg as TypedPg).query<{ id: number }>(
          `INSERT INTO automation_enrollments (
             company_id, rule_id, rule_version, lead_id, platform, trigger_event,
             phone, event_key, event_occurred_at, status
           ) VALUES ($1, $2, 1, $3, 'hotmart', 'boleto_gerado', $4, 'tx:CAS1', $5, 'ativa')
           RETURNING id`,
          [1, ruleA, leadA, TEST_PHONE, TEST_T0.toISOString()],
        )
      ).rows[0].id

      await (fixture.pg as TypedPg).query(
        `INSERT INTO message_jobs (
           lead_id, scheduled_for, status, job_type, idempotency_key,
           automation_rule_id, automation_enrollment_id
         ) VALUES ($1, $2::timestamp, 'pending', 'automation_step', 'auto:1:1:cas1', $3, $4)`,
        [leadA, '2026-12-07 13:30:00', ruleA, enrId],
      )

      await (fixture.pg as TypedPg).query(`DELETE FROM recovery_leads WHERE id = $1 AND company_id = $2`, [
        leadA,
        1,
      ])

      const remainingEnrollments = await (fixture.pg as TypedPg).query<{ count: string }>(
        `SELECT count(*)::text AS count FROM automation_enrollments WHERE company_id = $1`,
        [1],
      )
      const remainingJobs = await (fixture.pg as TypedPg).query<{ count: string }>(
        `SELECT count(*)::text AS count FROM message_jobs WHERE lead_id = $1`,
        [leadA],
      )
      assert.equal(Number(remainingEnrollments.rows[0].count), 0)
      assert.equal(Number(remainingJobs.rows[0].count), 0)
    } finally {
      await fixture.close()
    }
  })

  test('DDL-5: idempotency_key único bloqueia chave repetida do motor e permite múltiplos NULL legados', async () => {
    const fixture = await createPre0052Database()
    try {
      await (fixture.pg as TypedPg).exec(SQL_0051)
      await (fixture.pg as TypedPg).exec(SQL_0052)

      await (fixture.pg as TypedPg).query(`INSERT INTO companies (id, name, slug) VALUES ($1, $2, $3)`, [
        1,
        'Empresa A',
        'empresa-a',
      ])
      const leadId = (
        await (fixture.pg as TypedPg).query<{ id: number }>(
          `INSERT INTO recovery_leads (company_id, name, phone, platform, event_type, status)
           VALUES ($1, $2, $3, 'hotmart', 'boleto', 'pending') RETURNING id`,
          [1, TEST_LEAD_NAME, TEST_PHONE],
        )
      ).rows[0].id

      const duplicateKey = 'auto:1:1:11111111-1111-4111-8111-111111111111'
      await (fixture.pg as TypedPg).query(
        `INSERT INTO message_jobs (lead_id, scheduled_for, status, job_type, idempotency_key)
         VALUES ($1, $2::timestamp, 'pending', 'automation_step', $3)`,
        [leadId, '2026-12-07 13:30:00', duplicateKey],
      )

      await assert.rejects(
        () =>
          (fixture.pg as TypedPg).query(
            `INSERT INTO message_jobs (lead_id, scheduled_for, status, job_type, idempotency_key)
             VALUES ($1, $2::timestamp, 'pending', 'automation_step', $3)`,
            [leadId, '2026-12-07 14:00:00', duplicateKey],
          ),
        error => getPgErrorCode(error) === '23505',
      )

      // NULLs repetidos (jobs legados) continuam passando.
      await (fixture.pg as TypedPg).query(
        `INSERT INTO message_jobs (lead_id, scheduled_for, status, idempotency_key)
         VALUES ($1, $2::timestamp, 'pending', NULL), ($1, $3::timestamp, 'pending', NULL)`,
        [leadId, '2026-12-07 14:30:00', '2026-12-07 15:00:00'],
      )
    } finally {
      await fixture.close()
    }
  })

  test('DDL-6: apagar a inscrição seta message_jobs.automation_enrollment_id = NULL e o job sobrevive', async () => {
    const fixture = await createPre0052Database()
    try {
      await (fixture.pg as TypedPg).exec(SQL_0051)
      await (fixture.pg as TypedPg).exec(SQL_0052)

      await (fixture.pg as TypedPg).query(`INSERT INTO companies (id, name, slug) VALUES ($1, $2, $3)`, [
        1,
        'Empresa A',
        'empresa-a',
      ])
      const leadId = (
        await (fixture.pg as TypedPg).query<{ id: number }>(
          `INSERT INTO recovery_leads (company_id, name, phone, platform, event_type, status)
           VALUES ($1, $2, $3, 'hotmart', 'boleto', 'pending') RETURNING id`,
          [1, TEST_LEAD_NAME, TEST_PHONE],
        )
      ).rows[0].id
      const ruleId = (
        await (fixture.pg as TypedPg).query<{ id: number }>(
          `INSERT INTO automation_rules (company_id, name, platform, trigger_event, status, activated_at)
           VALUES ($1, 'Regra A', 'hotmart', 'boleto_gerado', 'ativa', $2) RETURNING id`,
          [1, TEST_ACTIVATED_AT.toISOString()],
        )
      ).rows[0].id
      const enrollmentId = (
        await (fixture.pg as TypedPg).query<{ id: number }>(
          `INSERT INTO automation_enrollments (
             company_id, rule_id, rule_version, lead_id, platform, trigger_event,
             phone, event_key, event_occurred_at, status
           ) VALUES ($1, $2, 1, $3, 'hotmart', 'boleto_gerado', $4, 'tx:SETNULL1', $5, 'ativa')
           RETURNING id`,
          [1, ruleId, leadId, TEST_PHONE, TEST_T0.toISOString()],
        )
      ).rows[0].id

      const jobId = (
        await (fixture.pg as TypedPg).query<{ id: number }>(
          `INSERT INTO message_jobs (
             lead_id, scheduled_for, status, job_type, idempotency_key,
             automation_rule_id, automation_step_id, automation_enrollment_id
           ) VALUES ($1, $2::timestamp, 'pending', 'automation_step', 'auto:1:1:sn1', $3, 99, $4)
           RETURNING id`,
          [leadId, '2026-12-07 13:30:00', ruleId, enrollmentId],
        )
      ).rows[0].id

      await (fixture.pg as TypedPg).query(
        `DELETE FROM automation_enrollments WHERE id = $1 AND company_id = $2`,
        [enrollmentId, 1],
      )

      const jobAfter = await (fixture.pg as TypedPg).query<{
        id: number
        automation_enrollment_id: number | null
        automation_rule_id: number | null
        automation_step_id: number | null
      }>(
        `
          SELECT j.id, j.automation_enrollment_id, j.automation_rule_id, j.automation_step_id
          FROM message_jobs j
          JOIN recovery_leads rl ON rl.id = j.lead_id
          WHERE j.id = $1 AND rl.company_id = $2
        `,
        [jobId, 1],
      )

      assert.equal(jobAfter.rows.length, 1)
      assert.equal(jobAfter.rows[0].automation_enrollment_id, null)
      assert.equal(jobAfter.rows[0].automation_rule_id, ruleId)
      assert.equal(jobAfter.rows[0].automation_step_id, 99)
    } finally {
      await fixture.close()
    }
  })

  test('DDL-7: paridade entre schema.ts e SQL real da 0052 em automation_enrollments e message_jobs', async () => {
    const fixture = await createPre0052Database()
    try {
      await (fixture.pg as TypedPg).exec(SQL_0051)
      await (fixture.pg as TypedPg).exec(SQL_0052)

      const sqlEnrollmentCols = (
        await (fixture.pg as TypedPg).query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = $1`,
          ['automation_enrollments'],
        )
      ).rows
        .map(row => row.column_name)
        .sort()

      const schemaEnrollmentCols = Object.values(getTableColumns(schema.automationEnrollments))
        .map(col => col.name)
        .sort()

      assert.deepEqual(schemaEnrollmentCols, sqlEnrollmentCols)

      const sqlJobCols = new Set(
        (
          await (fixture.pg as TypedPg).query<{ column_name: string }>(
            `SELECT column_name FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = $1`,
            ['message_jobs'],
          )
        ).rows.map(row => row.column_name),
      )

      const schemaJobCols = new Set(
        Object.values(getTableColumns(schema.messageJobs)).map(col => col.name),
      )

      for (const colName of [
        'automation_rule_id',
        'automation_step_id',
        'automation_enrollment_id',
      ]) {
        assert.ok(sqlJobCols.has(colName), `coluna ausente no SQL: ${colName}`)
        assert.ok(schemaJobCols.has(colName), `coluna ausente no schema.ts: ${colName}`)
      }
    } finally {
      await fixture.close()
    }
  })
})
