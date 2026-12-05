import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  SUPPORTED_VARIABLES,
  resolveTemplateVariableSourceStrict,
  type TemplateLead,
} from '../src/lib/lead-template-variables'
import { AUTOMATION_TRIGGERS } from '../src/lib/automations/catalog'
import {
  buildExampleLead,
  computeSharedProductVariables,
  maskLeadCpfCnpj,
  maskLeadEmail,
  maskLeadForPreview,
  maskLeadUrl,
  maskLeadName,
  maskLeadPhone,
  triggerToRecoveryEventType,
} from '../src/lib/automations/example-lead'
import { renderAutomationStep, renderTemplate, renderText } from '../src/lib/automations/render'

const FULL_LEAD: TemplateLead = {
  name: 'Maria Silva',
  email: 'maria@exemplo.com',
  phone: '5511999991234',
  productName: 'Curso de Tráfego',
  transactionId: 'HP123456789',
  cpfCnpj: '123.456.789-12',
  city: 'São Paulo',
  state: 'SP',
  productValue: '49700',
  installments: '3',
  paymentType: 'boleto',
  boletoCode: '23793.38128 60000.000003 00000.000400 1 84340000049700',
  boletoUrl: 'https://exemplo.com/boleto/123',
  boletoExpiry: '2026-12-10T12:00:00.000Z',
  pixCode: '00020126580014br.gov.bcb.pix0136exemplo',
  pixExpiry: '2026-12-08T12:00:00.000Z',
  checkoutUrl: 'https://exemplo.com/checkout/123',
  affiliateCode: 'AFIL42',
}

const EMPTY_LEAD: TemplateLead = {}

describe('renderText — renderização única de texto livre (seção 2.11)', () => {
  test('cada um dos 19 tokens de SUPPORTED_VARIABLES bate exatamente com resolveTemplateVariableSourceStrict', () => {
    assert.equal(SUPPORTED_VARIABLES.length, 19)

    for (const variable of SUPPORTED_VARIABLES) {
      const expectedFilled = resolveTemplateVariableSourceStrict(variable.token, FULL_LEAD)
      const renderedFilled = renderText(variable.token, FULL_LEAD)

      assert.equal(
        renderedFilled.texto,
        expectedFilled,
        `Divergência para ${variable.token} com lead preenchido`,
      )
      assert.deepEqual(renderedFilled.faltando, [])
      assert.deepEqual(renderedFilled.desconhecidas, [])
      assert.deepEqual(renderedFilled.partes, [
        { tipo: 'variavel', token: variable.token, valor: expectedFilled },
      ])

      const expectedEmpty = resolveTemplateVariableSourceStrict(variable.token, EMPTY_LEAD)
      const renderedEmpty = renderText(variable.token, EMPTY_LEAD)

      assert.equal(
        renderedEmpty.texto,
        expectedEmpty,
        `Divergência para ${variable.token} com lead vazio`,
      )
      assert.deepEqual(renderedEmpty.faltando, [variable.token])
      assert.deepEqual(renderedEmpty.desconhecidas, [])
      assert.deepEqual(renderedEmpty.partes, [{ tipo: 'faltando', token: variable.token }])
    }
  })

  test('resolve {produto.link_grupo} com valor e marca como faltando sem valor, sem colidir com {produto}', () => {
    const withVar = renderText(
      'Bem-vinda ao {produto}! Entre no grupo: {produto.link_grupo}',
      FULL_LEAD,
      { link_grupo: 'https://chat.whatsapp.com/turma5' },
    )

    assert.equal(
      withVar.texto,
      'Bem-vinda ao Curso de Tráfego! Entre no grupo: https://chat.whatsapp.com/turma5',
    )
    assert.deepEqual(withVar.faltando, [])
    assert.deepEqual(withVar.desconhecidas, [])
    assert.deepEqual(withVar.partes, [
      { tipo: 'texto', valor: 'Bem-vinda ao ' },
      { tipo: 'variavel', token: '{produto}', valor: 'Curso de Tráfego' },
      { tipo: 'texto', valor: '! Entre no grupo: ' },
      { tipo: 'variavel', token: '{produto.link_grupo}', valor: 'https://chat.whatsapp.com/turma5' },
    ])

    const withoutVar = renderText('Grupo: {produto.link_grupo}', FULL_LEAD, {})
    assert.equal(withoutVar.texto, 'Grupo: ')
    assert.deepEqual(withoutVar.faltando, ['{produto.link_grupo}'])
    assert.deepEqual(withoutVar.desconhecidas, [])
    assert.deepEqual(withoutVar.partes, [
      { tipo: 'texto', valor: 'Grupo: ' },
      { tipo: 'faltando', token: '{produto.link_grupo}' },
    ])
  })

  test('token desconhecido entra em desconhecidas e permanece literal no texto', () => {
    const rendered = renderText(
      'Oi {primeiro_nome}, cupom {cupom_inexistente} e {produto.123invalido}!',
      FULL_LEAD,
    )

    assert.equal(rendered.texto, 'Oi Maria, cupom {cupom_inexistente} e {produto.123invalido}!')
    assert.deepEqual(rendered.faltando, [])
    assert.deepEqual(rendered.desconhecidas, ['{cupom_inexistente}', '{produto.123invalido}'])
    assert.deepEqual(rendered.partes, [
      { tipo: 'texto', valor: 'Oi ' },
      { tipo: 'variavel', token: '{primeiro_nome}', valor: 'Maria' },
      { tipo: 'texto', valor: ', cupom {cupom_inexistente} e {produto.123invalido}!' },
    ])
  })

  test('gera parte faltando quando o lead não tem boleto', () => {
    const pixLead = buildExampleLead('pix_gerado', { now: new Date('2026-12-05T12:00:00Z') })
    const rendered = renderText('Oi {primeiro_nome}, pague aqui: {boleto_url}', pixLead)

    assert.equal(rendered.texto, 'Oi Maria, pague aqui: ')
    assert.deepEqual(rendered.faltando, ['{boleto_url}'])
    assert.deepEqual(rendered.desconhecidas, [])
    assert.deepEqual(rendered.partes, [
      { tipo: 'texto', valor: 'Oi ' },
      { tipo: 'variavel', token: '{primeiro_nome}', valor: 'Maria' },
      { tipo: 'texto', valor: ', pague aqui: ' },
      { tipo: 'faltando', token: '{boleto_url}' },
    ])
  })
})

describe('renderTemplate — renderização única de modelos aprovados (seção 2.11)', () => {
  test('renderiza placeholders numéricos {{1}}, {{2}} e nomeado {{nome_curso}} com lead, produto e valor fixo', () => {
    const body =
      'Oi {{1}}! Seu boleto do {{nome_curso}} está aqui: {{2}}. Qualquer dúvida, fale com {{3}}.'

    const rendered = renderTemplate(
      body,
      {
        '1': '{primeiro_nome}',
        nome_curso: '{produto.nome_turma}',
        '2': '{boleto_url}',
        '3': 'Equipe Curso X',
      },
      FULL_LEAD,
      { nome_turma: 'Turma 5' },
    )

    assert.equal(
      rendered.texto,
      'Oi Maria! Seu boleto do Turma 5 está aqui: https://exemplo.com/boleto/123. Qualquer dúvida, fale com Equipe Curso X.',
    )
    assert.deepEqual(rendered.faltando, [])
    assert.deepEqual(rendered.desconhecidas, [])
    assert.deepEqual(rendered.partes, [
      { tipo: 'texto', valor: 'Oi ' },
      { tipo: 'variavel', token: '{primeiro_nome}', valor: 'Maria' },
      { tipo: 'texto', valor: '! Seu boleto do ' },
      { tipo: 'variavel', token: '{produto.nome_turma}', valor: 'Turma 5' },
      { tipo: 'texto', valor: ' está aqui: ' },
      { tipo: 'variavel', token: '{boleto_url}', valor: 'https://exemplo.com/boleto/123' },
      { tipo: 'texto', valor: '. Qualquer dúvida, fale com ' },
      { tipo: 'variavel', token: '{{3}}', valor: 'Equipe Curso X' },
      { tipo: 'texto', valor: '.' },
    ])
  })

  test('aceita chave no formato variavel_1 e trata origem vazia ou espaço (valor fixo pendente) como faltando', () => {
    const body = 'Oi {{1}}, link {{2}}, assinado {{3}}'
    const rendered = renderTemplate(
      body,
      {
        variavel_1: '{primeiro_nome}',
        '3': '   ',
      },
      FULL_LEAD,
    )

    assert.equal(rendered.texto, 'Oi Maria, link , assinado ')
    assert.deepEqual(rendered.faltando, ['{{2}}', '{{3}}'])
    assert.deepEqual(rendered.partes, [
      { tipo: 'texto', valor: 'Oi ' },
      { tipo: 'variavel', token: '{primeiro_nome}', valor: 'Maria' },
      { tipo: 'texto', valor: ', link ' },
      { tipo: 'faltando', token: '{{2}}' },
      { tipo: 'texto', valor: ', assinado ' },
      { tipo: 'faltando', token: '{{3}}' },
    ])
  })

  test('gera parte faltando quando variável do lead ou de produto mapeada no modelo está vazia', () => {
    const pixLead = buildExampleLead('pix_gerado', { now: new Date('2026-12-05T12:00:00Z') })
    const rendered = renderTemplate(
      'Boleto: {{1}} · Grupo: {{2}}',
      {
        '1': '{boleto_url}',
        '2': '{produto.link_grupo}',
      },
      pixLead,
      {},
    )

    assert.equal(rendered.texto, 'Boleto:  · Grupo: ')
    assert.deepEqual(rendered.faltando, ['{boleto_url}', '{produto.link_grupo}'])
  })

  test('renderAutomationStep produz exatamente a mesma saída de renderText e renderTemplate', () => {
    const textStep = {
      chave: '11111111-1111-4111-8111-111111111111',
      esperarMinutos: 30,
      ativo: true,
      tipo: 'texto' as const,
      texto: 'Oi {primeiro_nome}, grupo: {produto.link_grupo}',
    }
    assert.deepEqual(
      renderAutomationStep(textStep, null, FULL_LEAD, { link_grupo: 'https://chat.whatsapp.com/a' }),
      renderText(textStep.texto, FULL_LEAD, { link_grupo: 'https://chat.whatsapp.com/a' }),
    )

    const templateStep = {
      chave: '22222222-2222-4222-8222-222222222222',
      esperarMinutos: 30,
      ativo: true,
      tipo: 'modelo' as const,
      modelo: {
        nome: 'boleto_lembrete',
        idioma: 'pt_BR',
        variaveis: { '1': '{primeiro_nome}', '2': '{boleto_url}' },
      },
    }
    const body = 'Oi {{1}}, pague aqui: {{2}}'
    assert.deepEqual(
      renderAutomationStep(templateStep, body, FULL_LEAD, {}),
      renderTemplate(body, templateStep.modelo.variaveis, FULL_LEAD, {}),
    )
  })
})

describe('example-lead — mascaramento e dados de exemplo por gatilho (seção 2.10)', () => {
  test('mascara nome, telefone, e-mail e CPF/CNPJ conforme especificação', () => {
    assert.equal(maskLeadName('Maria Silva'), 'Maria S.')
    assert.equal(maskLeadName('João Carlos Pereira'), 'João C.')
    assert.equal(maskLeadName('Ana'), 'Ana')
    assert.equal(maskLeadName('   '), null)

    assert.equal(maskLeadPhone('5511999991234'), '(11) 9****-1234')
    assert.equal(maskLeadPhone('(11) 99999-1234'), '(11) 9****-1234')
    assert.equal(maskLeadPhone('551133331234'), '(11) ****-1234')
    assert.equal(maskLeadPhone('1234'), '****')
    assert.equal(maskLeadPhone(null), null)

    assert.equal(maskLeadEmail('maria@dominio.com'), 'm***@dominio.com')
    assert.equal(maskLeadEmail('Joao.Silva@Empresa.COM.BR'), 'j***@empresa.com.br')
    assert.equal(maskLeadEmail('invalido'), '***')
    assert.equal(maskLeadEmail(''), null)

    assert.equal(maskLeadCpfCnpj('123.456.789-12'), '***.***.***-12')
    assert.equal(maskLeadCpfCnpj('12345678912'), '***.***.***-12')
    assert.equal(maskLeadCpfCnpj('12.345.678/0001-99'), '**.***.***/****-99')
    assert.equal(maskLeadCpfCnpj(undefined), null)
  })

  test('maskLeadForPreview mascara PII mas preserva produto, valor, boleto, pix e link', () => {
    const masked = maskLeadForPreview({
      name: 'Maria Oliveira',
      email: 'maria.oliveira@dominio.com',
      phone: '5511988881234',
      cpfCnpj: '123.456.789-12',
      productName: 'Curso X',
      productValue: 49700,
      boletoUrl: 'https://empresa.com/boleto/99',
      pixCode: '000201pix',
      checkoutUrl: 'https://empresa.com/checkout/99',
      city: 'Campinas',
      state: 'SP',
    })

    assert.equal(masked.name, 'Maria O.')
    assert.equal(masked.email, 'm***@dominio.com')
    assert.equal(masked.phone, '(11) 9****-1234')
    assert.equal(masked.cpfCnpj, '***.***.***-12')
    assert.equal(masked.productName, 'Curso X')
    assert.equal(masked.productValue, '49700')
    assert.equal(masked.boletoUrl, 'https://empresa.com/boleto/99')
    assert.equal(masked.pixCode, '0002***')
    assert.equal(masked.checkoutUrl, 'https://empresa.com/checkout/99')
    assert.equal(masked.city, 'Campinas')
    assert.equal(masked.state, 'SP')
  })

  test('buildExampleLead gera dados coerentes para todos os 6 gatilhos', () => {
    const now = new Date('2026-12-05T12:00:00.000Z')

    for (const trigger of AUTOMATION_TRIGGERS) {
      const lead = buildExampleLead(trigger, { productName: 'Mentoria Pro', now })
      assert.equal(lead.name, 'Maria Silva')
      assert.equal(lead.email, 'maria@exemplo.com')
      assert.equal(lead.phone, '5511999990000')
      assert.equal(lead.productName, 'Mentoria Pro')
      assert.equal(lead.productValue, '49700')
      assert.equal(lead.transactionId, 'HP00000000000')
      assert.equal(lead.cpfCnpj, '000.000.000-00')
      assert.equal(lead.city, 'São Paulo')
      assert.equal(lead.state, 'SP')
    }

    const boleto = buildExampleLead('boleto_gerado', { now })
    assert.equal(boleto.productName, 'Curso X')
    assert.equal(boleto.paymentType, 'boleto')
    assert.equal(boleto.installments, '1')
    assert.equal(boleto.boletoUrl, 'https://exemplo.com/boleto/123')
    assert.equal(boleto.boletoExpiry, '2026-12-08T12:00:00.000Z')
    assert.equal(boleto.pixCode, null)

    const pix = buildExampleLead('pix_gerado', { now })
    assert.equal(pix.paymentType, 'pix')
    assert.equal(pix.pixCode, '00020126580014br.gov.bcb.pix0136exemplo')
    assert.equal(pix.pixExpiry, '2026-12-06T12:00:00.000Z')
    assert.equal(pix.boletoUrl, null)

    const cart = buildExampleLead('carrinho_abandonado', { now })
    assert.equal(cart.checkoutUrl, 'https://exemplo.com/checkout/123')
    assert.equal(cart.paymentType, null)
    assert.equal(cart.boletoUrl, null)
    assert.equal(cart.pixCode, null)

    const approved = buildExampleLead('compra_aprovada', { now })
    assert.equal(approved.paymentType, 'credit_card')
    assert.equal(approved.installments, '1')
    assert.equal(approved.checkoutUrl, null)
  })

  test('triggerToRecoveryEventType mapeia os 5 eventos reais e retorna null para compra_cancelada', () => {
    assert.equal(triggerToRecoveryEventType('boleto_gerado'), 'boleto')
    assert.equal(triggerToRecoveryEventType('pix_gerado'), 'pix')
    assert.equal(triggerToRecoveryEventType('carrinho_abandonado'), 'carrinho_abandonado')
    assert.equal(triggerToRecoveryEventType('cartao_recusado'), 'cartao_recusado')
    assert.equal(triggerToRecoveryEventType('compra_aprovada'), 'compra_aprovada')
    assert.equal(triggerToRecoveryEventType('compra_cancelada'), null)
  })

  test('computeSharedProductVariables retorna {} para 0 produtos, tudo para 1 e interseção com valor do 1º para vários', () => {
    assert.deepEqual(computeSharedProductVariables([]), {})
    assert.deepEqual(
      computeSharedProductVariables([
        { variables: { link_grupo: 'https://grupo1', nome_turma: 'T1' } },
      ]),
      { link_grupo: 'https://grupo1', nome_turma: 'T1' },
    )
    assert.deepEqual(
      computeSharedProductVariables([
        { variables: { link_grupo: 'https://grupo1', nome_turma: 'T1', so_p1: 'abc' } },
        { variables: { link_grupo: 'https://grupo2', nome_turma: 'T2', so_p2: 'xyz' } },
      ]),
      { link_grupo: 'https://grupo1', nome_turma: 'T1' },
    )
  })
})

describe('prévia · links e códigos de lead real também são mascarados', () => {
  test('boleto, checkout, transação e Pix não deixam e-mail, nome ou telefone passarem', () => {
    const lead = maskLeadForPreview({
      name: 'Joana Lima', email: 'joana.lima@gmail.com', phone: '5511987654321', cpfCnpj: '123.456.789-09',
      city: 'Recife', state: 'PE', productName: 'Curso X', productValue: '49700',
      transactionId: 'HP123456789', paymentType: 'billet', installments: null,
      boletoCode: '23790.12345 60000.000003 00000.000000 1 99990000049700',
      boletoUrl: 'https://pay.hotmart.com/b/abc?email=joana.lima@gmail.com&name=Joana#x',
      boletoExpiry: null, pixCode: '00020126580014br.gov.bcb.pix0136joana', pixExpiry: null,
      checkoutUrl: 'https://pay.hotmart.com/X1?checkoutMode=2&phone=11987654321&email=joana.lima@gmail.com',
      affiliateCode: null,
    } as Parameters<typeof maskLeadForPreview>[0])
    const text = JSON.stringify(lead)
    for (const leak of ['joana.lima', 'name=Joana', '5511987654321', '987654321', '123.456.789', 'email=', 'phone=', '123456789', '23790.12345', 'br.gov.bcb']) {
      assert.equal(text.includes(leak), false, `vazou: ${leak}`)
    }
    assert.equal(lead.boletoUrl, 'https://pay.hotmart.com/b/abc')
    assert.equal(lead.checkoutUrl, 'https://pay.hotmart.com/X1')
  })

  test('nome gravado como e-mail e link com token no caminho também são cobertos', () => {
    assert.equal(maskLeadName('joana@gmail.com'), 'J.')
    assert.equal(maskLeadUrl('https://x.com/checkout/joana@gmail.com'), 'https://x.com/checkout/…')
    assert.equal(maskLeadUrl('https://pay.x.com/b/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4'), 'https://pay.x.com/b/…')
    assert.equal(maskLeadUrl('https://pay.x.com/b/abc'), 'https://pay.x.com/b/abc')
  })
})
