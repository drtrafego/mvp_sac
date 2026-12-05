// Testes da trava central de opt-out do envio de WhatsApp (fatia 10, D4: F10-O1 a F10-O12).
// PGlite descartável + checagens estáticas sobre src/. Sem rede, sem PII real e sem relógio real.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path, { delimiter, dirname } from 'node:path'
import { after, before, beforeEach, describe, mock, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import * as schema from '../src/lib/db/schema'
import type { OutboundSendStore } from '../src/lib/outbound-send'
import {
  TEST_LEAD_NAME,
  TEST_PHONE,
  TEST_PHONE_ALT,
  createAutomationEngineHarness,
  type TypedPg,
} from './automations-engine-harness'

// Libera 'server-only' no runner node:test (mesmo padrão de scripts/automations-api-events-token-routes.test.ts).
const localRequire = createRequire(import.meta.url)
const moduleRuntime = localRequire('node:module')
const compiledRoot = dirname(
  dirname(localRequire.resolve('next/dist/compiled/server-only/package.json')),
)
process.env.NODE_PATH = [compiledRoot, process.env.NODE_PATH].filter(Boolean).join(delimiter)
moduleRuntime._initPaths()

type MockModuleFn = (
  specifier: string,
  options: { namedExports: Record<string, unknown> },
) => void

const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
mockModule(localRequire.resolve('server-only'), { namedExports: {} })

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC_ROOT = path.join(REPO_ROOT, 'src')

// Variantes sintéticas do mesmo telefone de teste (13 dígitos, 12 dígitos sem o 9, com máscara).
const TEST_PHONE_13 = TEST_PHONE
const TEST_PHONE_12 = '551199990001'
const TEST_PHONE_13_MASKED = '+55 (11) 99999-0001'
const TEST_PHONE_12_MASKED = '+55 (11) 9999-0001'

// Instante fixo de referência (segunda 2026-12-07 12:00 Brasília = 15:00Z).
const FIXED_NOW = new Date('2026-12-07T15:00:00.000Z')
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

interface ExecutableDb {
  execute(query: unknown): Promise<{ rows: Array<Record<string, unknown>> }>
}

interface ParsedCall {
  beforeOnLine: string
  args: string[]
  snippet: string
}

type PhoneOptOutModule = typeof import('../src/lib/phone-opt-out')
type GuardModule = typeof import('../src/lib/outbound-opt-out-guard')
type WhatsAppModule = typeof import('../src/lib/whatsapp/index')
type OutboundSendModule = typeof import('../src/lib/outbound-send')
type EnrollModule = typeof import('../src/lib/automations/enroll')

function hoursBefore(base: Date, hours: number): Date {
  return new Date(base.getTime() - hours * HOUR_MS)
}

function minutesBefore(base: Date, minutes: number): Date {
  return new Date(base.getTime() - minutes * MINUTE_MS)
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    const info = statSync(full)
    if (info.isDirectory()) {
      collectSourceFiles(full, out)
    } else if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(entry)) {
      out.push(full)
    }
  }
  return out
}

function toRepoPosix(absPath: string): string {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join('/')
}

function hasUnquotedLineComment(text: string): boolean {
  let quote: "'" | '"' | '`' | null = null
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote !== null) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      return true
    }
  }
  return false
}

function extractCallSites(source: string, callee: string): ParsedCall[] {
  const needle = `${callee}(`
  const results: ParsedCall[] = []
  let searchFrom = 0

  while (true) {
    const idx = source.indexOf(needle, searchFrom)
    if (idx === -1) break
    searchFrom = idx + needle.length

    const prevChar = idx > 0 ? source[idx - 1] : ''
    if (/[A-Za-z0-9_$]/.test(prevChar)) continue

    const lineStart = source.lastIndexOf('\n', idx - 1) + 1
    const beforeOnLine = source.slice(lineStart, idx)
    const trimmedBefore = beforeOnLine.trimStart()
    if (
      trimmedBefore.startsWith('//') ||
      trimmedBefore.startsWith('*') ||
      trimmedBefore.startsWith('/*') ||
      hasUnquotedLineComment(beforeOnLine)
    ) {
      continue
    }

    const openParen = idx + callee.length
    let parenDepth = 1
    let braceDepth = 0
    let bracketDepth = 0
    let quote: "'" | '"' | '`' | null = null
    let escaped = false
    let inLineComment = false
    let inBlockComment = false
    const args: string[] = []
    let currentArg = ''
    let endIdx = -1

    for (let i = openParen + 1; i < source.length; i++) {
      const ch = source[i]
      const next = source[i + 1]

      if (inLineComment) {
        if (ch === '\n') inLineComment = false
        continue
      }
      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false
          i += 1
        }
        continue
      }
      if (quote !== null) {
        currentArg += ch
        if (escaped) {
          escaped = false
        } else if (ch === '\\') {
          escaped = true
        } else if (ch === quote) {
          quote = null
        }
        continue
      }

      if (ch === '/' && next === '/') {
        inLineComment = true
        i += 1
        continue
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true
        i += 1
        continue
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch
        currentArg += ch
        continue
      }

      if (ch === '(') {
        parenDepth += 1
        currentArg += ch
      } else if (ch === ')') {
        parenDepth -= 1
        if (parenDepth === 0) {
          if (currentArg.trim().length > 0) {
            args.push(currentArg.trim())
          }
          endIdx = i
          break
        }
        currentArg += ch
      } else if (ch === '{') {
        braceDepth += 1
        currentArg += ch
      } else if (ch === '}') {
        braceDepth -= 1
        currentArg += ch
      } else if (ch === '[') {
        bracketDepth += 1
        currentArg += ch
      } else if (ch === ']') {
        bracketDepth -= 1
        currentArg += ch
      } else if (ch === ',' && parenDepth === 1 && braceDepth === 0 && bracketDepth === 0) {
        args.push(currentArg.trim())
        currentArg = ''
      } else {
        currentArg += ch
      }
    }

    assert.notEqual(endIdx, -1, `parêntese sem fechamento em chamada ${callee}`)
    results.push({
      beforeOnLine,
      args,
      snippet: source.slice(idx, endIdx + 1),
    })
  }

  return results
}

describe('Trava central de opt-out do envio de WhatsApp (F10-O1 a F10-O12)', () => {
  let harness: Awaited<ReturnType<typeof createAutomationEngineHarness>>
  let pg: TypedPg
  let phoneOptOut: PhoneOptOutModule
  let guard: GuardModule
  let whatsapp: WhatsAppModule
  let outboundSend: OutboundSendModule
  let enroll: EnrollModule

  async function seedCompanies() {
    await pg.query(
      `
        INSERT INTO companies (id, name, slug)
        VALUES
          ($1::int, $2::text, $3::text),
          ($4::int, $5::text, $6::text)
      `,
      [1, 'Empresa Teste 1', 'empresa-teste-1', 2, 'Empresa Teste 2', 'empresa-teste-2'],
    )
  }

  async function insertLead(input: {
    companyId: number
    phone: string
    consentStatus?: 'unknown' | 'opted_in' | 'opted_out'
    botPaused?: boolean
    botPausedBy?: string | null
    platform?: string
    productName?: string
  }): Promise<number> {
    const result = await pg.query<{ id: number }>(
      `
        INSERT INTO recovery_leads (
          company_id, platform, event_type, phone, name, product_name,
          channel, status, whatsapp_consent_status, bot_paused, bot_paused_by
        )
        VALUES (
          $1::int, $2::text, $3::text, $4::text, $5::text, $6::text,
          'whatsapp', 'pending', $7::text, $8::boolean, $9::text
        )
        RETURNING id
      `,
      [
        input.companyId,
        input.platform ?? 'hotmart',
        'boleto',
        input.phone,
        TEST_LEAD_NAME,
        input.productName ?? 'Produto Teste',
        input.consentStatus ?? 'unknown',
        input.botPaused ?? false,
        input.botPausedBy ?? null,
      ],
    )
    return result.rows[0].id
  }

  async function insertMessage(input: {
    companyId: number
    leadId: number | null
    phone: string
    direction: 'inbound' | 'outbound'
    createdAt: Date
    content?: string
  }): Promise<number> {
    const result = await pg.query<{ id: number }>(
      `
        INSERT INTO whatsapp_messages (
          company_id, lead_id, phone, channel, direction, content, message_type, created_at
        )
        VALUES (
          $1::int, $2::int, $3::text, 'whatsapp', $4::text, $5::text, 'text',
          ($6::timestamptz AT TIME ZONE 'UTC')
        )
        RETURNING id
      `,
      [
        input.companyId,
        input.leadId,
        input.phone,
        input.direction,
        input.content ?? 'Mensagem de teste',
        input.createdAt.toISOString(),
      ],
    )
    return result.rows[0].id
  }

  before(async () => {
    harness = await createAutomationEngineHarness({
      createAutomationTables: false,
      mockRoutes: false,
    })
    pg = harness.pg

    // Imports dinâmicos DEPOIS do mock de @/lib/db registrado pelo harness.
    phoneOptOut = await import('../src/lib/phone-opt-out')
    guard = await import('../src/lib/outbound-opt-out-guard')
    whatsapp = await import('../src/lib/whatsapp/index')
    outboundSend = await import('../src/lib/outbound-send')
    enroll = await import('../src/lib/automations/enroll')
  })

  after(async () => {
    assert.equal(
      harness.fetchMock.mock.callCount(),
      0,
      'nenhuma chamada externa de rede é permitida nos testes de opt-out',
    )
    await harness.close()
  })

  beforeEach(async () => {
    await pg.exec(`
      TRUNCATE whatsapp_messages, recovery_leads, settings, companies
      RESTART IDENTITY CASCADE
    `)
    await seedCompanies()
    harness.resetQueryCounts()
  })

  test('F10-O1: variantes de telefone (13 dígitos, 12 dígitos sem o 9 e máscara) bloqueiam entre si', async () => {
    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      consentStatus: 'opted_out',
    })

    assert.equal(await phoneOptOut.hasPhoneOptOut(1, TEST_PHONE_13), true)
    assert.equal(await phoneOptOut.hasPhoneOptOut(1, TEST_PHONE_12), true)
    assert.equal(await phoneOptOut.hasPhoneOptOut(1, TEST_PHONE_13_MASKED), true)

    await assert.rejects(
      () => guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_12 }),
      (error: unknown) => {
        assert.ok(error instanceof guard.OptOutBlockedError)
        assert.equal(error.reason, 'opt_out')
        assert.equal(error.message, 'Envio bloqueado: a pessoa pediu para não receber mensagens.')
        return true
      },
    )

    await assert.rejects(
      () => guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_13_MASKED }),
      (error: unknown) => {
        assert.ok(error instanceof guard.OptOutBlockedError)
        assert.equal(error.reason, 'opt_out')
        assert.equal(error.message, 'Envio bloqueado: a pessoa pediu para não receber mensagens.')
        return true
      },
    )

    // Sentido inverso: lead gravado com máscara em 12 dígitos bloqueia envio para 13 dígitos limpo.
    await pg.exec('TRUNCATE recovery_leads RESTART IDENTITY CASCADE')
    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_12_MASKED,
      consentStatus: 'opted_out',
    })
    assert.equal(await phoneOptOut.hasPhoneOptOut(1, TEST_PHONE_13), true)
    await assert.rejects(
      () => guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_13 }),
      (error: unknown) => {
        assert.ok(error instanceof guard.OptOutBlockedError)
        assert.equal(error.reason, 'opt_out')
        return true
      },
    )
  })

  test('F10-O2: outra linha do mesmo telefone na empresa (outro produto/plataforma, unknown) é bloqueada', async () => {
    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      platform: 'hotmart',
      productName: 'Produto A',
      consentStatus: 'opted_out',
      botPaused: false,
    })
    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      platform: 'kiwify',
      productName: 'Produto B',
      consentStatus: 'unknown',
      botPaused: false,
    })

    await assert.rejects(
      () => guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_13 }),
      (error: unknown) => {
        assert.ok(error instanceof guard.OptOutBlockedError)
        assert.equal(error.reason, 'opt_out')
        assert.equal(error.message, guard.OPT_OUT_BLOCK_MESSAGES.opt_out)
        return true
      },
    )

    // Outro telefone na mesma empresa continua livre.
    await assert.doesNotReject(() =>
      guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_ALT }),
    )
  })

  test('F10-O2b: opt-out na linha MAIS NOVA do telefone (a mais antiga é unknown) também bloqueia', async () => {
    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      platform: 'hotmart',
      productName: 'Produto A',
      consentStatus: 'unknown',
      botPaused: false,
    })
    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      platform: 'kiwify',
      productName: 'Produto B',
      consentStatus: 'opted_out',
      botPaused: false,
    })

    await assert.rejects(
      () => guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_13 }),
      (error: unknown) => {
        assert.ok(error instanceof guard.OptOutBlockedError)
        assert.equal(error.reason, 'opt_out')
        return true
      },
    )
  })

  test('F10-O3: isolamento por empresa (opt-out na empresa 2 não bloqueia a empresa 1)', async () => {
    await insertLead({
      companyId: 2,
      phone: TEST_PHONE_13,
      consentStatus: 'opted_out',
    })
    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      consentStatus: 'opted_in',
      botPaused: false,
    })

    assert.equal(await phoneOptOut.hasPhoneOptOut(2, TEST_PHONE_13), true)
    assert.equal(await phoneOptOut.hasPhoneOptOut(1, TEST_PHONE_13), false)

    await assert.doesNotReject(() =>
      guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_13 }),
    )
    await assert.rejects(
      () => guard.assertWhatsAppSendAllowed({ companyId: 2, phone: TEST_PHONE_13 }),
      (error: unknown) => {
        assert.ok(error instanceof guard.OptOutBlockedError)
        assert.equal(error.reason, 'opt_out')
        return true
      },
    )
  })

  test('F10-O4: pausa por revisão de possível opt-out bloqueia; pausa comum do bot não bloqueia', async () => {
    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      consentStatus: 'unknown',
      botPaused: true,
      botPausedBy: 'revisao_possivel_optout',
    })

    await assert.rejects(
      () => guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_13 }),
      (error: unknown) => {
        assert.ok(error instanceof guard.OptOutBlockedError)
        assert.equal(error.reason, 'opt_out')
        return true
      },
    )

    await pg.exec('TRUNCATE recovery_leads RESTART IDENTITY CASCADE')
    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      consentStatus: 'unknown',
      botPaused: true,
      botPausedBy: 'optout_whatsapp',
    })
    await assert.rejects(
      () => guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_13 }),
      guard.OptOutBlockedError,
    )

    await pg.exec('TRUNCATE recovery_leads RESTART IDENTITY CASCADE')
    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      consentStatus: 'unknown',
      botPaused: true,
      botPausedBy: 'humano',
    })
    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_ALT,
      consentStatus: 'unknown',
      botPaused: true,
      botPausedBy: 'auto (pausa geral ativa)',
    })

    await assert.doesNotReject(() =>
      guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_13 }),
    )
    await assert.doesNotReject(() =>
      guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_ALT }),
    )
  })

  test('F10-O5: origem internal libera sem consultar banco; padrão sem origem e automatic bloqueiam', async () => {
    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      consentStatus: 'opted_out',
    })

    harness.resetQueryCounts()
    await assert.doesNotReject(() =>
      guard.assertWhatsAppSendAllowed({
        companyId: 1,
        phone: TEST_PHONE_13,
        origin: 'internal',
        now: FIXED_NOW,
      }),
    )
    assert.equal(harness.getDbCallCount(), 0, 'origin internal não pode consultar o banco')
    assert.equal(harness.getQueryCount(), 0, 'origin internal não pode executar SQL no PGlite')

    // Padrão (sem origin) e origin explicitamente 'automatic' bloqueiam.
    await assert.rejects(
      () => guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_13, now: FIXED_NOW }),
      (error: unknown) => {
        assert.ok(error instanceof guard.OptOutBlockedError)
        assert.equal(error.reason, 'opt_out')
        return true
      },
    )
    await assert.rejects(
      () =>
        guard.assertWhatsAppSendAllowed({
          companyId: 1,
          phone: TEST_PHONE_13,
          origin: 'automatic',
          now: FIXED_NOW,
        }),
      (error: unknown) => {
        assert.ok(error instanceof guard.OptOutBlockedError)
        assert.equal(error.reason, 'opt_out')
        return true
      },
    )

    // Verificação pura da tabela de origens.
    assert.deepEqual(
      guard.decideOutboundOptOut({
        origin: 'internal',
        optedOut: true,
        lastInboundAt: null,
        now: FIXED_NOW,
      }),
      { allowed: true },
    )
    assert.deepEqual(
      guard.decideOutboundOptOut({
        origin: 'automatic',
        optedOut: true,
        lastInboundAt: hoursBefore(FIXED_NOW, 1),
        now: FIXED_NOW,
      }),
      { allowed: false, reason: 'opt_out' },
    )
  })

  test('F10-O6: atendente humano só passa com mensagem recebida nas últimas 24h (24h exatas bloqueiam)', async () => {
    // Primeiro, bordas puras de decideOutboundOptOut.
    assert.deepEqual(
      guard.decideOutboundOptOut({
        origin: 'human',
        optedOut: true,
        lastInboundAt: hoursBefore(FIXED_NOW, 2),
        now: FIXED_NOW,
      }),
      { allowed: true },
    )
    assert.deepEqual(
      guard.decideOutboundOptOut({
        origin: 'human',
        optedOut: true,
        lastInboundAt: minutesBefore(FIXED_NOW, 24 * 60 - 1),
        now: FIXED_NOW,
      }),
      { allowed: true },
    )
    assert.deepEqual(
      guard.decideOutboundOptOut({
        origin: 'human',
        optedOut: true,
        lastInboundAt: hoursBefore(FIXED_NOW, 24),
        now: FIXED_NOW,
      }),
      { allowed: false, reason: 'opt_out_sem_conversa_aberta' },
    )
    assert.deepEqual(
      guard.decideOutboundOptOut({
        origin: 'human',
        optedOut: true,
        lastInboundAt: hoursBefore(FIXED_NOW, 25),
        now: FIXED_NOW,
      }),
      { allowed: false, reason: 'opt_out_sem_conversa_aberta' },
    )
    assert.deepEqual(
      guard.decideOutboundOptOut({
        origin: 'human',
        optedOut: true,
        lastInboundAt: null,
        now: FIXED_NOW,
      }),
      { allowed: false, reason: 'opt_out_sem_conversa_aberta' },
    )
    assert.deepEqual(
      guard.decideOutboundOptOut({
        origin: 'human',
        optedOut: true,
        lastInboundAt: new Date(FIXED_NOW.getTime() + MINUTE_MS),
        now: FIXED_NOW,
      }),
      { allowed: false, reason: 'opt_out_sem_conversa_aberta' },
    )

    // Integração em PGlite: opt-out na linha A da empresa 1.
    const leadA = await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      consentStatus: 'opted_out',
    })

    // Sem nenhuma mensagem recebida -> bloqueia.
    await assert.rejects(
      () =>
        guard.assertWhatsAppSendAllowed({
          companyId: 1,
          phone: TEST_PHONE_13,
          origin: 'human',
          now: FIXED_NOW,
        }),
      (error: unknown) => {
        assert.ok(error instanceof guard.OptOutBlockedError)
        assert.equal(error.reason, 'opt_out_sem_conversa_aberta')
        assert.equal(
          error.message,
          'Envio bloqueado: a pessoa pediu para não receber mensagens e não há conversa aberta (nas últimas 24 horas).',
        )
        return true
      },
    )

    // Só mensagem outbound recente não abre janela humana -> bloqueia.
    await insertMessage({
      companyId: 1,
      leadId: leadA,
      phone: TEST_PHONE_13,
      direction: 'outbound',
      createdAt: hoursBefore(FIXED_NOW, 1),
    })
    await assert.rejects(
      () =>
        guard.assertWhatsAppSendAllowed({
          companyId: 1,
          phone: TEST_PHONE_13,
          origin: 'human',
          now: FIXED_NOW,
        }),
      guard.OptOutBlockedError,
    )

    // Mensagem inbound há 25 horas -> bloqueia.
    await insertMessage({
      companyId: 1,
      leadId: leadA,
      phone: TEST_PHONE_13,
      direction: 'inbound',
      createdAt: hoursBefore(FIXED_NOW, 25),
    })
    await assert.rejects(
      () =>
        guard.assertWhatsAppSendAllowed({
          companyId: 1,
          phone: TEST_PHONE_13,
          origin: 'human',
          now: FIXED_NOW,
        }),
      guard.OptOutBlockedError,
    )

    // Mensagem inbound há EXATAMENTE 24 horas -> bloqueia (borda exclusiva).
    await insertMessage({
      companyId: 1,
      leadId: leadA,
      phone: TEST_PHONE_13,
      direction: 'inbound',
      createdAt: hoursBefore(FIXED_NOW, 24),
    })
    await assert.rejects(
      () =>
        guard.assertWhatsAppSendAllowed({
          companyId: 1,
          phone: TEST_PHONE_13,
          origin: 'human',
          now: FIXED_NOW,
        }),
      (error: unknown) => {
        assert.ok(error instanceof guard.OptOutBlockedError)
        assert.equal(error.reason, 'opt_out_sem_conversa_aberta')
        return true
      },
    )

    // Mensagem inbound há 2 horas em OUTRA empresa -> continua bloqueado na empresa 1.
    const leadOtherCompany = await insertLead({
      companyId: 2,
      phone: TEST_PHONE_13,
      consentStatus: 'unknown',
    })
    await insertMessage({
      companyId: 2,
      leadId: leadOtherCompany,
      phone: TEST_PHONE_13,
      direction: 'inbound',
      createdAt: hoursBefore(FIXED_NOW, 2),
    })
    await assert.rejects(
      () =>
        guard.assertWhatsAppSendAllowed({
          companyId: 1,
          phone: TEST_PHONE_13,
          origin: 'human',
          now: FIXED_NOW,
        }),
      guard.OptOutBlockedError,
    )

    // Mensagem inbound há 2 horas em OUTRA linha da MESMA empresa e OUTRA grafia do telefone -> libera!
    const leadB = await insertLead({
      companyId: 1,
      phone: TEST_PHONE_12_MASKED,
      platform: 'kiwify',
      productName: 'Produto B',
      consentStatus: 'unknown',
    })
    await insertMessage({
      companyId: 1,
      leadId: leadB,
      phone: TEST_PHONE_12_MASKED,
      direction: 'inbound',
      createdAt: hoursBefore(FIXED_NOW, 2),
    })
    const lastInbound = await phoneOptOut.getLastInboundAtForPhone(1, TEST_PHONE_13)
    assert.equal(lastInbound?.toISOString(), hoursBefore(FIXED_NOW, 2).toISOString())
    await assert.doesNotReject(() =>
      guard.assertWhatsAppSendAllowed({
        companyId: 1,
        phone: TEST_PHONE_13,
        origin: 'human',
        now: FIXED_NOW,
      }),
    )

    // Mesmo com inbound há 2 horas, origem automática continua bloqueada.
    await assert.rejects(
      () =>
        guard.assertWhatsAppSendAllowed({
          companyId: 1,
          phone: TEST_PHONE_13,
          origin: 'automatic',
          now: FIXED_NOW,
        }),
      (error: unknown) => {
        assert.ok(error instanceof guard.OptOutBlockedError)
        assert.equal(error.reason, 'opt_out')
        return true
      },
    )
  })

  test('F10-O7: falha fechada quando db.execute rejeita, sem vazar params nem telefone', async () => {
    const dbTarget = harness.rawDb as unknown as ExecutableDb

    // Falha na primeira consulta (hasPhoneOptOut).
    const firstFailMock = mock.method(dbTarget, 'execute', async () => {
      throw new Error(`Failed query; params: [1, "${TEST_PHONE_13}"]`)
    })
    try {
      await assert.rejects(
        () => guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_13 }),
        (error: unknown) => {
          assert.ok(error instanceof guard.OptOutBlockedError)
          assert.equal(error.reason, 'verificacao_falhou')
          assert.equal(
            error.message,
            'Envio bloqueado: não foi possível conferir o pedido de parar de receber mensagens.',
          )
          assert.equal(error.message.toLowerCase().includes('params'), false)
          assert.equal(error.message.includes(TEST_PHONE_13), false)
          assert.equal(error.message.includes('999990001'), false)
          return true
        },
      )
    } finally {
      firstFailMock.mock.restore()
    }

    // Falha na segunda consulta (getLastInboundAtForPhone) quando origin é 'human' e o telefone está em opt-out.
    let callNumber = 0
    const secondFailMock = mock.method(dbTarget, 'execute', async () => {
      callNumber += 1
      if (callNumber === 1) {
        return { rows: [{ found: 1 }] }
      }
      throw new Error(`Connection lost; params: [1, "${TEST_PHONE_13}"]`)
    })
    try {
      await assert.rejects(
        () =>
          guard.assertWhatsAppSendAllowed({
            companyId: 1,
            phone: TEST_PHONE_13,
            origin: 'human',
            now: FIXED_NOW,
          }),
        (error: unknown) => {
          assert.ok(error instanceof guard.OptOutBlockedError)
          assert.equal(error.reason, 'verificacao_falhou')
          assert.equal(
            error.message,
            'Envio bloqueado: não foi possível conferir o pedido de parar de receber mensagens.',
          )
          assert.equal(error.message.toLowerCase().includes('params'), false)
          assert.equal(error.message.includes(TEST_PHONE_13), false)
          return true
        },
      )
    } finally {
      secondFailMock.mock.restore()
    }
  })

  test('F10-O7b: falha de verificação vira nova tentativa (rate_limited em 2 min); bloqueio de verdade continua definitivo', async () => {
    const { executeAndRecordDispatch } = await import('../src/lib/mass-dispatch')
    const dbTarget = harness.rawDb as unknown as ExecutableDb
    const recorded: string[] = []

    const failMock = mock.method(dbTarget, 'execute', async () => {
      throw new Error('Connection lost')
    })
    try {
      const outcome = await executeAndRecordDispatch(
        async () => {
          await guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_13 })
          return 'wamid-nao-deve-existir'
        },
        async recordedOutcome => {
          recorded.push(recordedOutcome.status)
        },
        () => FIXED_NOW,
        undefined,
        0,
      )
      assert.equal(outcome.status, 'rate_limited')
      if (outcome.status === 'rate_limited') {
        assert.equal(outcome.retryAt.getTime(), FIXED_NOW.getTime() + guard.OPT_OUT_VERIFY_RETRY_MS)
      }
    } finally {
      failMock.mock.restore()
    }
    assert.deepEqual(recorded, ['rate_limited'])

    // Opt-out de verdade: falha definitiva, sem nova tentativa.
    await insertLead({ companyId: 1, phone: TEST_PHONE_13, consentStatus: 'opted_out' })
    const definitive = await executeAndRecordDispatch(
      async () => {
        await guard.assertWhatsAppSendAllowed({ companyId: 1, phone: TEST_PHONE_13 })
        return 'wamid-nao-deve-existir'
      },
      async recordedOutcome => {
        recorded.push(recordedOutcome.status)
      },
      () => FIXED_NOW,
      undefined,
      0,
    )
    assert.equal(definitive.status, 'failed')
    assert.deepEqual(recorded, ['rate_limited', 'failed'])
  })

  test('F10-O8: ordem dentro de sendWhatsAppMessage (trava roda ANTES da leitura de settings, sem rede)', async () => {
    // Empresa 1 NÃO tem linha em settings.
    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      consentStatus: 'opted_out',
    })

    // Telefone em opt-out rejeita com "Envio bloqueado:", antes de reclamar de settings ausente.
    await assert.rejects(
      () => whatsapp.sendWhatsAppMessage(TEST_PHONE_13, { type: 'text', content: 'Oi' }, 1),
      (error: unknown) => {
        assert.ok(error instanceof guard.OptOutBlockedError)
        assert.equal(error.message, 'Envio bloqueado: a pessoa pediu para não receber mensagens.')
        return true
      },
    )

    // Telefone livre na mesma empresa sem settings passa pela trava e cai no erro de settings.
    await assert.rejects(
      () => whatsapp.sendWhatsAppMessage(TEST_PHONE_ALT, { type: 'text', content: 'Oi' }, 1),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(error.message, 'WhatsApp não configurado para esta empresa')
        return true
      },
    )

    // Aviso interno para o telefone em opt-out pula a trava e chega na leitura de settings.
    await assert.rejects(
      () =>
        whatsapp.sendWhatsAppMessage(
          TEST_PHONE_13,
          { type: 'text', content: 'Alerta interno' },
          1,
          { origin: 'internal' },
        ),
      (error: unknown) => {
        assert.ok(error instanceof Error)
        assert.equal(error.message, 'WhatsApp não configurado para esta empresa')
        return true
      },
    )

    assert.equal(harness.fetchMock.mock.callCount(), 0)
  })

  test('F10-O9: isDefinitiveTransportError cobre "Envio bloqueado:" e transporte grava sendState failed', async () => {
    // Unidade sobre isDefinitiveTransportError.
    assert.equal(
      outboundSend.isDefinitiveTransportError(guard.OPT_OUT_BLOCK_MESSAGES.opt_out),
      true,
    )
    assert.equal(
      outboundSend.isDefinitiveTransportError(
        guard.OPT_OUT_BLOCK_MESSAGES.opt_out_sem_conversa_aberta,
      ),
      true,
    )
    assert.equal(
      outboundSend.isDefinitiveTransportError(guard.OPT_OUT_BLOCK_MESSAGES.verificacao_falhou),
      true,
    )
    assert.equal(outboundSend.isDefinitiveTransportError('Meta API erro 500'), true)
    assert.equal(
      outboundSend.isDefinitiveTransportError('WhatsApp não configurado para esta empresa'),
      true,
    )
    assert.equal(outboundSend.isDefinitiveTransportError('timeout'), false)
    assert.equal(outboundSend.isDefinitiveTransportError('ECONNRESET'), false)

    // Teste com createOutboundSender + store em memória e transport que lança OptOutBlockedError.
    const leadId = await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      consentStatus: 'opted_out',
    })
    const [lead] = await harness.rawDb
      .select()
      .from(schema.recoveryLeads)
      .where(eq(schema.recoveryLeads.id, leadId))
    assert.ok(lead, 'lead sintético precisa existir no PGlite')

    type MessageRow = typeof schema.whatsappMessages.$inferSelect
    let seq = 1
    const rows = new Map<number, MessageRow>()
    const memoryStore: OutboundSendStore = {
      async find(companyId, requestId) {
        for (const row of rows.values()) {
          if (row.companyId === companyId && row.clientRequestId === requestId) return row
        }
        return undefined
      },
      async create(values) {
        const id = seq++
        const row: MessageRow = {
          id,
          companyId: values.companyId,
          leadId: values.leadId ?? null,
          phone: values.phone,
          channel: values.channel ?? 'whatsapp',
          direction: values.direction,
          content: values.content ?? null,
          messageType: values.messageType ?? 'text',
          mediaUrl: values.mediaUrl ?? null,
          sentBy: values.sentBy ?? 'human',
          senderName: values.senderName ?? null,
          agentId: values.agentId ?? null,
          externalId: values.externalId ?? null,
          reasoning: values.reasoning ?? null,
          sentEmail: values.sentEmail ?? null,
          sendState: values.sendState ?? null,
          clientRequestId: values.clientRequestId ?? null,
          outboundPayloadHash: values.outboundPayloadHash ?? null,
          sendError: values.sendError ?? null,
          createdAt: FIXED_NOW,
        }
        rows.set(id, row)
        return row
      },
      async claimFailed(companyId, id) {
        const row = rows.get(id)
        if (!row || row.companyId !== companyId || row.sendState !== 'failed') return undefined
        const updated: MessageRow = { ...row, sendState: 'pending', sendError: null }
        rows.set(id, updated)
        return updated
      },
      async finish(companyId, id, values) {
        const row = rows.get(id)
        if (!row || row.companyId !== companyId) {
          throw new Error('Intenção de envio não encontrada.')
        }
        const updated: MessageRow = { ...row, ...values }
        rows.set(id, updated)
        return updated
      },
      async touchLead() {
        return undefined
      },
    }

    const sender = outboundSend.createOutboundSender({
      store: memoryStore,
      async transport() {
        try {
          throw new guard.OptOutBlockedError('opt_out_sem_conversa_aberta')
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const definitive = outboundSend.isDefinitiveTransportError(message)
          return {
            ok: false,
            error,
            uncertain: !definitive,
            isTimeout: outboundSend.isOutboundTimeout(error),
          }
        }
      },
    })

    const fakeResult = await sender({
      companyId: 1,
      lead,
      content: 'Oi Maria',
      sentBy: 'human',
    })
    assert.equal(fakeResult.ok, false)
    assert.equal(fakeResult.status, 502)
    assert.equal(fakeResult.message?.sendState, 'failed')
    assert.equal(
      fakeResult.message?.sendError,
      guard.OPT_OUT_BLOCK_MESSAGES.opt_out_sem_conversa_aberta,
    )

    // Integração ponta a ponta com sendOutboundForLead real em PGlite:
    // sentBy 'human' -> origin 'human' (mensagem específica de conversa fechada) e sendState 'failed'.
    const humanResult = await outboundSend.sendOutboundForLead({
      companyId: 1,
      lead,
      content: 'Oi Maria pelo Inbox',
      sentBy: 'human',
    })
    assert.equal(humanResult.ok, false)
    assert.equal(humanResult.status, 502)
    assert.equal(humanResult.message?.sendState, 'failed')
    assert.equal(
      humanResult.message?.sendError,
      guard.OPT_OUT_BLOCK_MESSAGES.opt_out_sem_conversa_aberta,
    )

    // sentBy 'bot' -> origin 'automatic' (mensagem de opt-out sem exceção) e sendState 'failed'.
    const botResult = await outboundSend.sendOutboundForLead({
      companyId: 1,
      lead,
      content: 'Resposta do bot',
      sentBy: 'bot',
    })
    assert.equal(botResult.ok, false)
    assert.equal(botResult.status, 502)
    assert.equal(botResult.message?.sendState, 'failed')
    assert.equal(botResult.message?.sendError, guard.OPT_OUT_BLOCK_MESSAGES.opt_out)
  })

  test('F10-O10: nenhum arquivo de src fora de src/lib/whatsapp importa ou chama os transportes diretos', () => {
    const forbiddenSymbols = [
      'sendMetaText',
      'sendMetaMedia',
      'sendMetaInteractiveButtons',
      'sendMetaTemplate',
      'sendUazApiText',
      'sendUazApiMedia',
      'sendUazApiButtons',
    ] as const
    const forbiddenRegex = new RegExp(`\\b(?:${forbiddenSymbols.join('|')})\\b`)

    const violations: string[] = []
    for (const filePath of collectSourceFiles(SRC_ROOT)) {
      const rel = toRepoPosix(filePath)
      if (rel.startsWith('src/lib/whatsapp/')) continue
      const source = readFileSync(filePath, 'utf8')
      const lines = source.split('\n')
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trimStart()
        if (
          trimmed.startsWith('//') ||
          trimmed.startsWith('*') ||
          trimmed.startsWith('/*')
        ) {
          continue
        }
        if (forbiddenRegex.test(lines[i])) {
          violations.push(`${rel}:${i + 1}`)
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `encontrado uso direto de transporte WhatsApp fora de src/lib/whatsapp/: ${violations.join(', ')}`,
    )
  })

  test('F10-O11: toda chamada sendWhatsAppMessage( em src segue a lista autorizada com origem explícita', () => {
    const internalOnlyFiles = new Set([
      'src/app/api/webhooks/greenn/[slug]/route.ts',
      'src/app/api/webhooks/hotmart/[slug]/route.ts',
      'src/app/api/webhooks/kiwify/[slug]/route.ts',
      'src/app/api/webhooks/zouti/[slug]/route.ts',
      'src/lib/health/service.ts',
    ])
    const seenInternalFiles = new Set<string>()
    let definitionCount = 0
    let cronCallCount = 0
    let outboundCallCount = 0

    for (const filePath of collectSourceFiles(SRC_ROOT)) {
      const rel = toRepoPosix(filePath)
      const source = readFileSync(filePath, 'utf8')
      const calls = extractCallSites(source, 'sendWhatsAppMessage')
      if (calls.length === 0) continue

      if (rel === 'src/lib/whatsapp/index.ts') {
        assert.equal(calls.length, 1, 'src/lib/whatsapp/index.ts deve ter só a definição')
        assert.match(
          calls[0].beforeOnLine,
          /export\s+async\s+function\s+$/,
          'única ocorrência em src/lib/whatsapp/index.ts deve ser a definição exportada',
        )
        definitionCount += 1
        continue
      }

      if (rel === 'src/app/api/cron/route.ts') {
        assert.equal(calls.length, 3, 'src/app/api/cron/route.ts deve ter exatamente 3 chamadas')
        for (const call of calls) {
          assert.equal(
            call.args.length,
            3,
            `chamada no cron não pode passar 4o argumento de origem (padrão automático): ${call.snippet}`,
          )
        }
        cronCallCount += calls.length
        continue
      }

      if (rel === 'src/lib/outbound-send.ts') {
        assert.equal(calls.length, 1, 'src/lib/outbound-send.ts deve ter exatamente 1 chamada')
        assert.equal(
          calls[0].args.length,
          4,
          'src/lib/outbound-send.ts deve passar o 4o argumento com origin',
        )
        assert.ok(
          calls[0].args[3].includes('origin') &&
            calls[0].args[3].includes("'human'") &&
            calls[0].args[3].includes("'automatic'") &&
            !calls[0].args[3].includes("'internal'"),
          `origem inesperada em src/lib/outbound-send.ts: ${calls[0].args[3]}`,
        )
        outboundCallCount += 1
        continue
      }

      if (internalOnlyFiles.has(rel)) {
        assert.equal(calls.length, 1, `${rel} deve ter exatamente 1 chamada interna`)
        assert.equal(
          calls[0].args.length,
          4,
          `${rel} deve passar { origin: 'internal' } como 4o argumento: ${calls[0].snippet}`,
        )
        assert.match(
          calls[0].args[3],
          /^\{\s*origin\s*:\s*['"]internal['"]\s*,?\s*\}$/,
          `${rel} deve usar { origin: 'internal' }: ${calls[0].args[3]}`,
        )
        seenInternalFiles.add(rel)
        continue
      }

      assert.fail(
        `chamada sendWhatsAppMessage( não autorizada em ${rel}: revise a origem e atualize F10-O11`,
      )
    }

    assert.equal(definitionCount, 1, 'definição de sendWhatsAppMessage não encontrada')
    assert.equal(cronCallCount, 3, 'esperadas 3 chamadas em src/app/api/cron/route.ts')
    assert.equal(outboundCallCount, 1, 'esperada 1 chamada em src/lib/outbound-send.ts')
    assert.deepEqual(
      Array.from(seenInternalFiles).sort(),
      Array.from(internalOnlyFiles).sort(),
      'todos os 4 webhooks e health/service.ts precisam usar { origin: "internal" }',
    )

    // Higiene do arquivo novo src/lib/outbound-opt-out-guard.ts: sem travessão, sem flag s, sem log proibido.
    const guardSource = readFileSync(
      path.join(REPO_ROOT, 'src/lib/outbound-opt-out-guard.ts'),
      'utf8',
    )
    assert.equal(guardSource.includes('\u2014'), false, 'outbound-opt-out-guard.ts contém travessão')
    assert.equal(guardSource.includes('\u2013'), false, 'outbound-opt-out-guard.ts contém meia-risca')
    const forbiddenLogCall = `${'console'}.${'log'}(`
    assert.equal(
      guardSource.includes(forbiddenLogCall),
      false,
      'outbound-opt-out-guard.ts não pode chamar log de depuração',
    )
  })

  test('F10-O12: portão 6 do motor compartilha exatamente a mesma hasPhoneOptOut reexportada em enroll.ts', async () => {
    assert.equal(
      enroll.hasPhoneOptOut,
      phoneOptOut.hasPhoneOptOut,
      'enroll.ts deve reexportar a mesma função hasPhoneOptOut de src/lib/phone-opt-out.ts',
    )

    await insertLead({
      companyId: 1,
      phone: TEST_PHONE_13,
      consentStatus: 'opted_out',
    })

    assert.equal(await enroll.hasPhoneOptOut(1, TEST_PHONE_12), true)
    assert.equal(await enroll.hasPhoneOptOut(1, TEST_PHONE_ALT), false)
  })
})
