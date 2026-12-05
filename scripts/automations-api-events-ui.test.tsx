// Testes de interface e documentação da API de eventos das Automações de venda (fatia 8, Pedaço 2): API-U1 a API-U10.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { parseApiEventBody } from '../src/lib/automations/api-events/contract'
import { API_EVENTS, requiredFieldsFor } from '../src/lib/automations/api-events/fields'
import { generateApiEventToken } from '../src/lib/automations/api-events/token'
import {
  CENTS_NOTE_TEXT,
  DOC_SECTION_TITLES,
  ENDPOINT_PATH,
  ERROR_DOCS,
  EVENT_DOCS,
  FIELD_DOCS,
  PLACEHOLDER_TOKEN,
  PLATFORM_NOTICE_TEXT,
  RETRY_NOTE_TEXT,
  buildCurlExample,
  buildEndpoint,
} from '../src/components/automations/event-api-docs'
import {
  CONSENT_DEFAULT_MESSAGE,
  CONSENT_REQUIRED_MESSAGE,
  CONSENT_WAIVED_MESSAGE,
  ENGINE_DISABLED_API_MESSAGE,
  ENGINE_EXCLUDED_API_MESSAGE,
  EventApiConfirmDialogContent,
  EventApiEngineBanner,
  EventApiPanelView,
  formatTokenDateBr,
  getConfirmDialogCopy,
  getConsentDocMessage,
  getEventApiEngineBannerMessage,
  isKeyActionDisabled,
} from '../src/components/automations/event-api-panel'
import {
  EVENT_API_COPY_FALLBACK,
  EVENT_API_ERROR_CONFLICT,
  EVENT_API_ERROR_EXCLUDED,
  EVENT_API_ERROR_FORBIDDEN,
  EVENT_API_ERROR_GENERATE,
  EVENT_API_ERROR_LOAD,
  EVENT_API_ERROR_REVOKE,
  createInitialEventApiTokenState,
  eventApiTokenReducer,
  parseTokenStatusDto,
  resolveEventApiErrorMessage,
  type EventApiTokenState,
  type TokenStatusDto,
} from '../src/components/automations/use-event-api-token'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASE_URL = 'https://sac.casaldotrafego.com'
const SLUG = 'demo-sac'
const FIXED_NOW = new Date('2026-12-07T13:00:00.000Z')
const TOKEN_PATTERN = /sacev_[A-Za-z0-9_-]{20,}/
const EMOJI_PATTERN = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u
const noop = () => {}

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), 'utf8')
}

function makeStatus(overrides: Partial<TokenStatusDto> = {}): TokenStatusDto {
  return {
    existe: true,
    prefixo: 'sacev_AbC123',
    criadaEm: '2026-12-07T13:00:00.000Z',
    ultimoUsoEm: '2026-12-07T14:15:00.000Z',
    exigeConsentimento: true,
    motor: 'ligado',
    ...overrides,
  }
}

function makeState(overrides: Partial<EventApiTokenState> = {}): EventApiTokenState {
  return {
    ...createInitialEventApiTokenState(),
    ...overrides,
  }
}

function extractButtonsHtml(html: string): string[] {
  return html.match(/<button\b[\s\S]*?<\/button>/g) ?? []
}

function extractLinksHtml(html: string): string[] {
  return html.match(/<a\b[\s\S]*?<\/a>/g) ?? []
}

function isButtonDisabled(buttonHtml: string): boolean {
  const openTagMatch = buttonHtml.match(/^<button\b[^>]*>/)
  if (!openTagMatch) return false
  const withoutClass = openTagMatch[0].replace(/\bclass="[^"]*"/, '')
  return /\sdisabled(?:=""|(?=\s|>))/.test(withoutClass)
}

function stripSvgElements(html: string): string {
  return html.replace(/<svg\b[\s\S]*?<\/svg>/g, '')
}

function renderPanel(
  state: EventApiTokenState,
  options: { motor?: 'ligado' | 'desligado' | 'excluida'; selectedEvent?: (typeof API_EVENTS)[number] } = {},
): string {
  return renderToStaticMarkup(
    <EventApiPanelView
      baseUrl={BASE_URL}
      slug={SLUG}
      motor={options.motor ?? state.status?.motor ?? 'ligado'}
      state={state}
      selectedEvent={options.selectedEvent ?? 'boleto_gerado'}
      onSelectEvent={noop}
      onRecarregar={noop}
      onGerarPrimeiraChave={noop}
      onAbrirTrocar={noop}
      onAbrirRevogar={noop}
      onCopiarChave={noop}
      onEsquecerChave={noop}
      onCopiarCurl={noop}
    />,
  )
}

describe('API-U1: estado inicial, carregamento, erro e sanitização de mensagens', () => {
  test('estado inicial nasce carregando com gerada null; carregou e cargaFalhou atualizam corretamente', () => {
    const initial = createInitialEventApiTokenState()
    assert.equal(initial.carga, 'carregando')
    assert.equal(initial.status, null)
    assert.equal(initial.acao, 'nenhuma')
    assert.equal(initial.confirmar, 'nenhuma')
    assert.equal(initial.gerada, null)
    assert.equal(initial.erro, null)
    assert.equal(initial.copiado, null)

    const status = makeStatus({ existe: false, prefixo: null, criadaEm: null, ultimoUsoEm: null })
    const loaded = eventApiTokenReducer(initial, { type: 'carregou', status })
    assert.equal(loaded.carga, 'pronta')
    assert.deepEqual(loaded.status, status)
    assert.equal(loaded.erro, null)

    const failed = eventApiTokenReducer(initial, { type: 'cargaFalhou' })
    assert.equal(failed.carga, 'erro')
    assert.equal(failed.erro, EVENT_API_ERROR_LOAD)

    const reloaded = eventApiTokenReducer(failed, { type: 'recarregar' })
    assert.equal(reloaded.carga, 'carregando')
    assert.equal(reloaded.erro, null)
  })

  test('resolveEventApiErrorMessage e parseTokenStatusDto protegem contra payloads brutos ou inválidos', () => {
    assert.equal(
      resolveEventApiErrorMessage({
        status: 409,
        payload: { codigo: 'GERACAO_EM_ANDAMENTO' },
        fallback: EVENT_API_ERROR_GENERATE,
      }),
      EVENT_API_ERROR_CONFLICT,
    )
    assert.equal(
      resolveEventApiErrorMessage({
        status: 403,
        payload: { codigo: 'EMPRESA_FORA_DO_MOTOR' },
        fallback: EVENT_API_ERROR_GENERATE,
      }),
      EVENT_API_ERROR_EXCLUDED,
    )
    assert.equal(
      resolveEventApiErrorMessage({
        status: 403,
        payload: {},
        fallback: EVENT_API_ERROR_LOAD,
      }),
      EVENT_API_ERROR_FORBIDDEN,
    )
    assert.equal(
      resolveEventApiErrorMessage({
        status: 500,
        payload: { error: 'SELECT * FROM automation_event_tokens WHERE id = 1' },
        fallback: EVENT_API_ERROR_GENERATE,
      }),
      EVENT_API_ERROR_GENERATE,
    )
    assert.equal(
      resolveEventApiErrorMessage({
        status: 500,
        payload: { error: '<html><body>502 Bad Gateway</body></html>' },
        fallback: EVENT_API_ERROR_REVOKE,
      }),
      EVENT_API_ERROR_REVOKE,
    )
    const leak = generateApiEventToken()
    assert.equal(
      resolveEventApiErrorMessage({
        status: 500,
        payload: { error: `Falha com chave ${leak.token}` },
        fallback: EVENT_API_ERROR_GENERATE,
      }),
      EVENT_API_ERROR_GENERATE,
    )
    assert.equal(
      resolveEventApiErrorMessage({
        status: 400,
        payload: { error: 'Não foi possível concluir agora.' },
        fallback: EVENT_API_ERROR_GENERATE,
      }),
      'Não foi possível concluir agora.',
    )

    assert.equal(parseTokenStatusDto(null), null)
    assert.equal(parseTokenStatusDto({ existe: 'sim', motor: 'ligado' }), null)
    assert.equal(parseTokenStatusDto({ existe: false, motor: 'invalido' }), null)
    assert.deepEqual(
      parseTokenStatusDto({
        existe: false,
        prefixo: null,
        criadaEm: null,
        ultimoUsoEm: null,
        exigeConsentimento: null,
        motor: 'desligado',
      }),
      {
        existe: false,
        prefixo: null,
        criadaEm: null,
        ultimoUsoEm: null,
        exigeConsentimento: null,
        motor: 'desligado',
      },
    )
  })
})

describe('API-U2: geração, duplo clique ignorado, erro e revogação', () => {
  test('geracaoIniciada ignora duplo clique; geracaoOk, geracaoFalhou e revogacaoOk transicionam o estado', () => {
    const ready = eventApiTokenReducer(createInitialEventApiTokenState(), {
      type: 'carregou',
      status: makeStatus({ existe: false, prefixo: null, criadaEm: null, ultimoUsoEm: null }),
    })

    const generating = eventApiTokenReducer(ready, { type: 'geracaoIniciada' })
    assert.equal(generating.acao, 'gerando')
    assert.equal(generating.erro, null)

    // Duplo clique enquanto gera não altera o estado
    const duplicateClick = eventApiTokenReducer(generating, { type: 'geracaoIniciada' })
    assert.equal(duplicateClick, generating)
    const revokeWhileGenerating = eventApiTokenReducer(generating, { type: 'revogacaoIniciada' })
    assert.equal(revokeWhileGenerating, generating)

    const generated = generateApiEventToken()
    const createdAt = '2026-12-07T15:00:00.000Z'
    const afterOk = eventApiTokenReducer(generating, {
      type: 'geracaoOk',
      token: generated.token,
      prefixo: generated.prefix,
      criadaEm: createdAt,
    })
    assert.equal(afterOk.acao, 'nenhuma')
    assert.equal(afterOk.confirmar, 'nenhuma')
    assert.deepEqual(afterOk.gerada, {
      token: generated.token,
      prefixo: generated.prefix,
      criadaEm: createdAt,
    })
    assert.equal(afterOk.status?.existe, true)
    assert.equal(afterOk.status?.prefixo, generated.prefix)
    assert.equal(afterOk.status?.criadaEm, createdAt)
    assert.equal(afterOk.status?.ultimoUsoEm, null)

    // Erro na nova geração limpa gerada e guarda a mensagem
    const retryGenerating = eventApiTokenReducer(afterOk, { type: 'geracaoIniciada' })
    const afterFail = eventApiTokenReducer(retryGenerating, {
      type: 'geracaoFalhou',
      mensagem: EVENT_API_ERROR_GENERATE,
    })
    assert.equal(afterFail.acao, 'nenhuma')
    assert.equal(afterFail.gerada, null)
    assert.equal(afterFail.erro, EVENT_API_ERROR_GENERATE)

    // Revogação bem-sucedida zera status.existe e gerada
    const revoking = eventApiTokenReducer(afterOk, { type: 'revogacaoIniciada' })
    assert.equal(revoking.acao, 'revogando')
    const afterRevoke = eventApiTokenReducer(revoking, { type: 'revogacaoOk' })
    assert.equal(afterRevoke.acao, 'nenhuma')
    assert.equal(afterRevoke.confirmar, 'nenhuma')
    assert.equal(afterRevoke.gerada, null)
    assert.equal(afterRevoke.status?.existe, false)
    assert.equal(afterRevoke.status?.prefixo, null)
    assert.equal(afterRevoke.status?.criadaEm, null)
    assert.equal(afterRevoke.status?.ultimoUsoEm, null)
  })
})

describe('API-U3: esquecerChave remove completamente o segredo da memória e difere de fecharConfirmacao', () => {
  test('fecharConfirmacao preserva gerada; esquecerChave elimina a chave de todo o estado (trava M27)', () => {
    const generated = generateApiEventToken()
    let state = eventApiTokenReducer(createInitialEventApiTokenState(), {
      type: 'carregou',
      status: makeStatus({ existe: false, prefixo: null, criadaEm: null, ultimoUsoEm: null }),
    })
    state = eventApiTokenReducer(state, { type: 'geracaoIniciada' })
    state = eventApiTokenReducer(state, {
      type: 'geracaoOk',
      token: generated.token,
      prefixo: generated.prefix,
      criadaEm: '2026-12-07T15:00:00.000Z',
    })
    assert.ok(JSON.stringify(state).includes(generated.token))

    // Abrir e fechar diálogo de confirmação NÃO esquece a chave recém-gerada
    state = eventApiTokenReducer(state, { type: 'abrirConfirmacao', tipo: 'trocar' })
    assert.equal(state.confirmar, 'trocar')
    state = eventApiTokenReducer(state, { type: 'fecharConfirmacao' })
    assert.equal(state.confirmar, 'nenhuma')
    assert.equal(state.gerada?.token, generated.token)

    // esquecerChave limpa gerada e elimina qualquer ocorrência da chave no estado inteiro
    const forgotten = eventApiTokenReducer(state, { type: 'esquecerChave' })
    assert.equal(forgotten.gerada, null)
    assert.equal(
      JSON.stringify(forgotten).includes(generated.token),
      false,
      'o estado serializado não pode reter a chave após esquecerChave',
    )
    assert.equal(forgotten.status?.existe, true)
    assert.equal(forgotten.status?.prefixo, generated.prefix)
  })
})

describe('API-U4: renderização dos estados do cartão de chave e diálogo de confirmação', () => {
  test('carregando, erro, sem chave, com chave e chave recém-gerada renderizam corretamente sem vazar segredo', () => {
    const loadingHtml = renderPanel(makeState({ carga: 'carregando' }))
    assert.ok(loadingHtml.includes('aria-busy="true"'), 'estado carregando deve ter aria-busy')
    assert.ok(loadingHtml.includes('role="status"'))
    assert.equal(TOKEN_PATTERN.test(loadingHtml), false)

    const errorHtml = renderPanel(makeState({ carga: 'erro', erro: EVENT_API_ERROR_LOAD }))
    assert.ok(errorHtml.includes('role="alert"'))
    assert.ok(errorHtml.includes(EVENT_API_ERROR_LOAD))
    assert.ok(errorHtml.includes('Tentar de novo'))
    assert.equal(TOKEN_PATTERN.test(errorHtml), false)

    const noKeyHtml = renderPanel(
      makeState({
        carga: 'pronta',
        status: makeStatus({ existe: false, prefixo: null, criadaEm: null, ultimoUsoEm: null }),
      }),
    )
    assert.ok(
      noKeyHtml.includes('Você ainda não tem uma chave. Gere uma para começar a enviar eventos.'),
    )
    assert.ok(noKeyHtml.includes('>Gerar chave<'))
    assert.ok(!noKeyHtml.includes('>Revogar chave<'))
    assert.equal(TOKEN_PATTERN.test(noKeyHtml), false)

    const withKeyHtml = renderPanel(
      makeState({
        carga: 'pronta',
        status: makeStatus({ existe: true, prefixo: 'sacev_AbC123', ultimoUsoEm: null }),
      }),
    )
    assert.ok(withKeyHtml.includes('Chave ativa:'))
    assert.ok(withKeyHtml.includes('sacev_AbC123…'))
    assert.ok(withKeyHtml.includes('Último uso: nunca.'))
    assert.ok(withKeyHtml.includes('>Gerar nova chave<'))
    assert.ok(withKeyHtml.includes('>Revogar chave<'))
    assert.equal(
      TOKEN_PATTERN.test(withKeyHtml),
      false,
      'estado com chave ativa só pode exibir o prefixo, nunca uma chave inteira',
    )

    const generated = generateApiEventToken()
    const freshKeyHtml = renderPanel(
      makeState({
        carga: 'pronta',
        status: makeStatus({ existe: true, prefixo: generated.prefix }),
        gerada: {
          token: generated.token,
          prefixo: generated.prefix,
          criadaEm: '2026-12-07T15:00:00.000Z',
        },
        avisoCopia: EVENT_API_COPY_FALLBACK,
      }),
    )
    assert.ok(
      freshKeyHtml.includes(
        'Copie e guarde esta chave agora. Por segurança ela não será mostrada de novo. Se perder, gere outra.',
      ),
    )
    assert.ok(freshKeyHtml.includes(generated.token))
    assert.ok(freshKeyHtml.includes('break-all'))
    assert.ok(freshKeyHtml.includes('>Copiar<'))
    assert.ok(freshKeyHtml.includes('>Já guardei a chave<'))
    assert.ok(freshKeyHtml.includes(EVENT_API_COPY_FALLBACK))
    assert.equal(TOKEN_PATTERN.test(freshKeyHtml), true)

    // Corpos dos diálogos de confirmação (trocar e revogar) testados direto fora do Portal
    const rotateCopy = getConfirmDialogCopy('trocar')
    const rotateDialogHtml = renderToStaticMarkup(
      <EventApiConfirmDialogContent
        kind="trocar"
        busy={false}
        erro={null}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    assert.ok(rotateDialogHtml.includes(rotateCopy.titulo))
    assert.ok(rotateDialogHtml.includes(rotateCopy.descricao))
    assert.ok(rotateDialogHtml.includes('>Gerar nova chave<'))
    assert.ok(rotateDialogHtml.includes('>Cancelar<'))

    const revokeCopy = getConfirmDialogCopy('revogar')
    const revokeBusyHtml = renderToStaticMarkup(
      <EventApiConfirmDialogContent
        kind="revogar"
        busy={true}
        erro={EVENT_API_ERROR_REVOKE}
        onCancel={noop}
        onConfirm={noop}
      />,
    )
    assert.ok(revokeBusyHtml.includes(revokeCopy.titulo))
    assert.ok(revokeBusyHtml.includes(revokeCopy.descricao))
    assert.ok(revokeBusyHtml.includes(EVENT_API_ERROR_REVOKE))
    assert.ok(revokeBusyHtml.includes('role="alert"'))
    for (const btn of extractButtonsHtml(revokeBusyHtml)) {
      assert.equal(isButtonDisabled(btn), true, 'botões do diálogo devem desabilitar enquanto ocupado')
    }
  })
})

describe('API-U5: documentação sincronizada com API_EVENTS e requiredFieldsFor (trava M29)', () => {
  test('EVENT_DOCS espelha API_EVENTS na mesma ordem, campos obrigatórios batem com requiredFieldsFor e h2 segue ordem G.5', () => {
    assert.deepEqual(
      EVENT_DOCS.map(item => item.evento),
      [...API_EVENTS],
      'EVENT_DOCS precisa listar todos os eventos de API_EVENTS na mesma ordem',
    )

    for (const item of EVENT_DOCS) {
      assert.deepEqual(
        item.obrigatorios,
        requiredFieldsFor(item.evento),
        `obrigatórios de ${item.evento} divergem de requiredFieldsFor`,
      )
    }

    const html = renderPanel(makeState({ carga: 'pronta', status: makeStatus() }))

    // Todos os campos obrigatórios de boleto_gerado e pix_gerado aparecem na seção Eventos aceitos
    const acceptedIdx = html.indexOf('>Eventos aceitos</h2>')
    const exampleIdx = html.indexOf('>Exemplo para copiar</h2>')
    assert.ok(acceptedIdx !== -1 && exampleIdx > acceptedIdx)
    const acceptedSection = html.slice(acceptedIdx, exampleIdx)

    for (const fieldPath of requiredFieldsFor('boleto_gerado')) {
      assert.ok(
        acceptedSection.includes(`>${fieldPath}<`),
        `campo obrigatório de boleto_gerado ausente na documentação: ${fieldPath}`,
      )
    }
    for (const fieldPath of requiredFieldsFor('pix_gerado')) {
      assert.ok(
        acceptedSection.includes(`>${fieldPath}<`),
        `campo obrigatório de pix_gerado ausente na documentação: ${fieldPath}`,
      )
    }

    // As 8 seções h2 aparecem exatamente na ordem definida em G.5
    let lastPos = -1
    for (const title of DOC_SECTION_TITLES) {
      const marker = `>${title}</h2>`
      const pos = html.indexOf(marker)
      assert.notEqual(pos, -1, `seção h2 ausente: ${title}`)
      assert.ok(pos > lastPos, `seção h2 fora de ordem: ${title}`)
      lastPos = pos
    }

    // Tabela de erros cobre todos os códigos documentados pela rota
    const expectedStatuses = [200, 400, 401, 403, 413, 415, 422, 429, 500]
    assert.deepEqual(
      ERROR_DOCS.map(item => item.status),
      expectedStatuses,
    )
    assert.ok(FIELD_DOCS.some(item => item.campo === 'valor_centavos'))
    assert.ok(FIELD_DOCS.some(item => item.campo === 'cliente.consentimento_whatsapp'))
  })
})

describe('API-U6: buildCurlExample válido contra parseApiEventBody e sem chave real (trava M28)', () => {
  test('todos os 7 exemplos curl têm URL, cabeçalhos corretos, placeholder e JSON aprovado pelo contrato', () => {
    assert.equal(buildEndpoint(`${BASE_URL}/`, SLUG), `${BASE_URL}${ENDPOINT_PATH}${SLUG}`)
    const realToken = generateApiEventToken()

    for (const evento of API_EVENTS) {
      const curl = buildCurlExample(BASE_URL, SLUG, evento)
      assert.ok(
        curl.includes(`${BASE_URL}${ENDPOINT_PATH}${SLUG}`),
        `curl de ${evento} sem URL esperada`,
      )
      assert.ok(
        curl.includes(`Authorization: Bearer ${PLACEHOLDER_TOKEN}`),
        `curl de ${evento} sem cabeçalho Bearer com placeholder`,
      )
      assert.ok(
        curl.includes('Content-Type: application/json'),
        `curl de ${evento} sem Content-Type JSON`,
      )
      assert.equal(
        curl.includes(realToken.token),
        false,
        `curl de ${evento} nunca pode conter chave real`,
      )
      assert.equal(
        TOKEN_PATTERN.test(curl),
        false,
        `curl de ${evento} não pode parecer chave real`,
      )

      const dataMatch = curl.match(/-d '([\s\S]+)'$/)
      assert.ok(dataMatch, `curl de ${evento} sem bloco -d '...'`)
      const parsedJson = JSON.parse(dataMatch[1]) as unknown

      const validationFixed = parseApiEventBody(parsedJson, FIXED_NOW)
      assert.equal(
        validationFixed.ok,
        true,
        `exemplo de ${evento} recusado pelo contrato (data fixa): ${JSON.stringify(validationFixed)}`,
      )

      const validationNow = parseApiEventBody(parsedJson, new Date())
      assert.equal(
        validationNow.ok,
        true,
        `exemplo de ${evento} recusado pelo contrato (data atual): ${JSON.stringify(validationNow)}`,
      )
    }

    const html = renderPanel(makeState({ carga: 'pronta', status: makeStatus() }))
    assert.equal(html.includes(realToken.token), false)
    assert.ok(html.includes(`Authorization: Bearer ${PLACEHOLDER_TOKEN}`))
  })
})

describe('API-U7: textos fixos de G.5, português com acento, contraste e zero travessão ou emoji', () => {
  test('frases fixas, consentimento nos 3 estados, contraste claro/escuro e ausência de travessão/emoji', () => {
    assert.equal(getConsentDocMessage(true, true), CONSENT_REQUIRED_MESSAGE)
    assert.equal(getConsentDocMessage(false, true), CONSENT_WAIVED_MESSAGE)
    assert.equal(getConsentDocMessage(null, false), CONSENT_DEFAULT_MESSAGE)
    assert.equal(getConsentDocMessage(true, false), CONSENT_DEFAULT_MESSAGE)
    assert.equal(formatTokenDateBr(null), 'nunca')
    assert.notEqual(formatTokenDateBr('2026-12-07T13:00:00.000Z'), 'nunca')

    const htmlDefault = renderPanel(
      makeState({
        carga: 'pronta',
        status: makeStatus({ existe: false, prefixo: null, exigeConsentimento: null }),
      }),
    )
    const htmlRequired = renderPanel(
      makeState({
        carga: 'pronta',
        status: makeStatus({ existe: true, exigeConsentimento: true }),
      }),
    )
    const htmlWaived = renderPanel(
      makeState({
        carga: 'pronta',
        status: makeStatus({ existe: true, exigeConsentimento: false }),
      }),
    )
    const htmlDisabled = renderPanel(
      makeState({
        carga: 'pronta',
        status: makeStatus({ motor: 'desligado' }),
      }),
      { motor: 'desligado' },
    )
    const htmlError = renderPanel(makeState({ carga: 'erro', erro: EVENT_API_ERROR_LOAD }))

    assert.ok(htmlDefault.includes(CONSENT_DEFAULT_MESSAGE))
    assert.ok(htmlRequired.includes(CONSENT_REQUIRED_MESSAGE))
    assert.ok(htmlWaived.includes(CONSENT_WAIVED_MESSAGE))
    // O React escapa aspas simples no HTML estático.
    assert.ok(htmlRequired.includes(PLATFORM_NOTICE_TEXT.replace(/'/g, '&#x27;')))
    assert.ok(htmlRequired.includes(CENTS_NOTE_TEXT))
    assert.ok(htmlRequired.includes(RETRY_NOTE_TEXT))
    assert.ok(
      htmlRequired.includes(
        'Quem tiver esta chave consegue enviar eventos em nome da sua empresa. Guarde como senha.',
      ),
    )

    const combinedHtml = [htmlDefault, htmlRequired, htmlWaived, htmlDisabled, htmlError].join('\n')
    assert.equal(combinedHtml.includes('\u2014'), false, 'HTML não pode conter travessão U+2014')
    assert.equal(combinedHtml.includes('\u2013'), false, 'HTML não pode conter meia-risca U+2013')
    assert.equal(EMOJI_PATTERN.test(combinedHtml), false, 'HTML não pode conter emoji')
    assert.equal(
      combinedHtml.includes('está enviando'),
      false,
      'nenhum texto pode afirmar que o sistema está enviando',
    )

    // Contraste no tema claro e escuro (padrão HUI-6 / PUI-6)
    const withoutSvgs = stripSvgElements(combinedHtml)
    const forbiddenContrast = withoutSvgs.match(
      /text-(sky|emerald|amber|rose)-(300|400|600)(?![0-9])/g,
    )
    assert.equal(
      forbiddenContrast,
      null,
      `classes sem contraste suficiente no tema claro fora de svg: ${JSON.stringify(forbiddenContrast)}`,
    )
    assert.ok(htmlDisabled.includes('text-amber-800 dark:text-amber-200'))
    assert.ok(htmlError.includes('text-rose-800 dark:text-rose-200'))
    assert.ok(htmlRequired.includes('text-emerald-800 dark:text-emerald-200'))
    assert.ok(htmlRequired.includes('text-sky-800 dark:text-sky-200'))
  })
})

describe('API-U8: faixa do motor (trava M30)', () => {
  test('excluida exibe aviso e desabilita botões; desligado exibe aviso e mantém botões; ligado oculta faixa', () => {
    assert.equal(getEventApiEngineBannerMessage('ligado'), null)
    assert.equal(getEventApiEngineBannerMessage('desligado'), ENGINE_DISABLED_API_MESSAGE)
    assert.equal(getEventApiEngineBannerMessage('excluida'), ENGINE_EXCLUDED_API_MESSAGE)
    assert.equal(renderToStaticMarkup(<EventApiEngineBanner motor="ligado" />), '')
    assert.equal(isKeyActionDisabled('excluida', 'nenhuma'), true)
    assert.equal(isKeyActionDisabled('desligado', 'nenhuma'), false)
    assert.equal(isKeyActionDisabled('ligado', 'gerando'), true)

    const excludedNoKeyHtml = renderPanel(
      makeState({
        carga: 'pronta',
        status: makeStatus({ existe: false, prefixo: null, motor: 'excluida' }),
      }),
      { motor: 'excluida' },
    )
    assert.ok(excludedNoKeyHtml.includes(ENGINE_EXCLUDED_API_MESSAGE))
    const genBtnExcluded = extractButtonsHtml(excludedNoKeyHtml).find(btn =>
      btn.includes('>Gerar chave<'),
    )
    assert.ok(genBtnExcluded, 'botão Gerar chave deve existir no estado sem chave')
    assert.equal(
      isButtonDisabled(genBtnExcluded),
      true,
      'botão Gerar chave deve ficar desabilitado em empresa excluída',
    )

    const excludedWithKeyHtml = renderPanel(
      makeState({
        carga: 'pronta',
        status: makeStatus({ existe: true, motor: 'excluida' }),
      }),
      { motor: 'excluida' },
    )
    assert.ok(excludedWithKeyHtml.includes(ENGINE_EXCLUDED_API_MESSAGE))
    const rotateBtnExcluded = extractButtonsHtml(excludedWithKeyHtml).find(btn =>
      btn.includes('>Gerar nova chave<'),
    )
    const revokeBtnExcluded = extractButtonsHtml(excludedWithKeyHtml).find(btn =>
      btn.includes('>Revogar chave<'),
    )
    assert.ok(rotateBtnExcluded && revokeBtnExcluded)
    assert.equal(isButtonDisabled(rotateBtnExcluded), true)
    assert.equal(isButtonDisabled(revokeBtnExcluded), true)

    const disabledHtml = renderPanel(
      makeState({
        carga: 'pronta',
        status: makeStatus({ existe: true, motor: 'desligado' }),
      }),
      { motor: 'desligado' },
    )
    assert.ok(disabledHtml.includes(ENGINE_DISABLED_API_MESSAGE))
    const rotateBtnDisabled = extractButtonsHtml(disabledHtml).find(btn =>
      btn.includes('>Gerar nova chave<'),
    )
    const revokeBtnDisabled = extractButtonsHtml(disabledHtml).find(btn =>
      btn.includes('>Revogar chave<'),
    )
    assert.ok(rotateBtnDisabled && revokeBtnDisabled)
    assert.equal(isButtonDisabled(rotateBtnDisabled), false)
    assert.equal(isButtonDisabled(revokeBtnDisabled), false)

    const enabledHtml = renderPanel(
      makeState({
        carga: 'pronta',
        status: makeStatus({ existe: true, motor: 'ligado' }),
      }),
      { motor: 'ligado' },
    )
    assert.equal(enabledHtml.includes(ENGINE_DISABLED_API_MESSAGE), false)
    assert.equal(enabledHtml.includes(ENGINE_EXCLUDED_API_MESSAGE), false)
  })
})

describe('API-U9: higiene estática, ausência de storage/fixed/dangerouslySetInnerHTML e alvos h-11', () => {
  test('arquivos novos cumprem isolamento, sem storage, cookie, console, zod, fixed ou dangerouslySetInnerHTML', () => {
    const uiFiles = [
      'src/components/automations/event-api-docs.ts',
      'src/components/automations/use-event-api-token.ts',
      'src/components/automations/event-api-panel.tsx',
      'src/app/(dashboard)/automacoes/api/page.tsx',
    ]

    const forbiddenStorage = ['local' + 'Storage', 'session' + 'Storage', 'document.' + 'cookie']
    const regexDotAllLiteral =
      /(?:^|[\s=(,:!\[{;])\/(?![/*])(?:\\.|[^/\\\r\n])+\/[dgimuvy]*s[dgimuvy]*(?![A-Za-z0-9_$/])/

    for (const relPath of uiFiles) {
      const source = readRepoFile(relPath)
      for (const word of forbiddenStorage) {
        assert.equal(source.includes(word), false, `${relPath} não pode conter ${word}`)
      }
      assert.doesNotMatch(source, /\bconsole\./, `${relPath} não pode usar console.*`)
      assert.equal(
        source.includes('dangerouslySetInnerHTML'),
        false,
        `${relPath} não pode usar dangerouslySetInnerHTML`,
      )
      assert.equal(source.includes('\u2014'), false, `${relPath} contém U+2014`)
      assert.equal(source.includes('\u2013'), false, `${relPath} contém U+2013`)
      assert.equal(EMOJI_PATTERN.test(source), false, `${relPath} contém emoji`)
      assert.equal(
        regexDotAllLiteral.test(source),
        false,
        `${relPath} não pode conter regex com flag s`,
      )
      assert.equal(
        source.includes("from 'zod'") || source.includes('from "zod"'),
        false,
        `${relPath} não deve importar zod no cliente`,
      )
    }

    const panelSource = readRepoFile('src/components/automations/event-api-panel.tsx')
    assert.doesNotMatch(panelSource, /\bfixed\b/, 'event-api-panel.tsx não deve usar classe fixed')

    // Todo botão e link renderizado pelo painel e pelos diálogos tem h-11 no celular
    const generated = generateApiEventToken()
    const renderedStates = [
      renderPanel(
        makeState({
          carga: 'pronta',
          status: makeStatus({ existe: false, prefixo: null }),
        }),
      ),
      renderPanel(
        makeState({
          carga: 'pronta',
          status: makeStatus({ existe: true }),
          gerada: {
            token: generated.token,
            prefixo: generated.prefix,
            criadaEm: '2026-12-07T15:00:00.000Z',
          },
        }),
      ),
      renderPanel(makeState({ carga: 'erro', erro: EVENT_API_ERROR_LOAD })),
      renderToStaticMarkup(
        <EventApiConfirmDialogContent
          kind="trocar"
          busy={false}
          erro={null}
          onCancel={noop}
          onConfirm={noop}
        />,
      ),
      renderToStaticMarkup(
        <EventApiConfirmDialogContent
          kind="revogar"
          busy={false}
          erro={null}
          onCancel={noop}
          onConfirm={noop}
        />,
      ),
    ]

    for (const html of renderedStates) {
      const buttons = extractButtonsHtml(html)
      assert.ok(buttons.length > 0)
      for (const btn of buttons) {
        assert.ok(btn.includes('h-11'), `botão sem alvo de toque h-11 no celular: ${btn}`)
      }
      for (const link of extractLinksHtml(html)) {
        assert.ok(link.includes('h-11'), `link sem alvo de toque h-11 no celular: ${link}`)
      }
    }
  })
})

describe('API-U10: link na lista de automações, tabela de produtos e guarda da página /automacoes/api', () => {
  test('automation-list.tsx adiciona Link API de eventos com KeyRound sem remover botões existentes', () => {
    const listSource = readRepoFile('src/components/automations/automation-list.tsx')
    assert.ok(listSource.includes('KeyRound'), 'automation-list.tsx precisa importar/usar KeyRound')
    assert.ok(
      listSource.includes('href="/automacoes/api"'),
      'automation-list.tsx precisa de Link para /automacoes/api',
    )
    assert.ok(listSource.includes('<span>API de eventos</span>'))
    assert.ok(
      listSource.includes('href="/automacoes/produtos"'),
      'link Produtos e variáveis não pode ser removido',
    )
    assert.ok(
      listSource.includes('<span>Produtos e variáveis</span>'),
      'texto Produtos e variáveis não pode ser removido',
    )
    assert.ok(
      listSource.includes('<span>Nova automação</span>'),
      'botão Nova automação não pode ser removido',
    )
  })

  test('product-table.tsx menciona a API no estado vazio mantendo texto neutro pós-fatia 7', () => {
    const productTableSource = readRepoFile('src/components/automations/product-table.tsx')
    assert.ok(productTableSource.includes('uma plataforma de pagamento'))
    assert.ok(productTableSource.includes('ou a sua API'))
    assert.equal(productTableSource.includes('Hotmart'), false)
  })

  test('página /automacoes/api exige admin, trata ForbiddenError/AuthError e não importa módulo de token', () => {
    const pageSource = readRepoFile('src/app/(dashboard)/automacoes/api/page.tsx')
    assert.match(pageSource, /export const dynamic = 'force-dynamic'/)
    assert.match(pageSource, /requireCompanyRole\('admin'\)/)
    assert.ok(pageSource.includes('ForbiddenError'))
    assert.ok(pageSource.includes('AuthError'))
    assert.ok(pageSource.includes("redirect('/handler/sign-in')"))
    assert.ok(pageSource.includes('Permissão necessária'))
    assert.ok(pageSource.includes('Voltar para Automações de venda'))
    assert.ok(pageSource.includes('EventApiPanel'))
    assert.equal(
      pageSource.includes('api-events/token'),
      false,
      'page.tsx não pode importar módulo de token',
    )
    assert.equal(
      pageSource.includes('api-events/repository'),
      false,
      'page.tsx não pode importar repositório de token',
    )
    assert.equal(
      pageSource.includes('@/lib/db'),
      false,
      'page.tsx não pode importar banco diretamente',
    )
  })
})
