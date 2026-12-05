// Testes estáticos de isolamento e segurança da API de eventos (API-I1 a API-I5).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FORBIDDEN_CONSOLE_LOG = 'console' + '.log'

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
}

function repoFileExists(relPath: string): boolean {
  return fs.existsSync(path.join(REPO_ROOT, relPath))
}

describe('Isolamento estático da API de eventos (API-I1 a API-I5)', () => {
  test('API-I1: rota de administração exige admin em GET/POST/DELETE, usa só sessão e nunca lê corpo', () => {
    const source = readRepoFile('src/app/api/automacoes/api-eventos/route.ts')

    assert.match(source, /export const dynamic = 'force-dynamic'/)
    assert.match(source, /jsonNoStore\(/)
    assert.match(source, /automationErrorResponse\(/)
    assert.ok(source.includes('GERACAO_EM_ANDAMENTO'))
    assert.ok(source.includes('isUniqueViolation'))

    const verbs = ['GET', 'POST', 'DELETE'] as const
    for (let idx = 0; idx < verbs.length; idx++) {
      const verb = verbs[idx]
      const start = source.indexOf(`export async function ${verb}(`)
      assert.notEqual(start, -1, `verbo ${verb} ausente na rota de administração`)
      const nextVerb = verbs[idx + 1]
      const end = nextVerb ? source.indexOf(`export async function ${nextVerb}(`) : source.length
      const slice = source.slice(start, end)
      assert.match(
        slice,
        /requireCompanyRole\('admin'\)/,
        `${verb} precisa exigir requireCompanyRole('admin')`,
      )
      assert.match(slice, /company\.id/, `${verb} precisa usar company.id da sessão`)
    }

    assert.doesNotMatch(source, /searchParams|request\.json\(|req\.json\(|headers\.get\(/i)
    assert.equal(source.includes(FORBIDDEN_CONSOLE_LOG), false)
  })

  test('API-I2: rota pública só exporta POST, não consulta companies antes de autenticar e não usa token em query', () => {
    const source = readRepoFile('src/app/api/webhooks/eventos/[slug]/route.ts')

    assert.match(source, /export const dynamic = 'force-dynamic'/)
    assert.match(source, /jsonNoStore\(/)
    assert.match(source, /export async function POST\(/)
    assert.doesNotMatch(source, /export async function (GET|PUT|PATCH|DELETE)\(/)

    assert.equal(source.includes('checkWebhookToken'), false)
    assert.equal(source.includes('authenticateAgentRequest'), false)
    assert.equal(source.includes('maskedHeaders'), false)
    assert.equal(source.includes("searchParams.get('token')"), false)
    assert.equal(source.includes('searchParams'), false)
    assert.equal(source.includes('eq(companies.slug'), false)
    assert.doesNotMatch(source, /FROM\s+companies\s+WHERE/i)

    assert.equal(source.includes(FORBIDDEN_CONSOLE_LOG), false)
    assert.equal(source.includes('console' + '.info'), false)
    assert.equal(source.includes('console' + '.warn'), false)
    assert.equal(source.includes('console' + '.debug'), false)

    assert.ok(source.includes('parseBearerToken'))
    assert.ok(source.includes('authenticateApiEventToken'))
  })

  test('API-I3: repository.ts filtra por company_id em todas as consultas e nenhum SELECT devolve token_hash', () => {
    const source = readRepoFile('src/lib/automations/api-events/repository.ts')

    // UPDATE de autenticação junta companies por c.id = t.company_id
    assert.match(source, /c\.id\s*=\s*t\.company_id/)
    assert.match(source, /c\.slug\s*=\s*\$\{slug\}::text/)

    // getApiEventTokenStatus não seleciona tokenHash
    const statusStart = source.indexOf('export async function getApiEventTokenStatus(')
    const rotateStart = source.indexOf('export async function rotateApiEventToken(')
    assert.ok(statusStart !== -1 && rotateStart > statusStart)
    const statusSlice = source.slice(statusStart, rotateStart)
    assert.equal(statusSlice.includes('tokenHash'), false)
    assert.equal(statusSlice.includes('token_hash'), false)
    assert.ok(statusSlice.includes('companyId'))

    // rotate, revoke, findApiLead, markApiLeadsConverted filtram por companyId/company_id
    for (const fnName of [
      'rotateApiEventToken',
      'revokeApiEventToken',
      'findApiLead',
      'markApiLeadsConverted',
    ]) {
      const fnStart = source.indexOf(`export async function ${fnName}(`)
      assert.notEqual(fnStart, -1, `função ${fnName} ausente em repository.ts`)
      const nextExport = source.indexOf('\nexport ', fnStart + 1)
      const fnSlice = source.slice(fnStart, nextExport === -1 ? source.length : nextExport)
      assert.match(fnSlice, /companyId|company_id/, `${fnName} precisa filtrar por company_id`)
    }
  })

  test('API-I4: arquivos novos sem log de depuração, sem travessão e sem regex com flag s', () => {
    const newFiles = [
      'drizzle/0053_automation_event_tokens.sql',
      'src/lib/automations/api-events/constants.ts',
      'src/lib/automations/api-events/fields.ts',
      'src/lib/automations/api-events/contract.ts',
      'src/lib/automations/api-events/token.ts',
      'src/lib/automations/api-events/map-lead.ts',
      'src/lib/automations/api-events/repository.ts',
      'src/lib/automations/api-events/process-event.ts',
      'src/app/api/webhooks/eventos/[slug]/route.ts',
      'src/app/api/automacoes/api-eventos/route.ts',
    ]

    const regexDotAllLiteral =
      /(?:^|[\s=(,:!\[{;])\/(?:\\.|[^/\r\n])+\/[dgimuvy]*s[dgimuvy]*(?![A-Za-z0-9_$/])/

    for (const relPath of newFiles) {
      const source = readRepoFile(relPath)
      assert.equal(
        source.includes(FORBIDDEN_CONSOLE_LOG),
        false,
        `${relPath} não pode conter ${FORBIDDEN_CONSOLE_LOG}`,
      )
      assert.equal(source.includes('\u2014'), false, `${relPath} contém U+2014`)
      assert.equal(source.includes('\u2013'), false, `${relPath} contém U+2013`)
      assert.equal(
        regexDotAllLiteral.test(source),
        false,
        `${relPath} contém regex literal com flag s`,
      )
    }
  })

  test('API-I5: arquivos de interface do Pedaço 2 sem storage, cookie ou console.*', t => {
    const uiFiles = [
      'src/app/(dashboard)/automacoes/api/page.tsx',
      'src/components/automations/event-api-docs.ts',
      'src/components/automations/use-event-api-token.ts',
      'src/components/automations/event-api-panel.tsx',
    ]

    const missing = uiFiles.filter(relPath => !repoFileExists(relPath))
    if (missing.length > 0) {
      t.skip(`Pedaço 2 ainda não entregue (ausentes: ${missing.join(', ')})`)
      return
    }

    for (const relPath of uiFiles) {
      const source = readRepoFile(relPath)
      assert.equal(source.includes('localStorage'), false, `${relPath} não pode usar localStorage`)
      assert.equal(
        source.includes('sessionStorage'),
        false,
        `${relPath} não pode usar sessionStorage`,
      )
      assert.equal(
        source.includes('document.cookie'),
        false,
        `${relPath} não pode usar document.cookie`,
      )
      assert.doesNotMatch(source, /\bconsole\./, `${relPath} não pode chamar console.*`)
      assert.equal(source.includes('\u2014'), false, `${relPath} contém U+2014`)
      assert.equal(source.includes('\u2013'), false, `${relPath} contém U+2013`)
    }
  })
})
