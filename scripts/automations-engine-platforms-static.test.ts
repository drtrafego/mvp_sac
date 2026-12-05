// Checagens estáticas de isolamento e higiene da fatia 7 (seção G.6: STA-1 a STA-4).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(REPO_ROOT, relativePath), 'utf8')
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let pos = 0
  while (true) {
    const found = haystack.indexOf(needle, pos)
    if (found === -1) break
    count += 1
    pos = found + needle.length
  }
  return count
}

describe('Isolamento e verificações estáticas multiplataforma (STA-1 a STA-4)', () => {
  test('STA-1: rotas Kiwify, Greenn e Zouti importam platform-engine uma vez, usam isNull no cancelamento legado e Greenn preserva linha do skipped intacta', () => {
    const routes = [
      'src/app/api/webhooks/kiwify/[slug]/route.ts',
      'src/app/api/webhooks/greenn/[slug]/route.ts',
      'src/app/api/webhooks/zouti/[slug]/route.ts',
    ]

    for (const routePath of routes) {
      const source = readRepoFile(routePath)
      assert.equal(
        countOccurrences(source, 'platform-engine'),
        1,
        `${routePath} deve referenciar 'platform-engine' exatamente uma vez`,
      )
      assert.ok(
        source.includes('isNull(messageJobs.automationEnrollmentId)'),
        `${routePath} deve proteger jobs do motor com isNull(messageJobs.automationEnrollmentId) no cancelamento legado`,
      )
    }

    const greennSource = readRepoFile('src/app/api/webhooks/greenn/[slug]/route.ts')
    assert.ok(
      greennSource.includes('if (!mappedType) return NextResponse.json({ ok: true, skipped: true })'),
      'a linha de retorno skipped da Greenn deve permanecer intacta',
    )
  })

  test('STA-2: platform-engine.ts nunca passa erro cru para console.error (sempre safeErrorSummary)', () => {
    const source = readRepoFile('src/lib/automations/platform-engine.ts')
    let idx = 0
    let consoleErrorCount = 0
    while (true) {
      const start = source.indexOf('console.error(', idx)
      if (start === -1) break
      consoleErrorCount += 1
      const end = source.indexOf('})', start)
      assert.notEqual(end, -1, 'bloco console.error esperado com objeto de contexto')
      const callSnippet = source.slice(start, end + 2)

      assert.ok(
        callSnippet.includes('safeErrorSummary('),
        `console.error deve resumir erro com safeErrorSummary: ${callSnippet}`,
      )
      assert.equal(
        /error\s*:\s*error\b/.test(callSnippet),
        false,
        `console.error não pode logar objeto error cru: ${callSnippet}`,
      )
      assert.equal(
        /,\s*error\s*\)/.test(callSnippet),
        false,
        `console.error não pode receber argumento error cru: ${callSnippet}`,
      )
      idx = end + 2
    }
    assert.ok(consoleErrorCount >= 2, 'platform-engine.ts deve ter logs seguros nos blocos catch')
  })

  test('STA-3: arquivos novos de src/ sem travessão (U+2014/U+2013), sem regex com flag s e sem dangerouslySetInnerHTML', () => {
    const newSrcFiles = [
      'src/lib/automations/platform-events.ts',
      'src/lib/automations/platform-engine.ts',
    ]

    // Detecta literal de regex com flag 's' (ex.: /.../s ou /.../gis) ou new RegExp(..., '...s...')
    const regexDotAllLiteral = /(?:^|[\s=(,:!\[{;])\/(?:\\.|[^/\r\n])+\/[dgimuvy]*s[dgimuvy]*(?![A-Za-z0-9_$/])/
    const newRegExpDotAll = /new\s+RegExp\([^)]*,\s*['"][^'"]*s[^'"]*['"]\s*\)/

    for (const filePath of newSrcFiles) {
      const source = readRepoFile(filePath)
      assert.equal(source.includes('\u2014'), false, `${filePath} contém travessão U+2014`)
      assert.equal(source.includes('\u2013'), false, `${filePath} contém meia-risca U+2013`)
      assert.equal(
        regexDotAllLiteral.test(source),
        false,
        `${filePath} contém regex literal com flag s`,
      )
      assert.equal(
        newRegExpDotAll.test(source),
        false,
        `${filePath} contém new RegExp com flag s`,
      )
      assert.equal(
        source.includes('dangerouslySetInnerHTML'),
        false,
        `${filePath} não pode usar dangerouslySetInnerHTML`,
      )
    }
  })

  test('STA-4: enroll.ts sem literal hotmart fora do wrapper enrollFromHotmartEvent e das funções Hotmart', () => {
    const source = readRepoFile('src/lib/automations/enroll.ts')
    const enrollFnStart = source.indexOf('export async function enrollFromPlatformEvent(')
    const wrapperStart = source.indexOf('export async function enrollFromHotmartEvent(')
    const cancelFnStart = source.indexOf('export async function cancelEnrollmentsOnStop(')
    const hotmartEntryStart = source.indexOf('export async function runAutomationEngineForHotmart(')

    assert.notEqual(enrollFnStart, -1, 'enrollFromPlatformEvent deve existir em enroll.ts')
    assert.notEqual(wrapperStart, -1, 'enrollFromHotmartEvent wrapper deve existir em enroll.ts')
    assert.notEqual(cancelFnStart, -1, 'cancelEnrollmentsOnStop deve existir em enroll.ts')
    assert.notEqual(hotmartEntryStart, -1, 'runAutomationEngineForHotmart deve existir em enroll.ts')
    assert.ok(enrollFnStart < wrapperStart && wrapperStart < cancelFnStart && cancelFnStart < hotmartEntryStart)

    const enrollBody = source.slice(enrollFnStart, wrapperStart)
    const cancelBody = source.slice(cancelFnStart, hotmartEntryStart)

    assert.equal(
      enrollBody.includes("'hotmart'"),
      false,
      "enrollFromPlatformEvent não pode conter o literal 'hotmart'",
    )
    assert.equal(
      cancelBody.includes("'hotmart'"),
      false,
      "cancelEnrollmentsOnStop não pode conter o literal 'hotmart'",
    )
  })
})
