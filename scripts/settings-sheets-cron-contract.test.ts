// Contrato da Fatia 7: integração do GoogleSheetsSection em /configuracoes
// e agendamento dos crons /api/cron/resolve-ad-attribution e /api/cron/sync-sheets em vercel.json.
// Sem rede, sem banco e sem segredos.
// Uso: node_modules/.bin/tsx --test scripts/settings-sheets-cron-contract.test.ts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, test } from 'node:test'
import { compileFunction } from 'node:vm'
import { isValidElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..')
const SETTINGS_PAGE = 'src/app/(dashboard)/configuracoes/page.tsx'
const SHEETS_SECTION = 'src/components/settings/GoogleSheetsSection.tsx'

interface VercelCronEntry {
  path: string
  schedule: string
}

interface VercelConfig {
  crons?: VercelCronEntry[]
}

const EXISTING_CRONS: ReadonlyArray<VercelCronEntry> = [
  { path: '/api/cron/sync-agents', schedule: '*/10 12-23 * * *' },
  { path: '/api/cron/sync-agents', schedule: '*/10 0-1 * * *' },
  { path: '/api/cron/sync-agents', schedule: '*/30 9-11 * * *' },
  { path: '/api/cron', schedule: '*/10 0-1,9-23 * * *' },
]

const NEW_CRONS: ReadonlyArray<VercelCronEntry> = [
  { path: '/api/cron/resolve-ad-attribution', schedule: '*/10 0-1,9-23 * * *' },
  { path: '/api/cron/sync-sheets', schedule: '*/10 0-1,9-23 * * *' },
  // Fatia 4 (14/12/2026): busca agendada de leads de formulário da Meta.
  { path: '/api/cron/sync-meta-leadforms', schedule: '*/10 0-1,9-23 * * *' },
]

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
}

function loadTestModule<T>(relPath: string, mocks: Record<string, unknown>, fetchMock?: typeof fetch): T {
  const filename = path.join(REPO_ROOT, relPath)
  const localRequire = createRequire(filename)
  const { outputText } = ts.transpileModule(readRepoFile(relPath), {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  })
  const exports = {}
  const run = compileFunction(outputText, ['exports', 'require', 'fetch', 'process'], { filename })
  run(exports, (id: string) => Object.hasOwn(mocks, id) ? mocks[id] : localRequire(id), fetchMock, { env: {} })
  return exports as T
}

function countSheetsSections(node: unknown, section: () => null): number {
  if (Array.isArray(node)) {
    return node.reduce<number>((count, child) => count + countSheetsSections(child, section), 0)
  }
  if (!isValidElement<{ children?: unknown }>(node)) return 0
  if (node.type === section) return 1
  return countSheetsSections(node.props.children, section)
}

function findSettingsSave(node: unknown): (() => Promise<void>) | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const save = findSettingsSave(child)
      if (save) return save
    }
  }
  if (!isValidElement<{ children?: unknown; onClick?: () => Promise<void> }>(node)) return
  const { onClick, children } = node.props
  if (Array.isArray(children) && children.includes('Salvar Configurações')) return onClick
  return findSettingsSave(children)
}

test('o PUT da tela envia só os campos Meta de formulários que mudaram desde o carregamento', async () => {
  const state: unknown[] = []
  const effects: Array<() => Promise<void>> = []
  const requests: Array<Record<string, unknown>> = []
  let stateIndex = 0
  const loaded = { metaLeadsEnabled: true, metaLeadsPageId: '123', metaLeadsPageAccessToken: '****2468' }
  const { default: ConfiguracoesPage } = loadTestModule<typeof import('../src/app/(dashboard)/configuracoes/page')>(SETTINGS_PAGE, {
    react: {
      useState(initial: unknown) {
        const index = stateIndex++
        if (!(index in state)) state[index] = initial
        return [state[index], (value: unknown) => { state[index] = value }]
      },
      useEffect: (effect: () => Promise<void>) => { effects.push(effect) },
      useCallback: (callback: unknown) => callback,
    },
    'next/navigation': { useRouter: () => ({}) },
    '@/components/settings/GoogleSheetsSection': { GoogleSheetsSection: () => null },
  }, async (url, init) => {
    assert.equal(url, '/api/settings')
    if (init?.method !== 'PUT') return Response.json({ ...loaded, canManageIntegrations: true })
    requests.push(JSON.parse(String(init.body)))
    // Evita que este ensaio de payload altere a referência carregada.
    return Response.json({ error: 'Resposta sintética' }, { status: 400 })
  })
  const render = () => {
    stateIndex = 0
    return ConfiguracoesPage()
  }
  render()
  await effects[0]()
  const metaPayload = (request: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(request).filter(([key]) => key in loaded))
  const edits = [{}, { metaLeadsEnabled: false }, { metaLeadsPageId: '' }, { metaLeadsPageAccessToken: 'novo-token' }]
  for (const edit of edits) {
    state[0] = { ...(state[0] as object), ...loaded, ...edit }
    const save = findSettingsSave(render())
    assert.ok(save)
    await save()
  }
  assert.deepEqual(requests.map(metaPayload), edits)
  assert.deepEqual(requests.map(request => request.homeLayout), [null, null, null, null])
})

function cronPathToRouteFile(cronPath: string): string {
  assert.ok(
    cronPath === '/api/cron' || cronPath.startsWith('/api/cron/'),
    `Path de cron inesperado fora de /api/cron: ${cronPath}`,
  )
  const suffix = cronPath === '/api/cron' ? '' : cronPath.slice('/api/cron/'.length)
  return suffix
    ? path.join(REPO_ROOT, 'src/app/api/cron', suffix, 'route.ts')
    : path.join(REPO_ROOT, 'src/app/api/cron/route.ts')
}

describe('Fatia 7 — Contrato de crons em vercel.json', () => {
  test('vercel.json é JSON válido, preserva os 4 crons existentes e agenda os 2 novos na política de 10 minutos', () => {
    const raw = readRepoFile('vercel.json')
    let parsed: VercelConfig = {}
    assert.doesNotThrow(() => {
      parsed = JSON.parse(raw) as VercelConfig
    }, 'vercel.json precisa ser JSON válido')

    assert.ok(Array.isArray(parsed.crons), 'vercel.json precisa conter um array "crons"')
    const crons: VercelCronEntry[] = parsed.crons

    for (const expected of EXISTING_CRONS) {
      const found = crons.some(
        entry => entry.path === expected.path && entry.schedule === expected.schedule,
      )
      assert.ok(
        found,
        `Cron existente precisa ser preservado intacto: ${expected.path} (${expected.schedule})`,
      )
    }

    for (const expected of NEW_CRONS) {
      const matches = crons.filter(
        entry => entry.path === expected.path && entry.schedule === expected.schedule,
      )
      assert.equal(
        matches.length,
        1,
        `Cron novo precisa aparecer exatamente uma vez com a política */10 0-1,9-23 * * *: ${expected.path}`,
      )
    }

    assert.equal(
      crons.length,
      EXISTING_CRONS.length + NEW_CRONS.length,
      `vercel.json deve ter exatamente ${EXISTING_CRONS.length + NEW_CRONS.length} entradas de cron`,
    )
  })

  test('cada path agendado em vercel.json possui route.ts correspondente em src/app/api/cron exportando GET', () => {
    const parsed = JSON.parse(readRepoFile('vercel.json')) as VercelConfig
    const crons = parsed.crons ?? []
    assert.ok(crons.length >= EXISTING_CRONS.length + NEW_CRONS.length)

    const uniquePaths = Array.from(new Set(crons.map(entry => entry.path)))
    for (const cronPath of uniquePaths) {
      const routeFile = cronPathToRouteFile(cronPath)
      assert.ok(
        fs.existsSync(routeFile),
        `Rota correspondente ao cron ${cronPath} não encontrada em ${path.relative(REPO_ROOT, routeFile)}`,
      )
      const routeSource = fs.readFileSync(routeFile, 'utf8')
      assert.match(
        routeSource,
        /export\s+(?:async\s+)?function\s+GET\s*\(/,
        `A rota ${path.relative(REPO_ROOT, routeFile)} precisa exportar handler GET para o Vercel Cron`,
      )
    }
  })
})

describe('Fatia 7 — Contrato de integração do GoogleSheetsSection em /configuracoes', () => {
  test('src/app/(dashboard)/configuracoes/page.tsx importa e renderiza GoogleSheetsSection com carregamento próprio', () => {
    const pageSource = readRepoFile(SETTINGS_PAGE)

    assert.match(
      pageSource,
      /import\s*\{\s*GoogleSheetsSection\s*\}\s*from\s*['"]@\/components\/settings\/GoogleSheetsSection['"]/,
      'configuracoes/page.tsx precisa importar GoogleSheetsSection de @/components/settings/GoogleSheetsSection',
    )

    assert.match(
      pageSource,
      /<GoogleSheetsSection\s+companyId=\{sheetsCompanyId\}\s*\/>/,
      'configuracoes/page.tsx precisa renderizar GoogleSheetsSection com a empresa carregada',
    )

    // Renderizado dentro da aba Geral, na área de integrações de tráfego/captação (após Google Analytics 4).
    const generalTabStart = pageSource.indexOf("activeSettingsTab === 'saude'")
    const ga4Index = pageSource.indexOf('Google Analytics 4')
    const sheetsRenderIndex = pageSource.indexOf('<GoogleSheetsSection ')
    assert.ok(generalTabStart !== -1, 'aba Geral precisa existir em configuracoes/page.tsx')
    assert.ok(ga4Index > generalTabStart, 'seção Google Analytics 4 precisa estar dentro da aba Geral')
    assert.ok(
      sheetsRenderIndex > ga4Index,
      'GoogleSheetsSection precisa ser renderizado na aba Geral após Google Analytics 4',
    )

    // Carregamento próprio: a página principal não bloqueia loadSettings com fetch de /api/settings/sheets.
    assert.doesNotMatch(
      pageSource,
      /fetch\s*\(\s*['"`][^'"`]*\/api\/settings\/sheets/,
      'configuracoes/page.tsx não deve buscar /api/settings/sheets diretamente; o carregamento pertence a GoogleSheetsSection',
    )

    // Escopo da Fatia 7 sem Fatia 4: não introduz campos de Meta Lead Ads nem webhook meta-leadgen.
    assert.equal(pageSource.includes('metaPageAccessToken'), false)
    assert.equal(pageSource.includes('metaLeadgenVerifyToken'), false)
    assert.equal(pageSource.includes('/api/webhooks/meta-leadgen'), false)
  })

  for (const role of ['admin', 'platform_admin', 'membro'] as const) {
    test(`/configuracoes respeita a permissão da empresa para Planilhas Google (${role})`, async () => {
      const company = { id: 1, slug: 'empresa-teste' }
      const { GET } = loadTestModule<typeof import('../src/app/api/settings/route')>('src/app/api/settings/route.ts', {
        '@/lib/auth': {
          requireCompany: async () => company,
          getCurrentUser: async () => ({ isAdmin: role === 'platform_admin' }),
          getCompanyAccess: async () => ({ company, role }),
        },
        '@/lib/db': { db: { select: () => ({ from: () => ({ where: async () => [] }) }) } },
        '@/lib/sac-access': {},
      })

      const state: unknown[] = []
      const effects: Array<() => void> = []
      const settingsLoads: Promise<unknown>[] = []
      let stateIndex = 0
      const GoogleSheetsSection = () => null
      const { default: ConfiguracoesPage } = loadTestModule<typeof import('../src/app/(dashboard)/configuracoes/page')>(SETTINGS_PAGE, {
        react: {
          useState(initial: unknown) {
            const index = stateIndex++
            if (!(index in state)) state[index] = initial
            return [state[index], (value: unknown) => { state[index] = typeof value === 'function' ? value(state[index]) : value }]
          },
          useEffect: (effect: () => void) => { effects.push(effect) },
          useCallback: (callback: () => Promise<unknown>) => () => {
            const pending = callback()
            settingsLoads.push(pending)
            return pending
          },
        },
        'next/navigation': { useRouter: () => ({}) },
        '@/components/settings/GoogleSheetsSection': { GoogleSheetsSection },
      }, async url => {
        assert.equal(url, '/api/settings')
        return GET()
      })

      const settings = await GET()
      assert.equal((await settings.json()).webhookUrlToken, null)
      const render = () => {
        stateIndex = 0
        return countSheetsSections(ConfiguracoesPage(), GoogleSheetsSection)
      }

      const beforeLoad = render()
      effects.forEach(effect => effect())
      await Promise.all(settingsLoads)
      assert.equal(render(), role === 'membro' ? 0 : 1, 'após carregar a permissão')
      assert.equal(beforeLoad, 0, 'enquanto a permissão ainda não chegou')
    })
  }

  test('GoogleSheetsSection carrega /api/settings/sheets por conta própria e a rota exige role admin', () => {
    const componentSource = readRepoFile(SHEETS_SECTION)
    assert.match(componentSource, /export\s+function\s+GoogleSheetsSection\s*\(/)
    assert.match(componentSource, /fetch\(['"]\/api\/settings\/sheets['"]/)

    const sheetsRouteSource = readRepoFile('src/app/api/settings/sheets/route.ts')
    assert.match(sheetsRouteSource, /requireCompanyRole\(['"]admin['"]\)/)
  })

  test('GoogleSheetsSection reserva cadastro, teste e remoção para a plataforma', async () => {
    for (const canManageLinks of [false, true]) {
      const state: unknown[] = []
      let stateIndex = 0
      let load!: () => Promise<void>
      let companyId = 1
      const { GoogleSheetsSection } = loadTestModule<typeof import('../src/components/settings/GoogleSheetsSection')>(SHEETS_SECTION, {
        react: {
          useState(initial: unknown) {
            const index = stateIndex++
            if (!(index in state)) state[index] = initial
            return [state[index], (value: unknown) => { state[index] = value }]
          },
          useEffect: () => {},
          useCallback: (callback: () => Promise<void>) => { load = callback; return callback },
        },
      }, async url => {
        assert.equal(url, '/api/settings/sheets')
        return Response.json({
          companyId,
          canManageLinks,
          configured: true,
          integrations: [{ id: 1, spreadsheetId: 'id-ficticio', title: 'Planilha própria', isActive: true }],
        })
      })

      const render = () => {
        stateIndex = 0
        return renderToStaticMarkup(GoogleSheetsSection({ companyId: 1 }))
      }
      assert.doesNotMatch(render(), /<form/)
      await load()
      const html = render()
      assert.match(html, /Planilha própria/)
      assert.match(html, /Sincronizar agora/)
      assert.match(html, /Pausar planilha/)
      for (const pattern of [/<form/, /Testar conexão/, /Remover planilha/]) {
        if (canManageLinks) assert.match(html, pattern)
        else assert.doesNotMatch(html, pattern)
      }
      const requestLink = /Pedir ao administrador da plataforma para vincular a planilha/
      if (canManageLinks) assert.doesNotMatch(html, requestLink)
      else assert.match(html, requestLink)

      companyId = 2
      await load()
      const stale = render()
      assert.match(stale, /A empresa selecionada mudou\. Recarregue a página e tente de novo\./)
      assert.doesNotMatch(stale, /<form|Testar conexão|Remover planilha/)
    }
  })
})
