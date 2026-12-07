import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { VARIABLE_AVAILABILITY, isRecoveryTrigger, type LeadVariableToken } from '../src/lib/automations/catalog'
import {
  AUTOMATION_FLOW_TEMPLATES,
  buildFlowFromTemplate,
  getAutomationFlowTemplate,
  listAvailableFlowTemplates,
} from '../src/lib/automations/flow-templates'
import { AUTOMATION_CART_ENABLED } from '../src/lib/automations/constants'
import { relativeToCumulativeDelays } from '../src/lib/automations/mapping'
import { FlowSaveSchema, MAX_AUTOMATION_STEPS, MAX_FLOW_STEPS } from '../src/lib/automations/schemas'
import { countProblems, validateFlow } from '../src/lib/automations/validate'

let counter = 0
function makeKey(): string {
  counter += 1
  return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`
}

const TOKEN_REGEX = /\{([a-z_]+)\}/g

describe('modelos prontos de automação', () => {
  test('ids únicos e todos os modelos existem', () => {
    const ids = AUTOMATION_FLOW_TEMPLATES.map(template => template.id)
    assert.equal(new Set(ids).size, ids.length)
    assert.ok(ids.length >= 5)
    for (const modelo of listAvailableFlowTemplates()) assert.ok(getAutomationFlowTemplate(modelo.id))
    assert.equal(getAutomationFlowTemplate('nao-existe'), null)
  })

  for (const template of AUTOMATION_FLOW_TEMPLATES) {
    describe(template.id, () => {
      const flow = buildFlowFromTemplate(template, { revisao: 1, nome: template.nomeSugerido, plataforma: 'hotmart', makeKey })

      test('passa no esquema de salvar fluxo e nos limites', () => {
        const parsed = FlowSaveSchema.safeParse(flow)
        assert.ok(parsed.success, parsed.success ? '' : JSON.stringify(parsed.error.issues))
        const mensagens = flow.etapas.filter(etapa => etapa.tipo !== 'verificar_compra').length
        assert.ok(mensagens >= 1 && mensagens <= MAX_AUTOMATION_STEPS)
        assert.ok(flow.etapas.length <= MAX_FLOW_STEPS)
        assert.ok(relativeToCumulativeDelays(flow.etapas.map(etapa => etapa.esperarMinutos)).length === flow.etapas.length)
        assert.equal(new Set(flow.etapas.map(etapa => etapa.chave)).size, flow.etapas.length)
      })

      test('sem erro na validação do editor nem na da ativação (aviso é aceito)', () => {
        for (const modo of ['editor', 'ativacao'] as const) {
          const problemas = validateFlow(flow, { modelos: new Map(), produtos: [], whatsappProvider: 'uazapi' }, modo)
          const erros = problemas.filter(problema => problema.gravidade === 'erro')
          assert.deepEqual(erros, [], `${template.id} (${modo}): ${JSON.stringify(erros)}`)
          assert.equal(countProblems(problemas).erros, 0)
        }
      })

      test('não gera erro em nenhuma plataforma (ou em todas)', () => {
        for (const plataforma of [null, 'hotmart', 'kiwify', 'greenn', 'zouti', 'api_propria'] as const) {
          const porPlataforma = buildFlowFromTemplate(template, { revisao: 1, nome: template.nomeSugerido, plataforma, makeKey })
          for (const modo of ['editor', 'ativacao'] as const) {
            const problemas = validateFlow(porPlataforma, { modelos: new Map(), produtos: [], whatsappProvider: 'uazapi' }, modo)
            const erros = problemas.filter(problema => problema.gravidade === 'erro')
            assert.deepEqual(erros, [], `${template.id} em ${plataforma ?? 'qualquer'} (${modo}): ${JSON.stringify(erros)}`)
          }
        }
      })

      test('só usa variáveis que o evento traz', () => {
        const disponibilidade = VARIABLE_AVAILABILITY[template.evento]
        for (const etapa of flow.etapas) {
          if (etapa.tipo !== 'texto') continue
          for (const match of etapa.texto.matchAll(TOKEN_REGEX)) {
            const token = `{${match[1]}}` as LeadVariableToken
            assert.ok(token in disponibilidade, `${template.id}: variável desconhecida ${token}`)
            assert.equal(disponibilidade[token], 'garantida', `${template.id}: ${token} não é garantida no evento ${template.evento}`)
          }
        }
      })

      test('modelo de recuperação confere a compra antes de cada mensagem e o de pós-compra não', () => {
        const tipos = flow.etapas.map(etapa => etapa.tipo)
        if (isRecoveryTrigger(template.evento)) {
          assert.equal(tipos[0], 'verificar_compra')
          tipos.forEach((tipo, index) => {
            if (tipo === 'texto') assert.equal(tipos[index - 1], 'verificar_compra', `${template.id}: mensagem ${index} sem conferir compra antes`)
          })
        } else {
          assert.ok(!tipos.includes('verificar_compra'))
        }
      })

      test('regras: não manda mais que o teto por dia e mantém o reembolso parando o fluxo', () => {
        assert.equal(flow.regras.pararQuando.reembolso, true)
        assert.equal(flow.regras.janela, null)
        let acumulado = 0
        const saidas: number[] = []
        for (const etapa of flow.etapas) {
          acumulado += etapa.esperarMinutos
          if (etapa.tipo === 'texto') saidas.push(acumulado)
        }
        for (const inicio of saidas) {
          const naJanela = saidas.filter(minuto => minuto >= inicio && minuto < inicio + 24 * 60).length
          assert.ok(naJanela <= flow.regras.maxPor24h, `${template.id}: ${naJanela} mensagens em 24 h, teto ${flow.regras.maxPor24h}`)
        }
      })

      test('textos em português com acento, sem travessão e sem gerúndio proibido', () => {
        const textos = [template.titulo, template.descricao, ...flow.etapas.flatMap(etapa => (etapa.tipo === 'texto' ? [etapa.texto] : []))].join('\n')
        assert.ok(!/[—–]/.test(textos), 'sem travessão')
        assert.ok(!/está enviando/i.test(textos))
        assert.ok(!/\b(nao|voce|voces|ja|ate|pagamento nao)\b/i.test(textos.replace(/\{[^}]*\}/g, '')), 'acentos faltando')
      })
    })
  }

  test('só os modelos disponíveis são oferecidos e o carrinho fica de fora enquanto estiver bloqueado', () => {
    const ofertados = listAvailableFlowTemplates()
    assert.ok(ofertados.every(modelo => modelo.evento !== 'carrinho_abandonado' || AUTOMATION_CART_ENABLED))
    if (!AUTOMATION_CART_ENABLED) assert.equal(getAutomationFlowTemplate('carrinho-3-toques'), null)
    assert.ok(getAutomationFlowTemplate('recuperar-boleto'))
  })

  test('nenhum texto inventa prazo de vencimento nem depende de Pix ou link que o evento não garante', () => {
    for (const modelo of AUTOMATION_FLOW_TEMPLATES) {
      const textos = modelo.etapas.flatMap(etapa => (etapa.tipo === 'texto' ? [etapa.texto] : [])).join('\n')
      assert.ok(!/vencer em breve|link_checkout/.test(textos), modelo.id)
      if (modelo.evento === 'cartao_recusado') assert.ok(!/pix/i.test(textos), 'cartão recusado não promete Pix')
    }
  })

  test('o evento do fluxo é sempre o do modelo e o nome vem do chamador', () => {
    const template = AUTOMATION_FLOW_TEMPLATES[0]
    const flow = buildFlowFromTemplate(template, { revisao: 7, nome: 'Meu nome', plataforma: null, makeKey })
    assert.equal(flow.gatilho.evento, template.evento)
    assert.equal(flow.gatilho.plataforma, null)
    assert.deepEqual(flow.gatilho.produtoIds, [])
    assert.equal(flow.nome, 'Meu nome')
    assert.equal(flow.revisao, 7)
  })
})
