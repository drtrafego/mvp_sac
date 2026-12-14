// Tela Início: a página raiz escolhe o desenho pela configuração da empresa e, sem escolha (ou com ?detalhes=1),
// segue exatamente no painel completo de sempre. Também confere a página de Configurações.
// Uso: node --experimental-test-module-mocks --import tsx --test --test-concurrency=1 scripts/home-page-wiring.test.tsx
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname } from 'node:path'
import { beforeEach, mock, test } from 'node:test'

const localRequire = createRequire(import.meta.url)
const moduleRuntime = localRequire('node:module')
const compiledRoot = dirname(dirname(localRequire.resolve('next/dist/compiled/server-only/package.json')))
process.env.NODE_PATH = [compiledRoot, process.env.NODE_PATH].filter(Boolean).join(delimiter)
moduleRuntime._initPaths()

type MockModuleFn = (specifier: string, options: { namedExports?: Record<string, unknown>; defaultExport?: unknown }) => void
const mockModule = (mock as unknown as { module: MockModuleFn }).module.bind(mock)
mockModule(localRequire.resolve('server-only'), { namedExports: {} })

const calls: string[] = []
let layout: 'atendimento' | 'vendas' | null = null
let layoutFails = false
const FULL = 'PAINEL_COMPLETO_ALCANCADO'

// Qualquer acesso ao banco fora das duas funções da Tela Início significa que o painel completo começou a rodar.
const dbProxy = new Proxy({}, { get(_t, prop) { calls.push(`db.${String(prop)}`); throw new Error(FULL) } })
mockModule('@/lib/auth', { namedExports: { requireCompany: async () => ({ id: 7, name: 'Empresa 7', slug: 'empresa-7' }) } })
mockModule('@/lib/db', { namedExports: { db: dbProxy } })
mockModule('@/lib/dashboard/home-data', { namedExports: {
  loadHomeLayout: async (_db: unknown, companyId: number) => { calls.push(`loadHomeLayout:${companyId}`); if (layoutFails) throw new Error('coluna home_layout não existe'); return layout },
  loadHomeStart: async (_db: unknown, input: { layout: string; companyId: number; params: unknown }) => { calls.push(`loadHomeStart:${input.layout}:${input.companyId}`); return { layout: input.layout, marker: 'VIEW' } },
} })

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pageModule = require('../src/app/(dashboard)/page') as typeof import('../src/app/(dashboard)/page')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { backToStartHref } = require('../src/lib/dashboard/home-view') as typeof import('../src/lib/dashboard/home-view')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { HomeStart } = require('../src/components/dashboard/home/HomeStart') as typeof import('../src/components/dashboard/home/HomeStart')

const render = (params: Record<string, string> = {}) => pageModule.default({ searchParams: Promise.resolve(params) } as never)
beforeEach(() => { calls.length = 0; layout = null; layoutFails = false })

test('empresa com tela inicial "atendimento" ou "vendas": a página devolve o Início novo, lendo só a própria empresa', async () => {
  for (const choice of ['atendimento', 'vendas'] as const) {
    calls.length = 0
    layout = choice
    const element = await render({ period: '7d' }) as { type: unknown; props: { view: { layout: string } } }
    assert.equal(element.type, HomeStart)
    assert.equal(element.props.view.layout, choice)
    assert.deepEqual(calls, ['loadHomeLayout:7', `loadHomeStart:${choice}:7`], 'nenhuma consulta do painel completo roda')
  }
})

test('sem escolha (nulo): segue para o painel completo de sempre, sem carregar nada do Início novo', async () => {
  layout = null
  await assert.rejects(render(), new RegExp(FULL))
  assert.equal(calls[0], 'loadHomeLayout:7')
  assert.ok(!calls.some(c => c.startsWith('loadHomeStart')))
  assert.ok(calls.some(c => c.startsWith('db.')), 'o painel completo começou a consultar o banco')
})

test('com ?detalhes=1 vai direto ao painel completo, mesmo com Início escolhido (nem lê a escolha)', async () => {
  layout = 'vendas'
  await assert.rejects(render({ detalhes: '1' }), new RegExp(FULL))
  assert.ok(!calls.some(c => c.startsWith('loadHome')))
})

test('falha ao ler a tela inicial: o painel completo de sempre abre (não derruba a página) e o erro fica no log', async () => {
  layoutFails = true
  const logged: unknown[][] = []
  const original = console.error
  console.error = (...args: unknown[]) => { logged.push(args) }
  try {
    await assert.rejects(render(), new RegExp(FULL), 'chegou ao painel completo (que aqui para no banco simulado), não ao erro da leitura')
  } finally { console.error = original }
  assert.ok(!calls.some(c => c.startsWith('loadHomeStart')))
  assert.ok(calls.some(c => c.startsWith('db.')), 'o painel completo começou a consultar o banco')
  assert.equal(logged.length, 1)
  assert.match(String(logged[0]![0]), /tela inicial/)
})

test('painel completo: "Voltar ao Início" só com ?detalhes=1 e leva de volta ao mesmo período; filtros de origem preservam detalhes', () => {
  const source = fs.readFileSync(new URL('../src/app/(dashboard)/page.tsx', import.meta.url), 'utf8')
  assert.match(source, /params\.detalhes === '1' && \(\s*<Link href=\{backToStartHref\(params\)\}[^>]*>\s*← Voltar ao Início/)
  assert.doesNotMatch(source, /<Link href="\/"[^>]*>\s*← Voltar ao Início/)
  assert.match(source, /if \(params\.detalhes === '1'\) q\.set\('detalhes', '1'\)/)
  // o link recebe os parâmetros da própria página: ?period=7d vira /?period=7d, datas viram /?from=..&to=..
  assert.equal(backToStartHref({ detalhes: '1', period: '7d' } as never), '/?period=7d')
  assert.equal(backToStartHref({ detalhes: '1', from: '2026-11-10', to: '2026-11-20' } as never), '/?from=2026-11-10&to=2026-11-20')
})

test('Configurações: o formulário carrega, guarda e envia homeLayout; seção renderizada; barra de salvar fica acima da barra de abas no celular', () => {
  const source = fs.readFileSync(new URL('../src/app/(dashboard)/configuracoes/page.tsx', import.meta.url), 'utf8')
  assert.match(source, /homeLayout: HomeLayout \| null/)
  assert.match(source, /homeLayout: null,\n\}/)
  assert.match(source, /homeLayout: homeLayoutFromRow\(data\.homeLayout\)/)
  assert.match(source, /<HomeLayoutSection value=\{form\.homeLayout\} onChange=\{next => set\('homeLayout', next\)\} \/>/)
  assert.match(source, /const settingsToSave: Partial<SettingsData> = \{ \.\.\.form \}/)
  assert.match(source, /body: JSON\.stringify\(settingsToSave\)/, 'o botão Salvar envia o payload derivado do formulário, com homeLayout')
  // Barra de salvar acima da barra de abas: mesmo deslocamento do editor de automações, abaixo da barra de abas na ordem de camadas.
  const offset = /sticky (bottom-\[calc\(4rem\+env\(safe-area-inset-bottom\)\)\]) z-30[^"]*lg:static/.exec(source)
  assert.ok(offset, 'barra de salvar sticky com deslocamento da barra de abas')
  const saveBar = fs.readFileSync(new URL('../src/components/automations/save-bar.tsx', import.meta.url), 'utf8')
  assert.ok(saveBar.includes(`sticky ${offset[1]} z-30`), 'o editor de automações usa o mesmo deslocamento')
  const tabbar = fs.readFileSync(new URL('../src/components/layout/mobile-tabbar.tsx', import.meta.url), 'utf8')
  assert.match(tabbar, /fixed bottom-0 inset-x-0 z-40 lg:hidden/, 'a barra de abas fica por cima (z-40) e só existe no celular')
  assert.match(tabbar, /flex h-16 items-stretch/, '4rem de altura: o deslocamento da barra de salvar')
  assert.match(source, /lg:static[^"]*lg:p-0/, 'no computador volta a ser a linha de sempre')
  assert.ok(source.indexOf('<HomeLayoutSection') > source.indexOf('<AparenciaSection />'))
})

test('"Ver todos" dos boletos usa filtros que a tela de Leads realmente entende (status em lista, awaiting_contact, from e to)', () => {
  const api = fs.readFileSync(new URL('../src/app/api/leads/route.ts', import.meta.url), 'utf8')
  const screen = fs.readFileSync(new URL('../src/app/(dashboard)/leads/page.tsx', import.meta.url), 'utf8')
  assert.match(api, /parseFilterList\(searchParams\.get\('status'\)\)/)
  assert.match(api, /status === 'awaiting_contact'/)
  assert.match(screen, /initialList\('status'\)/)
  assert.match(screen, /initialList\('event_type'\)/)
  assert.match(screen, /searchParams\.get\('from'\)/)
})
