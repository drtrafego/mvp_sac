import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
}

describe('Contrato estático de isolamento e segurança das rotas do histórico', () => {
  const routes = [
    'src/app/api/automacoes/[id]/historico/route.ts',
    'src/app/api/automacoes/contadores/route.ts',
  ]

  test('ambas as rotas exigem requireCompanyRole, usam company.id, jsonNoStore e automationErrorResponse', () => {
    for (const relPath of routes) {
      const source = readRepoFile(relPath)

      assert.match(source, /export const dynamic = 'force-dynamic'/, `Falta force-dynamic em ${relPath}`)
      assert.match(source, /requireCompanyRole\('membro'\)/, `Falta requireCompanyRole('membro') em ${relPath}`)
      assert.match(source, /company\.id/, `Falta uso de company.id em ${relPath}`)
      assert.match(source, /jsonNoStore\(/, `Falta jsonNoStore em ${relPath}`)
      assert.match(source, /automationErrorResponse\(/, `Falta automationErrorResponse em ${relPath}`)

      // Apenas leitura GET: nunca exportar verbos de escrita.
      assert.match(source, /export async function GET\(/, `Falta handler GET em ${relPath}`)
      assert.doesNotMatch(
        source,
        /export async function (POST|PUT|PATCH|DELETE)\(/,
        `Verbo de escrita proibido em ${relPath}`,
      )

      // Empresa nunca vem de query string, corpo, cabeçalho ou params.
      assert.doesNotMatch(
        source,
        /searchParams\.get\(['"]company|companyId['"]\)|headers\.get\(['"]x-company|request\.json\(/i,
        `Leitura insegura de empresa em ${relPath}`,
      )
      assert.doesNotMatch(source, /[\u2014\u2013]/, `Travessão encontrado em ${relPath}`)
    }
  })

  test('repositório do histórico é somente leitura, filtra company_id nas junções e não seleciona colunas sensíveis', () => {
    const repoSource = readRepoFile('src/lib/automations/history-repository.ts')

    assert.match(repoSource, /^import 'server-only'/, 'history-repository.ts precisa de server-only')
    assert.doesNotMatch(
      repoSource,
      /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE\s+|CREATE\s+(TABLE|INDEX))\b/i,
      'history-repository.ts não pode executar escrita no banco',
    )

    // Filtro de empresa repetido em todas as junções (defesa em profundidade).
    assert.match(repoSource, /JOIN automation_rules r ON r\.id = j\.automation_rule_id AND r\.company_id =/)
    assert.match(repoSource, /LEFT JOIN automation_enrollments e ON e\.id = j\.automation_enrollment_id AND e\.company_id =/)
    assert.match(repoSource, /LEFT JOIN recovery_leads l ON l\.id = j\.lead_id AND l\.company_id =/)

    // Nenhuma coluna sensível nem texto bruto de erro selecionado.
    const forbiddenSqlTokens = [
      'email',
      'cpf_cnpj',
      'boleto_',
      'pix_code',
      'pix_',
      'checkout_url',
      'transaction_id',
      'product_id',
      'external_wamid',
      'template_snapshot',
    ]
    for (const token of forbiddenSqlTokens) {
      assert.equal(
        repoSource.includes(token),
        false,
        `Token sensível encontrado em history-repository.ts: ${token}`,
      )
    }
    assert.doesNotMatch(
      repoSource,
      /(?:^|[\s,])j\.error\s*(?:,|\bAS\b|\bFROM\b)/i,
      'Coluna j.error bruta não pode ser selecionada em history-repository.ts',
    )

    assert.doesNotMatch(repoSource, /[\u2014\u2013]/, 'Travessão encontrado em history-repository.ts')
  })
})
