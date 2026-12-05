// Harness compartilhado dos testes de banco e rotas do motor das Automações de venda (fatia 4).
// NÃO é um arquivo de teste: expõe PGlite com SQL real das migrações 0051 e 0052, proxy contador de
// consultas, bloqueio de fetch externo e mocks de rotas (WhatsApp, cron lock, leads e pendências).
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { mock } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as schema from '../src/lib/db/schema'
import { createSacTestDatabase } from './sac-test-pglite'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Datas de referência fixas (05/12/2026 é sábado; Brasília sem horário de verão em 2026):
// T0 = segunda 2026-12-07 10:00 America/Sao_Paulo.
// O PGlite entra por import dinâmico e vem como `any`; este tipo mínimo deixa os testes tipados.
export interface TypedPg {
  exec(sql: string): Promise<unknown>
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>
}

export const TEST_T0 = new Date('2026-12-07T13:00:00.000Z')
export const TEST_ACTIVATED_AT = new Date('2026-12-07T12:00:00.000Z')

export const TEST_WEBHOOK_SECRET = 'segredo-teste'
export const TEST_CRON_SECRET = 'cron-teste'

// Dados sintéticos de fixture sem PII real (seção I.4).
export const TEST_PHONE = '5511999990001'
export const TEST_PHONE_ALT = '5511999990002'
export const TEST_LEAD_NAME = 'Maria Silva'
export const TEST_LEAD_EMAIL = 'maria.silva@exemplo.com'

export const TEST_STEP_KEYS = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
  '55555555-5555-4555-8555-555555555555',
] as const

export const AUTOMATION_ENGINE_HARNESS_TABLES = [
  schema.companies,
  schema.settings,
  schema.recoveryLeads,
  schema.messageJobs,
  schema.whatsappMessages,
  schema.sacAuditEvents,
  schema.recoverySequences,
  schema.sequenceMessages,
  schema.metaMessageTemplates,
  schema.checkoutProducts,
  schema.agendaBlockedDates,
  schema.nativeAvailabilitySchedules,
  schema.massDispatchBatches,
  schema.massDispatchPhoneCooldowns,
  schema.webhookReceived,
  schema.companyPauseSwitches,
  schema.leadTags,
]

/**
 * Lê o SQL real de uma migração em drizzle/ para que PGlite exercite as mesmas
 * FKs compostas, CHECKs e índices parciais de produção.
 */
export function readMigrationSql(filename: string): string {
  return readFileSync(path.join(REPO_ROOT, 'drizzle', filename), 'utf8')
}

export interface SentWhatsAppCall {
  phone: string
  message: unknown
  companyId: number
}

export interface CreateAutomationEngineHarnessOptions {
  /** Quando false, não cria automation_rules/steps/enrollments (usado no STP-10 com motor desligado). */
  createAutomationTables?: boolean
  /** Quando true, registra mocks de @/lib/whatsapp, @/lib/leads, @/lib/sac-pending-rules e @/lib/cron-advisory-lock. */
  mockRoutes?: boolean
  /** Valor inicial para process.env.AUTOMATION_ENGINE_COMPANY_IDS (ausente = desligado). */
  companyIdsEnv?: string
}

const MANAGED_ENV_KEYS = [
  'RECUPERAVENDAS_WEBHOOK_SECRET',
  'CRON_SECRET',
  'SKIP_DISPATCH_SPACING',
  'AUTOMATION_ENGINE_COMPANY_IDS',
] as const

const DB_QUERY_METHODS = new Set([
  'select',
  'insert',
  'update',
  'delete',
  'execute',
  'transaction',
])

const AUTOMATION_TABLE_REGEX = /\bautomation_(?:rules|steps|enrollments)\b/i

export async function createAutomationEngineHarness(
  options: CreateAutomationEngineHarnessOptions = {},
) {
  const createAutomationTables = options.createAutomationTables ?? true

  // Salva o ambiente anterior para restaurar no close() sem vazar estado entre arquivos.
  const previousEnv = new Map<string, string | undefined>()
  for (const key of MANAGED_ENV_KEYS) {
    previousEnv.set(key, process.env[key])
  }
  process.env.RECUPERAVENDAS_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET
  process.env.CRON_SECRET = TEST_CRON_SECRET
  process.env.SKIP_DISPATCH_SPACING = '1'
  if (options.companyIdsEnv !== undefined) {
    process.env.AUTOMATION_ENGINE_COMPANY_IDS = options.companyIdsEnv
  } else {
    delete process.env.AUTOMATION_ENGINE_COMPANY_IDS
  }

  const fixture = await createSacTestDatabase(AUTOMATION_ENGINE_HARNESS_TABLES)
  const { db } = fixture
  const pg = fixture.pg as unknown as TypedPg

  if (createAutomationTables) {
    await pg.exec(readMigrationSql('0051_automation_rules.sql'))
    await pg.exec(readMigrationSql('0052_automation_enrollments.sql'))
    await pg.exec(readMigrationSql('0054_automation_verify_step.sql'))
    await pg.exec(readMigrationSql('0055_automation_graph.sql'))

    // createSacTestDatabase cria message_jobs a partir do schema.ts já com as 3 colunas novas,
    // mas sem FKs; recriamos aqui as FKs reais para garantir CASCADE/SET NULL nos testes DSP-8 e CRN-11.
    await pg.exec(`
      ALTER TABLE message_jobs
        ADD CONSTRAINT message_jobs_lead_id_fk
        FOREIGN KEY (lead_id) REFERENCES recovery_leads(id) ON DELETE CASCADE;
      ALTER TABLE message_jobs
        ADD CONSTRAINT message_jobs_automation_rule_id_fk
        FOREIGN KEY (automation_rule_id) REFERENCES automation_rules(id) ON DELETE SET NULL;
      ALTER TABLE message_jobs
        ADD CONSTRAINT message_jobs_automation_enrollment_id_fk
        FOREIGN KEY (automation_enrollment_id) REFERENCES automation_enrollments(id) ON DELETE SET NULL;
    `)
  }

  // Instrumentação de consultas: conta chamadas ao proxy de db e registra o SQL real no PGlite.
  let dbCallCount = 0
  let pgQueryCount = 0
  const executedSql: string[] = []

  const originalQuery = pg.query.bind(pg)
  ;(pg as unknown as { query: typeof pg.query }).query = ((sqlText: string, ...rest: unknown[]) => {
    pgQueryCount += 1
    executedSql.push(String(sqlText))
    return (originalQuery as (...args: unknown[]) => unknown)(sqlText, ...rest)
  }) as typeof pg.query

  const dbProxy = new Proxy(db, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof prop === 'string' && DB_QUERY_METHODS.has(prop) && typeof value === 'function') {
        return (...args: unknown[]) => {
          dbCallCount += 1
          return value.apply(target, args)
        }
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })

  const moduleMocks: Array<{ restore(): void }> = []
  const fetchMock = mock.method(globalThis, 'fetch', async () => {
    throw new Error('Rede proibida no teste')
  })

  // Registra o mock de @/lib/db antes de qualquer import dinâmico do código sob teste.
  moduleMocks.push(mock.module('@/lib/db', { namedExports: { db: dbProxy } }))

  const sentWhatsAppCalls: SentWhatsAppCall[] = []
  let wamidCounter = 0
  let sendWhatsAppHandler: (
    phone: string,
    message: unknown,
    companyId: number,
  ) => Promise<string | null> = async () => `wamid.test.${++wamidCounter}`

  if (options.mockRoutes) {
    const { formatBrazilianPhone } = await import('../src/lib/phone')

    moduleMocks.push(
      mock.module('@/lib/whatsapp', {
        namedExports: {
          sendWhatsAppMessage: async (phone: string, message: unknown, companyId: number) => {
            sentWhatsAppCalls.push({ phone, message, companyId })
            return sendWhatsAppHandler(phone, message, companyId)
          },
          formatBrazilianPhone,
        },
      }),
    )

    moduleMocks.push(
      mock.module('@/lib/leads', {
        namedExports: {
          markLeadContacted: async () => undefined,
        },
      }),
    )

    moduleMocks.push(
      mock.module('@/lib/sac-pending-rules', {
        namedExports: {
          evaluateSacPendingRules: async () => undefined,
        },
      }),
    )

    // Devolve objeto { locked: true } (não função) para o cron usar o db do teste em vez de postgres-js.
    moduleMocks.push(
      mock.module('@/lib/cron-advisory-lock', {
        namedExports: {
          tryAcquireCronDispatchLock: async () => ({ locked: true }),
          releaseCronDispatchLock: async () => undefined,
        },
      }),
    )
  }

  return {
    pg,
    db: dbProxy,
    rawDb: db,
    fetchMock,
    sentWhatsAppCalls,
    setSendWhatsAppHandler(
      handler: (phone: string, message: unknown, companyId: number) => Promise<string | null>,
    ) {
      sendWhatsAppHandler = handler
    },
    resetSentWhatsAppCalls() {
      sentWhatsAppCalls.length = 0
    },
    resetQueryCounts() {
      dbCallCount = 0
      pgQueryCount = 0
      executedSql.length = 0
    },
    getDbCallCount() {
      return dbCallCount
    },
    getQueryCount() {
      return pgQueryCount
    },
    getExecutedSql() {
      return [...executedSql]
    },
    getAutomationTableQueryCount() {
      return executedSql.filter(sqlText => AUTOMATION_TABLE_REGEX.test(sqlText)).length
    },
    setCompanyIdsEnv(value: string | undefined) {
      if (value === undefined) delete process.env.AUTOMATION_ENGINE_COMPANY_IDS
      else process.env.AUTOMATION_ENGINE_COMPANY_IDS = value
    },
    async close() {
      for (const handle of moduleMocks.reverse()) {
        handle.restore()
      }
      fetchMock.mock.restore()
      for (const key of MANAGED_ENV_KEYS) {
        const previous = previousEnv.get(key)
        if (previous === undefined) delete process.env[key]
        else process.env[key] = previous
      }
      await fixture.close()
    },
  }
}

export interface SeedBoletoRuleFixtureOptions {
  companyId: number
  mode?: 'text' | 'template'
  name?: string
  platform?: string | null
  triggerEvent?: string
  productIds?: number[]
  status?: 'rascunho' | 'ativa' | 'pausada' | 'arquivada'
  activatedAt?: Date | null
  sendWindow?: { dias: number[]; inicio: string; fim: string } | null
  stopOn?: { pagamento: boolean; reembolso: boolean; resposta: boolean }
  maxPerContact24h?: number
  /** Atrasos ACUMULADOS em minutos, um por passo de `layout` (padrão [30, 1440, 4320]). */
  delays?: number[]
  /** Tipo de cada passo, na ordem (padrão três mensagens). 'verify' cria o bloco "Verificar compra" (message_type 'verify'). */
  layout?: Array<'message' | 'verify'>
}

/**
 * Cria a regra padrão da seção F (boleto_gerado Hotmart, 3 etapas ativas com atrasos acumulados
 * de 30 min, 1 dia e 3 dias) em texto livre ou modelo aprovado da Meta.
 */
export async function seedBoletoRuleFixture(
  pg: { query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> },
  options: SeedBoletoRuleFixtureOptions,
): Promise<{ ruleId: number; stepIds: number[] }> {
  const mode = options.mode ?? 'text'
  const delays = options.delays ?? [30, 1440, 4320]
  const layout = options.layout ?? ['message', 'message', 'message']
  const stopOn = options.stopOn ?? { pagamento: true, reembolso: true, resposta: false }
  const activatedAt = options.activatedAt === undefined ? TEST_ACTIVATED_AT : options.activatedAt

  const ruleResult = await pg.query<{ id: number }>(
    `
      INSERT INTO automation_rules (
        company_id, name, platform, trigger_event, product_ids, status,
        send_window, stop_on, max_per_contact_24h, version, revision, activated_at
      )
      VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8::jsonb, $9, 1, 1, $10)
      RETURNING id
    `,
    [
      options.companyId,
      options.name ?? 'Recuperação boleto Hotmart',
      options.platform === undefined ? 'hotmart' : options.platform,
      options.triggerEvent ?? 'boleto_gerado',
      JSON.stringify(options.productIds ?? []),
      options.status ?? 'ativa',
      options.sendWindow ? JSON.stringify(options.sendWindow) : null,
      JSON.stringify(stopOn),
      options.maxPerContact24h ?? 2,
      activatedAt ? activatedAt.toISOString() : null,
    ],
  )
  const ruleId = ruleResult.rows[0].id

  const stepIds: number[] = []
  const texts = [
    'Oi, {primeiro_nome}! Seu boleto de {valor} está em aberto: {boleto_url}',
    'Olá, {primeiro_nome}! Passando para lembrar do seu boleto: {boleto_url}',
    'Último lembrete, {primeiro_nome}: finalize o boleto aqui {boleto_url}',
  ]

  let messageIndex = 0
  for (let index = 0; index < layout.length; index++) {
    const position = index + 1
    const isVerify = layout[index] === 'verify'
    const isTemplate = !isVerify && mode === 'template'
    const textIndex = messageIndex % texts.length
    if (!isVerify) messageIndex += 1
    const templateSnapshot = isTemplate
      ? {
          name: `boleto_lembrete_${position}`,
          language: 'pt_BR',
          category: 'UTILITY',
          status: 'APPROVED',
          body: `Oi {{1}}, seu boleto está aqui: {{2}}`,
          components: [{ type: 'BODY', text: `Oi {{1}}, seu boleto está aqui: {{2}}` }],
        }
      : null

    const stepResult = await pg.query<{ id: number }>(
      `
        INSERT INTO automation_steps (
          company_id, rule_id, step_key, position, delay_minutes, message_type,
          template_name, template_language, template_variables_map, template_snapshot,
          content, is_active
        )
        VALUES ($1, $2, $3::uuid, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, true)
        RETURNING id
      `,
      [
        options.companyId,
        ruleId,
        TEST_STEP_KEYS[index],
        position,
        delays[index],
        isVerify ? 'verify' : isTemplate ? 'template' : 'text',
        isTemplate ? `boleto_lembrete_${position}` : null,
        isTemplate ? 'pt_BR' : null,
        JSON.stringify(isTemplate ? { '1': '{primeiro_nome}', '2': '{boleto_url}' } : {}),
        templateSnapshot ? JSON.stringify(templateSnapshot) : null,
        isTemplate || isVerify ? null : texts[textIndex],
      ],
    )
    stepIds.push(stepResult.rows[0].id)
  }

  return { ruleId, stepIds }
}
