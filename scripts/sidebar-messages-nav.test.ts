import assert from 'node:assert/strict'
import test from 'node:test'

// tsx loads this client component as CommonJS in the Node test runner.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sidebar = require('../src/components/layout/sidebar') as typeof import('../src/components/layout/sidebar')

type NavItem = { label: string; href: string }

const sections: Array<[string, readonly NavItem[], string]> = [
  ['API Oficial', sidebar.apiOficialNav, '/inbox?channel=whatsapp'],
  ['Hotmart', sidebar.hotmartNav, '/inbox?source=hotmart'],
  ['Kiwify', sidebar.kiwifyNav, '/inbox?source=kiwify'],
  ['Greenn', sidebar.greennNav, '/inbox?source=greenn'],
  ['Zouti', sidebar.zoutiNav, '/inbox?source=zouti'],
  ['Instagram', sidebar.instagramNav, '/instagram'],
  ['E-mail', sidebar.emailNav, '/inbox?channel=email'],
  ['Mineração', sidebar.mineracaoNav, '/inbox?channel=mineracao'],
]

test('cada setor de canal tem Mensagens com filtro próprio', () => {
  const hrefs = sections.map(([, items, expectedHref]) => {
    const messages = items.filter(item => item.label === 'Mensagens')
    assert.equal(messages.length, 1, 'cada setor deve ter exatamente uma entrada Mensagens')
    assert.equal(messages[0].href, expectedHref)
    return messages[0].href
  })

  assert.equal(new Set(hrefs).size, hrefs.length, 'setores não podem apontar todos para o mesmo filtro')
})

test('a navegação existente do SAC continua preservada', () => {
  assert.deepEqual(
    sidebar.apiOficialNav.slice(1).map(item => item.label),
    ['Mensagens aprovadas', 'Campanhas ativas', 'Follow-up'],
  )
  assert.ok(sidebar.kiwifyNav.some(item => item.label === 'Carrinho Kiwify'))
  assert.ok(sidebar.instagramNav.some(item => item.label === 'Conversas Direct'))
  assert.ok(sidebar.mineracaoNav.some(item => item.label === 'CRM Prospecção'))
  assert.equal(sidebar.emailNav.length, 1)
})

test('setor sem capacidade operacional não expõe nem Mensagens nem inbox', () => {
  for (const items of [sidebar.hotmartNav, sidebar.greennNav, sidebar.zoutiNav, sidebar.mineracaoNav]) {
    assert.deepEqual(sidebar.getVisibleChannelNavItems(items, false), [])
    assert.deepEqual(sidebar.getVisibleChannelNavItems(items, true), [...items])
  }
})

// Ordens do Gastão (16/11 e 04/12/2026, SAC E): ordem fixa; o disparo em massa é só um log e vive em Mais, num único atalho.
// Analytics (18/12/2026): item novo do SaaS CRM, atrás da chave showAnalyticsCrm — só aparece quando o modo está ligado (ver sidebar-visibility-consistency.test.ts).
test('menu principal vendável tem a ordem e os rótulos aprovados', () => {
  assert.deepEqual(sidebar.atendimentoNav.map(({ label, href }) => ({ label, href })), [
    { label: 'Início', href: '/' },
    { label: 'Conversas', href: '/inbox' },
    { label: 'CRM', href: '/pipeline' },
    { label: 'Leads', href: '/leads' },
    { label: 'Analytics', href: '/crm-analytics' },
    { label: 'Calendário', href: '/calendario' },
    { label: 'Automações de venda', href: '/automacoes' },
    { label: 'Agente', href: '/agente' },
    { label: 'Configuração', href: '/configuracoes' },
  ])
  const allItems = [...sidebar.atendimentoNav, ...sidebar.maisNav, ...sections.flatMap(([, items]) => items)]
  assert.equal(allItems.filter(item => item.href === '/disparo-em-massa').length, 1)
  for (const item of allItems) {
    assert.doesNotMatch(item.href, /^\/(analytics-vendas|recuperador-admin|origens|operacao|canais)(?:\?|$)/)
    assert.notEqual(item.label, 'Leads Recentes')
  }
  assert.deepEqual(sidebar.maisNav.map(({ label, href }) => ({ label, href })), [
    { label: 'Documentação API', href: '/api-docs' },
    { label: 'Webhooks Log', href: '/webhooks-log' },
    { label: 'Disparo em massa', href: '/disparo-em-massa' },
    { label: 'Biblioteca', href: '/biblioteca' },
    { label: 'Aprenda a Usar', href: '/aprenda-a-usar' },
  ])
})

test('atalhos de origens saem, mas canais e rotas continuam preservados', async () => {
  assert.deepEqual(sidebar.instagramNav.map(item => item.href), [
    '/instagram', '/comentarios-instagram', '/instagram', '/leads?source=instagram',
  ])
  assert.deepEqual(sidebar.mineracaoNav.map(item => item.href), [
    '/inbox?channel=mineracao', '/leads?source=mineracao', '/pipeline?source=mineracao',
  ])
  const { access } = await import('node:fs/promises')
  for (const route of ['operacao', 'origens', 'canais', 'analytics-vendas', 'recuperador-admin']) {
    await access(new URL(`../src/app/(dashboard)/${route}/page.tsx`, import.meta.url))
  }
  for (const [platform, items] of [
    ['hotmart', sidebar.hotmartNav], ['kiwify', sidebar.kiwifyNav],
    ['greenn', sidebar.greennNav], ['zouti', sidebar.zoutiNav],
  ] as const) {
    assert.deepEqual(items.map(item => item.href), [
      `/inbox?source=${platform}`, `/carrinho?platform=${platform}`, `/boleto?platform=${platform}`,
      `/pix?platform=${platform}`, `/cartao-recusado?platform=${platform}`, `/compra-aprovada?platform=${platform}`,
    ])
  }
})
