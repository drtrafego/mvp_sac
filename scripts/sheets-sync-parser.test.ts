// Testes unitários do cliente Google Sheets e parser de linhas Meta Lead Ads (Fatia 5).
// Uso: node_modules/.bin/tsx --test --experimental-test-module-mocks scripts/sheets-sync-parser.test.ts
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  extractSpreadsheetId,
  getSheetsServiceAccountEmail,
  isGoogleSheetsConfigured,
  normalizePrivateKey,
} from '../src/lib/google-sheets'
import {
  ATRASO_MAXIMO_MS,
  buildSheetRange,
  displayKey,
  parseSheetRows,
  quoteTab,
  resolveLeadCreatedAt,
  slugifyHeader,
} from '../src/lib/sheets-sync'

// Chave estritamente sintética para testar normalização de formato PEM (não é segredo real).
const FAKE_PEM_BODY = 'RkFLRV9LRVlfRk9SX1VOSVRfVEVTVF9PTkxZXzEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDEyMzQ1Njc4OTA='

describe('extractSpreadsheetId', () => {
  const VALID_ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms'

  test('extrai ID de URL completa, URL com /edit#gid=..., URL com /u/0/ e ID puro', () => {
    assert.equal(
      extractSpreadsheetId(`https://docs.google.com/spreadsheets/d/${VALID_ID}/edit`),
      VALID_ID,
    )
    assert.equal(
      extractSpreadsheetId(`https://docs.google.com/spreadsheets/d/${VALID_ID}/edit#gid=123456789`),
      VALID_ID,
    )
    assert.equal(
      extractSpreadsheetId(`https://docs.google.com/spreadsheets/u/0/d/${VALID_ID}/edit?usp=sharing`),
      VALID_ID,
    )
    assert.equal(extractSpreadsheetId(`  ${VALID_ID}  `), VALID_ID)
  })

  test('rejeita entradas inválidas', () => {
    assert.equal(extractSpreadsheetId(''), null)
    assert.equal(extractSpreadsheetId('   '), null)
    assert.equal(extractSpreadsheetId('abc123'), null)
    assert.equal(extractSpreadsheetId('https://exemplo.invalid/planilha/123'), null)
    assert.equal(extractSpreadsheetId('https://docs.google.com/document/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit'), null)
    assert.equal(extractSpreadsheetId('id com espacos 12345678901234567890'), null)
  })
})

describe('normalizePrivateKey e resolução de credenciais', () => {
  test('aceita literal \\n, aspas externas, JSON inteiro e PEM quebrado em uma linha', () => {
    const literalEscaped = `"-----BEGIN PRIVATE KEY-----\\n${FAKE_PEM_BODY}\\n-----END PRIVATE KEY-----\\n"`
    const normEscaped = normalizePrivateKey(literalEscaped)
    assert.ok(normEscaped.startsWith('-----BEGIN PRIVATE KEY-----\n'))
    assert.ok(normEscaped.includes('\n-----END PRIVATE KEY-----\n'))
    assert.ok(!normEscaped.includes('\\n'))

    const jsonWrapped = JSON.stringify({
      type: 'service_account',
      client_email: 'bot@exemplo.invalid',
      private_key: `-----BEGIN PRIVATE KEY-----\n${FAKE_PEM_BODY}\n-----END PRIVATE KEY-----\n`,
    })
    const normJson = normalizePrivateKey(jsonWrapped)
    assert.ok(normJson.startsWith('-----BEGIN PRIVATE KEY-----\n'))
    assert.ok(normJson.includes(FAKE_PEM_BODY.slice(0, 64)))

    const brokenSingleLine = `-----BEGIN PRIVATE KEY----- ${FAKE_PEM_BODY.slice(0, 40)} ${FAKE_PEM_BODY.slice(40)} -----END PRIVATE KEY-----`
    const normBroken = normalizePrivateKey(brokenSingleLine)
    assert.ok(normBroken.startsWith('-----BEGIN PRIVATE KEY-----\n'))
    assert.ok(normBroken.endsWith('-----END PRIVATE KEY-----\n'))
    assert.ok(!normBroken.includes('-----BEGIN PRIVATE KEY----- '))
  })

  test('lê GOOGLE_SHEETS_* com fallback explícito para GOOGLE_* sem misturar pares', () => {
    const backup = {
      GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL: process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL,
      GOOGLE_SHEETS_PRIVATE_KEY: process.env.GOOGLE_SHEETS_PRIVATE_KEY,
      GOOGLE_SERVICE_ACCOUNT_EMAIL: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
      GOOGLE_PRIVATE_KEY: process.env.GOOGLE_PRIVATE_KEY,
      GOOGLE_SA_CLIENT_EMAIL: process.env.GOOGLE_SA_CLIENT_EMAIL,
      GOOGLE_SA_PRIVATE_KEY: process.env.GOOGLE_SA_PRIVATE_KEY,
    }
    try {
      delete process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL
      delete process.env.GOOGLE_SHEETS_PRIVATE_KEY
      delete process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL
      delete process.env.GOOGLE_PRIVATE_KEY
      // Nunca deve herdar credencial do Google Calendar (GOOGLE_SA_*)
      process.env.GOOGLE_SA_CLIENT_EMAIL = 'calendar-only@exemplo.invalid'
      process.env.GOOGLE_SA_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\n${FAKE_PEM_BODY}\n-----END PRIVATE KEY-----\n`

      assert.equal(getSheetsServiceAccountEmail(), null)
      assert.equal(isGoogleSheetsConfigured(), false)

      // Fallback explícito GOOGLE_SERVICE_ACCOUNT_EMAIL + GOOGLE_PRIVATE_KEY
      process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL = 'fallback@exemplo.invalid'
      process.env.GOOGLE_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\n${FAKE_PEM_BODY}\n-----END PRIVATE KEY-----\n`
      assert.equal(getSheetsServiceAccountEmail(), 'fallback@exemplo.invalid')
      assert.equal(isGoogleSheetsConfigured(), true)

      // Se definir apenas GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL sem GOOGLE_SHEETS_PRIVATE_KEY, não mistura com GOOGLE_PRIVATE_KEY
      process.env.GOOGLE_SHEETS_SERVICE_ACCOUNT_EMAIL = 'sheets-only@exemplo.invalid'
      assert.equal(getSheetsServiceAccountEmail(), 'sheets-only@exemplo.invalid')
      assert.equal(isGoogleSheetsConfigured(), false)

      // Com o par GOOGLE_SHEETS_* completo, usa o par primário
      process.env.GOOGLE_SHEETS_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\n${FAKE_PEM_BODY}\n-----END PRIVATE KEY-----\n`
      assert.equal(getSheetsServiceAccountEmail(), 'sheets-only@exemplo.invalid')
      assert.equal(isGoogleSheetsConfigured(), true)
    } finally {
      for (const [key, value] of Object.entries(backup)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})

describe('quoteTab e buildSheetRange', () => {
  test('usa range A:ZZ e escapa abas com espaços, hifens, parênteses e apóstrofos', () => {
    assert.equal(buildSheetRange(null), 'A:ZZ')
    assert.equal(buildSheetRange('   '), 'A:ZZ')
    assert.equal(quoteTab("Leads (Meta) - João's 2026"), "'Leads (Meta) - João''s 2026'")
    assert.equal(
      buildSheetRange("Leads (Meta) - João's 2026"),
      "'Leads (Meta) - João''s 2026'!A:ZZ",
    )
  })
})

describe('slugifyHeader, displayKey e parseSheetRows', () => {
  test('normaliza headers com acento, espaço, hífen, prefixo "_" e resolve colunas repetidas (primeiro valor não vazio vence)', () => {
    assert.equal(slugifyHeader('_Nome Completo'), 'nome_completo')
    assert.equal(slugifyHeader('  E-mail do Usuário  '), 'e_mail_do_usuario')
    assert.equal(slugifyHeader('__Qual é o seu faturamento?'), 'qual_e_o_seu_faturamento')
    assert.equal(displayKey('__Qual é o seu faturamento?'), 'Qual é o seu faturamento?')
    assert.equal(displayKey('  _Função / Cargo  '), 'Função / Cargo')

    const rows: string[][] = [
      ['Telefone', 'Nome Completo', 'telefone', '_Qual é o seu objetivo?', 'qual_e_o_seu_objetivo'],
      ['', 'Maria Teste', '11999990001', '', 'Escalar vendas'],
      ['11988880002', 'João Teste', '11977770003', 'Reduzir custos', 'Ignorado pois primeiro venceu'],
    ]

    const parsed = parseSheetRows(rows, 'Aba Teste')
    assert.equal(parsed.length, 2)

    assert.equal(parsed[0].name, 'Maria Teste')
    assert.equal(parsed[0].phone, '5511999990001')
    assert.equal(parsed[0].formData['Qual é o seu objetivo?'], 'Escalar vendas')

    assert.equal(parsed[1].name, 'João Teste')
    assert.equal(parsed[1].phone, '5511988880002')
    assert.equal(parsed[1].formData['Qual é o seu objetivo?'], 'Reduzir custos')
  })

  test('suporta >26 colunas (A:ZZ), descarta test lead Meta, mapeia is_organic, cargo, empresa, técnico Meta e perguntas customizadas', () => {
    // 30 colunas (A até AD)
    const fillerHeaders = Array.from({ length: 10 }, (_, idx) => `col_vazia_${idx + 1}`)
    const headers = [
      'id',
      'created_time',
      'ad_id',
      'ad_name',
      'adset_id',
      'adset_name',
      'campaign_id',
      'campaign_name',
      'form_id',
      'form_name',
      'is_organic',
      'platform',
      'lead_status',
      'partner_name',
      'retailer_item_id',
      'custom_disclaimer_responses',
      ...fillerHeaders,
      'first_name',
      'last_name',
      'phone_number',
      'email',
      'company_name',
      'job_title',
      '_Qual é o seu faturamento mensal?',
    ]
    assert.ok(headers.length > 26, `Esperava >26 colunas, teve ${headers.length}`)

    const fillerEmpty = Array.from({ length: 10 }, () => '')

    const validRow = [
      'l:999000111222',
      '2026-12-13T10:00:00Z',
      'ag:111222333',
      'Criativo Vídeo 01',
      'as:444555666',
      'Público Aberto SP',
      'c:777888999',
      'Campanha Leads Q4',
      'f:555444333',
      'Formulário Diagnóstico',
      'true',
      'ig',
      'CREATED',
      'PartnerX',
      'item-1',
      '{"accepted":true}',
      ...fillerEmpty,
      'Ana',
      'Silva Teste',
      '+55 (11) 99999-0010',
      'ana.teste@exemplo.invalid',
      'Clínica Exemplo',
      'Diretora Comercial',
      'Acima de R$ 100k',
    ]

    const testLeadByEmail = [
      'l:100001',
      '2026-12-13T10:00:00Z',
      '', '', '', '', '', '', '', '',
      'false', 'fb', '', '', '', '',
      ...fillerEmpty,
      'Fulano',
      'Qualquer',
      '11999990099',
      'test@meta.com',
      '', '', '',
    ]

    const testLeadByMarker = [
      'l:100002',
      '2026-12-13T10:00:00Z',
      '', '', '', '', '', '', '', '',
      'false', 'fb', '', '', '', '',
      ...fillerEmpty,
      '<test lead: dummy data for full_name>',
      '',
      '11999990098',
      'dummy@exemplo.invalid',
      '', '', '',
    ]

    const parsed = parseSheetRows([headers, validRow, testLeadByEmail, testLeadByMarker], 'Leads IG')
    assert.equal(parsed.length, 1)

    const lead = parsed[0]
    assert.equal(lead.name, 'Ana Silva Teste')
    assert.equal(lead.phone, '5511999990010')
    assert.equal(lead.email, 'ana.teste@exemplo.invalid')
    assert.equal(lead.company, 'Clínica Exemplo')
    assert.equal(lead.jobTitle, 'Diretora Comercial')
    assert.equal(lead.metaLeadgenId, '999000111222')
    assert.equal(lead.metaAdId, '111222333')
    assert.equal(lead.adName, 'Criativo Vídeo 01')
    assert.equal(lead.metaAdsetId, '444555666')
    assert.equal(lead.adsetName, 'Público Aberto SP')
    assert.equal(lead.metaCampaignId, '777888999')
    assert.equal(lead.utmCampaign, 'Campanha Leads Q4')
    assert.equal(lead.metaFormId, '555444333')
    assert.equal(lead.metaFormName, 'Formulário Diagnóstico')
    assert.equal(lead.isOrganic, true)
    assert.equal(lead.metaPlatform, 'ig')

    // Perguntas customizadas e metadados em formData
    assert.equal(lead.formData['Qual é o seu faturamento mensal?'], 'Acima de R$ 100k')
    assert.equal(lead.formData._is_organic, true)
    assert.equal(lead.formData._platform, 'ig')
    assert.equal(lead.formData._sheet_name, 'Leads IG')

    // Campos META_TECHNICAL nunca viram perguntas em formData
    for (const techKey of ['lead_status', 'partner_name', 'retailer_item_id', 'custom_disclaimer_responses', 'ad_id', 'form_id', 'id']) {
      assert.equal(Object.prototype.hasOwnProperty.call(lead.formData, techKey), false, `Campo técnico ${techKey} não deve virar pergunta`)
    }
  })
})

describe('ATRASO_MAXIMO_MS (60 min)', () => {
  test('atraso <= 60 min usa agora; atraso > 60 min preserva created_time da Meta', () => {
    assert.equal(ATRASO_MAXIMO_MS, 60 * 60 * 1000)

    const now = new Date('2026-12-13T18:00:00.000Z')

    // 30 minutos atrás -> usa agora
    const recent = resolveLeadCreatedAt('2026-12-13T17:30:00.000Z', now)
    assert.equal(recent.createdAt.toISOString(), now.toISOString())
    assert.equal(recent.usedOriginal, false)
    assert.equal(recent.originalCreatedTime?.toISOString(), '2026-12-13T17:30:00.000Z')

    // Exatamente 60 minutos atrás -> usa agora (<= 60 min)
    const boundary = resolveLeadCreatedAt('2026-12-13T17:00:00.000Z', now)
    assert.equal(boundary.createdAt.toISOString(), now.toISOString())
    assert.equal(boundary.usedOriginal, false)

    // 61 minutos atrás -> preserva created_time da Meta (> 60 min)
    const oldLead = resolveLeadCreatedAt('2026-12-13T16:59:00.000Z', now)
    assert.equal(oldLead.createdAt.toISOString(), '2026-12-13T16:59:00.000Z')
    assert.equal(oldLead.usedOriginal, true)

    // Sem created_time -> usa agora
    const missing = resolveLeadCreatedAt(null, now)
    assert.equal(missing.createdAt.toISOString(), now.toISOString())
    assert.equal(missing.usedOriginal, false)
    assert.equal(missing.originalCreatedTime, null)

    // Formato brasileiro DD/MM/YYYY HH:mm:ss antigo (> 60 min) -> preserva data
    const brOld = resolveLeadCreatedAt('10/12/2026 14:30:00', now)
    assert.equal(brOld.usedOriginal, true)
    assert.equal(brOld.createdAt.toISOString(), '2026-12-10T14:30:00.000Z')
  })
})

describe('parseSheetRows edge cases', () => {
  test('preserva telefone fixo brasileiro sem confundi-lo com o celular de nove dígitos', () => {
    const rows = [['telefone'], ['(11) 2345-6789'], ['+55 (11) 92345-6789']]
    assert.deepEqual(parseSheetRows(rows).map(lead => lead.phone), ['551123456789', '5511923456789'])
  })

  test('aceita lead somente com e-mail, descarta linha sem telefone nem e-mail e suporta aliases de cargo/empresa', () => {
    const rows: string[][] = [
      ['Nome', 'E-mail', 'Telefone', 'Profissão', 'Clínica'],
      ['Beatriz Email', 'BEATRIZ.TESTE@EXEMPLO.INVALID', '', 'Médica', 'Clínica Luz'],
      ['Sem Contato', '', '', 'Analista', 'Empresa X'],
    ]
    const parsed = parseSheetRows(rows, null)
    assert.equal(parsed.length, 1)
    assert.equal(parsed[0].name, 'Beatriz Email')
    assert.equal(parsed[0].phone, null)
    assert.equal(parsed[0].email, 'beatriz.teste@exemplo.invalid')
    assert.equal(parsed[0].jobTitle, 'Médica')
    assert.equal(parsed[0].company, 'Clínica Luz')
  })
})
