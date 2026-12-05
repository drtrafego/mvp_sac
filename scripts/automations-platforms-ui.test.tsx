// Testes de interface e exemplo por plataforma da fatia 7 (seções F, G.7 e EX-1).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DEFAULT_AVAILABILITY_SCHEDULE } from '../src/lib/agenda-schedule'
import {
  AUTOMATION_TRIGGERS,
  type AutomationPlatform,
  type AutomationTrigger,
} from '../src/lib/automations/catalog'
import {
  EXAMPLE_TRANSACTION_ID_BY_PLATFORM,
  PLATFORM_EXAMPLE_GAPS,
  buildExampleLead,
} from '../src/lib/automations/example-lead'
import { renderAutomationStep } from '../src/lib/automations/render'
import type { FlowSave, Step } from '../src/lib/automations/schemas'
import { simulateActivation } from '../src/lib/automations/simulation'
import {
  AUTOMATION_LIST_EMPTY_EXAMPLE,
  AutomationListEmptyState,
} from '../src/components/automations/automation-list'
import {
  NEW_AUTOMATION_NAME_PLACEHOLDER,
  NewAutomationDialogBody,
} from '../src/components/automations/new-automation-dialog'
import { ProductTable } from '../src/components/automations/product-table'
import {
  TRIGGER_NAME_PLACEHOLDER,
  TriggerPanel,
  getProductSearchPlaceholder,
  getTriggerSelectOptions,
  getUnavailableTriggerWarning,
} from '../src/components/automations/trigger-panel'
import type { ClientCheckoutProduct } from '../src/components/automations/types'
import { buildLocalPreviewFallback } from '../src/components/automations/use-automation-preview'
import { WhatsAppPreview } from '../src/components/automations/whatsapp-preview'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FIXED_NOW = new Date('2026-12-07T13:00:00.000Z')
const STEP_KEY_1 = '11111111-1111-4111-8111-111111111111'
const noop = () => {}

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(REPO_ROOT, relativePath), 'utf8')
}

function stripSvgElements(html: string): string {
  return html.replace(/<svg\b[\s\S]*?<\/svg>/g, '')
}

function makeProduct(
  id: number,
  platform: AutomationPlatform,
  externalId: string,
  name: string,
): ClientCheckoutProduct {
  return {
    id,
    platform,
    externalId,
    name,
    variables: {},
    lastSeenAt: '2026-12-07T13:00:00.000Z',
    events30d: 3,
  }
}

function makeManyProducts(platform: AutomationPlatform, count = 10): ClientCheckoutProduct[] {
  const prefix =
    platform === 'kiwify'
      ? 'KW'
      : platform === 'greenn'
        ? 'GR'
        : platform === 'zouti'
          ? 'ZT'
          : 'HP'
  return Array.from({ length: count }, (_, idx) =>
    makeProduct(idx + 1, platform, `${prefix}-PROD-${idx + 1}`, `Curso Exemplo ${idx + 1}`),
  )
}

function makeSimulationFlow(
  plataforma: AutomationPlatform | null,
  evento: AutomationTrigger,
  texto: string,
): FlowSave {
  return {
    revisao: 1,
    nome: 'Fluxo de teste',
    gatilho: {
      plataforma,
      evento,
      produtoIds: [],
    },
    regras: {
      janela: null,
      pararQuando: { pagamento: true, reembolso: true, resposta: false },
      maxPor24h: 2,
    },
    etapas: [
      {
        chave: STEP_KEY_1,
        esperarMinutos: 30,
        ativo: true,
        tipo: 'texto',
        texto,
      },
    ],
  }
}

describe('EX-1: buildExampleLead por plataforma, PLATFORM_EXAMPLE_GAPS e simulateActivation', () => {
  test('sem platform mantém o snapshot literal idêntico ao baseline', () => {
    const boleto = buildExampleLead('boleto_gerado', {
      productName: 'Curso X',
      now: FIXED_NOW,
    })

    assert.deepEqual(boleto, {
      name: 'Maria Silva',
      email: 'maria@exemplo.com',
      phone: '5511999990000',
      productName: 'Curso X',
      productValue: '49700',
      transactionId: 'HP00000000000',
      cpfCnpj: '000.000.000-00',
      city: 'São Paulo',
      state: 'SP',
      paymentType: 'boleto',
      installments: '1',
      boletoCode: '23793.38128 60000.000003 00000.000400 1 84340000049700',
      boletoUrl: 'https://exemplo.com/boleto/123',
      boletoExpiry: '2026-12-10T13:00:00.000Z',
      pixCode: null,
      pixExpiry: null,
      checkoutUrl: 'https://exemplo.com/checkout/123',
      affiliateCode: null,
    })

    const cart = buildExampleLead('carrinho_abandonado', {
      productName: 'Curso X',
      now: FIXED_NOW,
    })
    assert.equal(cart.transactionId, 'HP00000000000')
    assert.equal(cart.checkoutUrl, 'https://exemplo.com/checkout/123')
  })

  test('com platform gera transactionId próprio e zera campos ausentes conforme PLATFORM_EXAMPLE_GAPS', () => {
    assert.deepEqual(EXAMPLE_TRANSACTION_ID_BY_PLATFORM, {
      hotmart: 'HP00000000000',
      kiwify: 'KW00000000000',
      greenn: 'GR00000000000',
      zouti: 'ZT00000000000',
      api_propria: 'AP00000000000',
    })
    assert.deepEqual(Object.keys(PLATFORM_EXAMPLE_GAPS).sort(), [
      'api_propria',
      'greenn',
      'hotmart',
      'kiwify',
      'qualquer',
      'zouti',
    ])

    const expectedTx: ReadonlyArray<readonly [AutomationPlatform | null, string]> = [
      ['hotmart', 'HP00000000000'],
      ['kiwify', 'KW00000000000'],
      ['greenn', 'GR00000000000'],
      ['zouti', 'ZT00000000000'],
      [null, 'HP00000000000'],
    ]

    for (const [platform, tx] of expectedTx) {
      for (const trigger of AUTOMATION_TRIGGERS) {
        const lead = buildExampleLead(trigger, {
          productName: 'Curso X',
          now: FIXED_NOW,
          platform,
        })
        assert.equal(
          lead.transactionId,
          tx,
          `transactionId divergente para platform=${String(platform)} trigger=${trigger}`,
        )
        assert.equal(
          lead.boletoExpiry,
          null,
          `boletoExpiry deve sair nulo para platform=${String(platform)} trigger=${trigger}`,
        )

        if (platform === 'kiwify' && trigger === 'carrinho_abandonado') {
          assert.equal(
            lead.checkoutUrl,
            'https://exemplo.com/checkout/123',
            'Kiwify preserva checkoutUrl apenas no carrinho abandonado',
          )
        } else {
          assert.equal(
            lead.checkoutUrl,
            null,
            `checkoutUrl deve sair nulo para platform=${String(platform)} trigger=${trigger}`,
          )
        }
      }
    }
  })

  test('simulateActivation aplica buildExampleLead por plataforma para as 4 plataformas', () => {
    const kiwifyBoleto = simulateActivation({
      flow: makeSimulationFlow(
        'kiwify',
        'boleto_gerado',
        'Pedido {transacao}, vence {boleto_validade}, link {link_checkout}',
      ),
      templateBodies: new Map(),
      produto: { nome: 'Curso Kiwify', variaveis: {} },
      companySchedule: DEFAULT_AVAILABILITY_SCHEDULE,
      blockedDates: new Set(),
      now: FIXED_NOW,
    })
    assert.ok(kiwifyBoleto.cenarios[0].envios[0].texto.includes('KW00000000000'))
    assert.deepEqual(kiwifyBoleto.cenarios[0].envios[0].variaveisSemValor, [
      '{boleto_validade}',
      '{link_checkout}',
    ])

    const kiwifyCart = simulateActivation({
      flow: makeSimulationFlow(
        'kiwify',
        'carrinho_abandonado',
        'Pedido {transacao}, retome em {link_checkout}',
      ),
      templateBodies: new Map(),
      produto: { nome: 'Curso Kiwify', variaveis: {} },
      companySchedule: DEFAULT_AVAILABILITY_SCHEDULE,
      blockedDates: new Set(),
      now: FIXED_NOW,
    })
    assert.ok(kiwifyCart.cenarios[0].envios[0].texto.includes('KW00000000000'))
    assert.ok(kiwifyCart.cenarios[0].envios[0].texto.includes('https://exemplo.com/checkout/123'))
    assert.deepEqual(kiwifyCart.cenarios[0].envios[0].variaveisSemValor, [])

    const greennCart = simulateActivation({
      flow: makeSimulationFlow(
        'greenn',
        'carrinho_abandonado',
        'Pedido {transacao}, retome em {link_checkout}',
      ),
      templateBodies: new Map(),
      produto: { nome: 'Curso Greenn', variaveis: {} },
      companySchedule: DEFAULT_AVAILABILITY_SCHEDULE,
      blockedDates: new Set(),
      now: FIXED_NOW,
    })
    assert.ok(greennCart.cenarios[0].envios[0].texto.includes('GR00000000000'))
    assert.deepEqual(greennCart.cenarios[0].envios[0].variaveisSemValor, ['{link_checkout}'])

    const zoutiBoleto = simulateActivation({
      flow: makeSimulationFlow('zouti', 'boleto_gerado', 'Pedido {transacao}, vence {boleto_validade}'),
      templateBodies: new Map(),
      produto: { nome: 'Curso Zouti', variaveis: {} },
      companySchedule: DEFAULT_AVAILABILITY_SCHEDULE,
      blockedDates: new Set(),
      now: FIXED_NOW,
    })
    assert.ok(zoutiBoleto.cenarios[0].envios[0].texto.includes('ZT00000000000'))
    assert.deepEqual(zoutiBoleto.cenarios[0].envios[0].variaveisSemValor, ['{boleto_validade}'])
  })
})

describe('PUI-1: seletor de evento marca compra_cancelada como disabled na Kiwify e Greenn', () => {
  test('getTriggerSelectOptions marca disabled e sufixo exato em Kiwify e Greenn, mas libera Hotmart, Zouti e null', () => {
    const kiwifyOptions = getTriggerSelectOptions('kiwify')
    assert.equal(kiwifyOptions.length, AUTOMATION_TRIGGERS.length)
    const kiwifyCancel = kiwifyOptions.find(option => option.valor === 'compra_cancelada')
    assert.ok(kiwifyCancel, 'opção compra_cancelada deve continuar listada na Kiwify')
    assert.equal(kiwifyCancel.disponivel, false)
    assert.equal(kiwifyCancel.disabled, true)
    assert.equal(kiwifyCancel.label, 'Compra cancelada (não disponível na Kiwify)')
    for (const option of kiwifyOptions.filter(item => item.valor !== 'compra_cancelada')) {
      assert.equal(option.disponivel, true, `${option.valor} deve ficar disponível na Kiwify`)
      assert.equal(option.disabled, false, `${option.valor} não deve ficar disabled na Kiwify`)
      assert.equal(option.label, option.rotulo)
    }

    const greennOptions = getTriggerSelectOptions('greenn')
    const greennCancel = greennOptions.find(option => option.valor === 'compra_cancelada')
    assert.ok(greennCancel)
    assert.equal(greennCancel.disponivel, false)
    assert.equal(greennCancel.disabled, true)
    assert.equal(greennCancel.label, 'Compra cancelada (não disponível na Greenn)')

    for (const plataforma of ['hotmart', 'zouti', null] as Array<AutomationPlatform | null>) {
      const options = getTriggerSelectOptions(plataforma)
      const cancel = options.find(option => option.valor === 'compra_cancelada')
      assert.ok(cancel)
      assert.equal(cancel.disponivel, true, `compra_cancelada deve ficar liberada em ${String(plataforma)}`)
      assert.equal(cancel.disabled, false, `compra_cancelada não pode ficar disabled em ${String(plataforma)}`)
      assert.equal(cancel.label, 'Compra cancelada')
    }
  })

  test('TriggerPanel e NewAutomationDialogBody repassam disabled={option.disabled} aos SelectItem de evento', () => {
    // O Select do Base UI usa Portal (não renderiza SelectItem em renderToStaticMarkup),
    // então além da função pura conferimos o repasse literal da prop disabled no JSX.
    for (const relPath of [
      'src/components/automations/trigger-panel.tsx',
      'src/components/automations/new-automation-dialog.tsx',
    ]) {
      const source = readRepoFile(relPath)
      assert.match(
        source,
        /<SelectItem\s+key=\{option\.valor\}\s+value=\{option\.valor\}\s+disabled=\{option\.disabled\}>/,
        `${relPath} precisa passar disabled={option.disabled} para cada opção de evento`,
      )
    }

    const kiwifyBoletoHtml = renderToStaticMarkup(
      <TriggerPanel
        nome="Boleto Kiwify"
        gatilho={{ plataforma: 'kiwify', evento: 'boleto_gerado', produtoIds: [] }}
        produtosCatalogo={[]}
        somenteLeitura={false}
        onRename={noop}
        onChangeTrigger={noop}
        onNavigateInternal={noop}
      />,
    )
    assert.ok(kiwifyBoletoHtml.includes('Kiwify'))
    assert.ok(kiwifyBoletoHtml.includes('Boleto gerado'))
    assert.ok(!kiwifyBoletoHtml.includes('não chega pela'))

    const zoutiCancelHtml = renderToStaticMarkup(
      <TriggerPanel
        nome="Cancelada Zouti"
        gatilho={{ plataforma: 'zouti', evento: 'compra_cancelada', produtoIds: [] }}
        produtosCatalogo={[]}
        somenteLeitura={false}
        onRename={noop}
        onChangeTrigger={noop}
        onNavigateInternal={noop}
      />,
    )
    assert.ok(zoutiCancelHtml.includes('Zouti'))
    assert.ok(zoutiCancelHtml.includes('Compra cancelada'))
    assert.ok(!zoutiCancelHtml.includes('não disponível na Zouti'))
    assert.ok(!zoutiCancelHtml.includes('não chega pela'))
  })
})

describe('PUI-2: fluxo salvo com evento indisponível mantém seleção e mostra aviso sem apagar rascunho', () => {
  test('getUnavailableTriggerWarning retorna mensagem exata para Kiwify/Greenn e null nos casos válidos', () => {
    assert.equal(
      getUnavailableTriggerWarning('compra_cancelada', 'kiwify'),
      'Compra cancelada não chega pela Kiwify; não dá para ativar assim.',
    )
    assert.equal(
      getUnavailableTriggerWarning('compra_cancelada', 'greenn'),
      'Compra cancelada não chega pela Greenn; não dá para ativar assim.',
    )
    assert.equal(getUnavailableTriggerWarning('compra_cancelada', 'hotmart'), null)
    assert.equal(getUnavailableTriggerWarning('compra_cancelada', 'zouti'), null)
    assert.equal(getUnavailableTriggerWarning('compra_cancelada', null), null)
    assert.equal(getUnavailableTriggerWarning('boleto_gerado', 'kiwify'), null)
    assert.equal(getUnavailableTriggerWarning('pix_gerado', 'greenn'), null)
  })

  test('TriggerPanel mantém Compra cancelada selecionada, mostra aviso acessível e não dispara onChangeTrigger', () => {
    let changeCalls = 0
    const html = renderToStaticMarkup(
      <TriggerPanel
        nome="Rascunho antigo"
        gatilho={{ plataforma: 'kiwify', evento: 'compra_cancelada', produtoIds: [] }}
        produtosCatalogo={[]}
        somenteLeitura={false}
        onRename={noop}
        onChangeTrigger={() => {
          changeCalls += 1
        }}
        onNavigateInternal={noop}
      />,
    )

    assert.equal(changeCalls, 0, 'renderizar rascunho com evento indisponível nunca pode apagá-lo')
    assert.ok(
      html.includes('Compra cancelada (não disponível na Kiwify)'),
      'a opção salva deve continuar selecionada no SelectValue',
    )
    assert.ok(
      html.includes('Compra cancelada não chega pela Kiwify; não dá para ativar assim.'),
      'aviso abaixo do campo evento deve aparecer na tela',
    )
    assert.ok(html.includes('role="status"'), 'aviso de evento indisponível deve ter role="status"')
    const warningId = /<p id="([^"]+)" role="status"/.exec(html)?.[1]
    assert.ok(warningId, 'o aviso deve ter id')
    assert.ok(
      new RegExp('aria-describedby="[^"]*' + warningId + '[^"]*"').test(html),
      'o campo evento deve apontar para o aviso por aria-describedby',
    )
    assert.ok(html.includes('text-amber-800') && html.includes('dark:text-amber-200'))

    const greennDialogHtml = renderToStaticMarkup(
      <NewAutomationDialogBody
        nome="Rascunho Greenn"
        plataformaValue="greenn"
        evento="compra_cancelada"
        nameError={null}
        serverError={null}
        submitting={false}
        onNomeChange={noop}
        onPlataformaValueChange={noop}
        onEventoChange={noop}
        onCancel={noop}
        onSubmit={noop}
      />,
    )
    assert.ok(greennDialogHtml.includes('Compra cancelada (não disponível na Greenn)'))
    assert.ok(
      greennDialogHtml.includes('Compra cancelada não chega pela Greenn; não dá para ativar assim.'),
    )
  })
})

describe('PUI-3: nenhum texto alterado cita Hotmart fixo; acentos preservados e sem travessão', () => {
  test('estado vazio da lista, tabela de produtos, diálogo de criação e TriggerPanel sem Hotmart fixo', () => {
    const emptyListHtml = renderToStaticMarkup(<AutomationListEmptyState onCreate={noop} />)
    assert.ok(emptyListHtml.includes(AUTOMATION_LIST_EMPTY_EXAMPLE))
    assert.ok(!emptyListHtml.includes('Hotmart'), 'estado vazio da lista não pode citar Hotmart')
    assert.ok(emptyListHtml.includes('é gerado'), 'texto do estado vazio deve manter acento')
    assert.ok(!/[\u2014\u2013]/.test(emptyListHtml), 'estado vazio da lista não pode ter travessão')

    const emptyProductsHtml = renderToStaticMarkup(<ProductTable initialProducts={[]} />)
    assert.ok(!emptyProductsHtml.includes('Hotmart'), 'tabela vazia de produtos não pode citar Hotmart fixo')
    assert.ok(
      emptyProductsHtml.includes('uma plataforma de pagamento'),
      'tabela vazia de produtos deve usar texto neutro de plataforma',
    )
    assert.ok(!/[\u2014\u2013]/.test(emptyProductsHtml), 'tabela vazia de produtos não pode ter travessão')

    const dialogBodyHtml = renderToStaticMarkup(
      <NewAutomationDialogBody
        nome=""
        plataformaValue="kiwify"
        evento="boleto_gerado"
        nameError={null}
        serverError={null}
        submitting={false}
        onNomeChange={noop}
        onPlataformaValueChange={noop}
        onEventoChange={noop}
        onCancel={noop}
        onSubmit={noop}
      />,
    )
    assert.ok(dialogBodyHtml.includes(`placeholder="${NEW_AUTOMATION_NAME_PLACEHOLDER}"`))
    assert.ok(!NEW_AUTOMATION_NAME_PLACEHOLDER.includes('Hotmart'))
    assert.ok(!/[\u2014\u2013]/.test(NEW_AUTOMATION_NAME_PLACEHOLDER))
    assert.ok(!dialogBodyHtml.includes('Hotmart'))

    const triggerWithSearchHtml = renderToStaticMarkup(
      <TriggerPanel
        nome=""
        gatilho={{ plataforma: 'kiwify', evento: 'boleto_gerado', produtoIds: [] }}
        produtosCatalogo={makeManyProducts('kiwify', 10)}
        somenteLeitura={false}
        onRename={noop}
        onChangeTrigger={noop}
        onNavigateInternal={noop}
      />,
    )
    assert.ok(triggerWithSearchHtml.includes(`placeholder="${TRIGGER_NAME_PLACEHOLDER}"`))
    assert.ok(!TRIGGER_NAME_PLACEHOLDER.includes('Hotmart'))
    assert.ok(!/[\u2014\u2013]/.test(TRIGGER_NAME_PLACEHOLDER))
    assert.ok(
      triggerWithSearchHtml.includes(
        'placeholder="Buscar produto da Kiwify por nome ou código..."',
      ),
    )
    assert.ok(!triggerWithSearchHtml.includes('Hotmart'))

    assert.equal(
      getProductSearchPlaceholder(null),
      'Escolha a plataforma primeiro ou busque por nome ou código...',
    )
    assert.equal(
      getProductSearchPlaceholder('greenn'),
      'Buscar produto da Greenn por nome ou código...',
    )
    assert.equal(
      getProductSearchPlaceholder('zouti'),
      'Buscar produto da Zouti por nome ou código...',
    )

    // Confere nos arquivos fonte que nenhum placeholder ou estado vazio mantém Hotmart fixo
    for (const relPath of [
      'src/components/automations/trigger-panel.tsx',
      'src/components/automations/new-automation-dialog.tsx',
      'src/components/automations/automation-list.tsx',
      'src/components/automations/product-table.tsx',
    ]) {
      const source = readRepoFile(relPath)
      assert.equal(
        source.includes('Hotmart'),
        false,
        `${relPath} não deve conter o literal "Hotmart" fixo`,
      )
    }
  })
})

describe('PUI-4: prévia da Kiwify, Greenn, Zouti e Hotmart mostra transação própria e lacunas reais', () => {
  test('buildLocalPreviewFallback + WhatsAppPreview renderizam KW0..., GR0..., ZT0... e HP0...', () => {
    const step: Step = {
      chave: STEP_KEY_1,
      esperarMinutos: 30,
      ativo: true,
      tipo: 'texto',
      texto: 'Oi {primeiro_nome}, pedido {transacao} com validade {boleto_validade}.',
    }

    const cases: ReadonlyArray<readonly [AutomationPlatform, string]> = [
      ['kiwify', 'KW00000000000'],
      ['greenn', 'GR00000000000'],
      ['zouti', 'ZT00000000000'],
      ['hotmart', 'HP00000000000'],
    ]

    for (const [plataforma, expectedTx] of cases) {
      const fallback = buildLocalPreviewFallback({
        gatilho: { plataforma, evento: 'boleto_gerado', produtoIds: [] },
        produtosCatalogo: [],
        fonte: 'ficticio',
        now: FIXED_NOW,
      })
      assert.equal(fallback.exemplo.campos.transactionId, expectedTx)
      assert.equal(fallback.exemplo.campos.boletoExpiry, null)

      const rendered = renderAutomationStep(
        step,
        null,
        fallback.exemplo.campos,
        fallback.variaveisProduto,
      )
      assert.ok(rendered.texto.includes(expectedTx))
      assert.deepEqual(rendered.faltando, ['{boleto_validade}'])

      const previewHtml = renderToStaticMarkup(
        <WhatsAppPreview
          result={rendered}
          exemplo={fallback.exemplo}
          fonte="ficticio"
          onChangeFonte={noop}
        />,
      )
      assert.ok(
        previewHtml.includes(expectedTx),
        `prévia de ${plataforma} deve exibir a transação ${expectedTx}`,
      )
      assert.ok(previewHtml.includes('Maria'), 'prévia deve usar o fixture sem PII Maria Silva')
      assert.ok(previewHtml.includes('1 variável sem valor'))
    }

    // Carrinho abandonado na Kiwify preserva link_checkout na prévia; na Greenn e Zouti sai faltando
    const cartStep: Step = {
      chave: STEP_KEY_1,
      esperarMinutos: 30,
      ativo: true,
      tipo: 'texto',
      texto: 'Finalize seu pedido {transacao}: {link_checkout}',
    }

    const kiwifyCart = buildLocalPreviewFallback({
      gatilho: { plataforma: 'kiwify', evento: 'carrinho_abandonado', produtoIds: [] },
      fonte: 'ficticio',
      now: FIXED_NOW,
    })
    const kiwifyCartRendered = renderAutomationStep(cartStep, null, kiwifyCart.exemplo.campos, {})
    assert.deepEqual(kiwifyCartRendered.faltando, [])
    assert.ok(kiwifyCartRendered.texto.includes('KW00000000000'))
    assert.ok(kiwifyCartRendered.texto.includes('https://exemplo.com/checkout/123'))

    for (const plat of ['greenn', 'zouti'] as const) {
      const otherCart = buildLocalPreviewFallback({
        gatilho: { plataforma: plat, evento: 'carrinho_abandonado', produtoIds: [] },
        fonte: 'ficticio',
        now: FIXED_NOW,
      })
      const rendered = renderAutomationStep(cartStep, null, otherCart.exemplo.campos, {})
      assert.deepEqual(rendered.faltando, ['{link_checkout}'])
    }
  })
})

describe('PUI-5: pureza, higiene estática e isolamento dos arquivos tocados no Pedaço 2', () => {
  test('componentes tocados não importam servidor, não usam dangerouslySetInnerHTML nem regex com flag s', () => {
    const clientFiles = [
      'src/components/automations/trigger-panel.tsx',
      'src/components/automations/new-automation-dialog.tsx',
      'src/components/automations/automation-list.tsx',
      'src/components/automations/product-table.tsx',
      'src/components/automations/use-automation-preview.ts',
    ]

    const regexDotAllLiteral =
      /(?:^|[\s=(,:!\[{;])\/(?![/*])(?:\\.|[^/\\\r\n])+\/[dgimuvy]*s[dgimuvy]*(?![A-Za-z0-9_$/])/
    const newRegExpDotAll = /new\s+RegExp\([^)]*,\s*['"][^'"]*s[^'"]*['"]\s*\)/

    for (const relPath of clientFiles) {
      const source = readRepoFile(relPath)
      assert.equal(source.includes('@/lib/db'), false, `${relPath} não pode importar @/lib/db`)
      assert.equal(
        source.includes('platform-engine'),
        false,
        `${relPath} não pode importar platform-engine`,
      )
      assert.equal(
        source.includes('dangerouslySetInnerHTML'),
        false,
        `${relPath} não pode usar dangerouslySetInnerHTML`,
      )
      const dotAllMatch = regexDotAllLiteral.exec(source)
      assert.equal(
        Boolean(dotAllMatch && !dotAllMatch[0].includes('</') && !dotAllMatch[0].includes('className=')),
        false,
        `${relPath} não pode conter regex literal com flag s`,
      )
      assert.equal(
        newRegExpDotAll.test(source),
        false,
        `${relPath} não pode conter new RegExp com flag s`,
      )
      assert.equal(
        source.includes('está enviando'),
        false,
        `${relPath} nunca deve afirmar que está enviando`,
      )
    }

    // Sem travessão nos arquivos de UI onde removemos os placeholders antigos
    for (const relPath of [
      'src/components/automations/trigger-panel.tsx',
      'src/components/automations/new-automation-dialog.tsx',
      'src/components/automations/automation-list.tsx',
      'src/components/automations/use-automation-preview.ts',
    ]) {
      const source = readRepoFile(relPath)
      assert.equal(source.includes('\u2014'), false, `${relPath} contém travessão U+2014`)
      assert.equal(source.includes('\u2013'), false, `${relPath} contém meia-risca U+2013`)
    }
  })
})

describe('PUI-6: contraste claro/escuro (padrão HUI-6) e alvos h-11 nos componentes tocados', () => {
  test('nenhum componente tocado usa text-X-300/400/600 fora de SVG e controles móveis mantêm h-11', () => {
    const triggerHtml = renderToStaticMarkup(
      <TriggerPanel
        nome=""
        gatilho={{ plataforma: 'kiwify', evento: 'compra_cancelada', produtoIds: [] }}
        produtosCatalogo={makeManyProducts('kiwify', 10)}
        somenteLeitura={false}
        onRename={noop}
        onChangeTrigger={noop}
        onNavigateInternal={noop}
      />,
    )

    const dialogHtml = renderToStaticMarkup(
      <NewAutomationDialogBody
        nome=""
        plataformaValue="greenn"
        evento="compra_cancelada"
        nameError="Digite um nome para identificar esta automação."
        serverError="Não foi possível criar a automação. Tente novamente."
        submitting={false}
        onNomeChange={noop}
        onPlataformaValueChange={noop}
        onEventoChange={noop}
        onCancel={noop}
        onSubmit={noop}
      />,
    )

    const emptyListHtml = renderToStaticMarkup(<AutomationListEmptyState onCreate={noop} />)
    const emptyProductsHtml = renderToStaticMarkup(<ProductTable initialProducts={[]} />)
    const populatedProductsHtml = renderToStaticMarkup(
      <ProductTable
        initialProducts={[
          makeProduct(1, 'kiwify', 'KW-100', 'Curso Kiwify'),
          makeProduct(2, 'greenn', 'GR-200', 'Curso Greenn'),
          makeProduct(3, 'zouti', 'ZT-300', 'Curso Zouti'),
        ]}
      />,
    )

    const combinedWithoutSvgs = stripSvgElements(
      [triggerHtml, dialogHtml, emptyListHtml, emptyProductsHtml, populatedProductsHtml].join('\n'),
    )

    const forbiddenMatches = combinedWithoutSvgs.match(
      /text-(sky|emerald|amber|rose)-(300|400|600)(?![0-9])/g,
    )
    assert.equal(
      forbiddenMatches,
      null,
      `cores proibidas fora de svg no tema claro: ${JSON.stringify(forbiddenMatches)}`,
    )

    assert.ok(triggerHtml.includes('text-amber-800') && triggerHtml.includes('dark:text-amber-200'))
    assert.ok(triggerHtml.includes('text-rose-800') && triggerHtml.includes('dark:text-rose-200'))
    assert.ok(dialogHtml.includes('text-amber-800') && dialogHtml.includes('dark:text-amber-200'))
    assert.ok(dialogHtml.includes('text-rose-800') && dialogHtml.includes('dark:text-rose-200'))

    // Alvos táteis h-11 no celular em todos os componentes interativos tocados
    assert.ok(triggerHtml.includes('h-11'), 'TriggerPanel deve manter controles h-11 no celular')
    assert.ok(dialogHtml.includes('h-11'), 'NewAutomationDialogBody deve manter controles h-11 no celular')
    assert.ok(emptyListHtml.includes('h-11'), 'botão do estado vazio da lista deve ter h-11 no celular')
    assert.ok(
      populatedProductsHtml.includes('h-11'),
      'botão de variáveis da tabela de produtos deve ter h-11 no celular',
    )
    assert.ok(populatedProductsHtml.includes('Kiwify'))
    assert.ok(populatedProductsHtml.includes('Greenn'))
    assert.ok(populatedProductsHtml.includes('Zouti'))
  })
})
