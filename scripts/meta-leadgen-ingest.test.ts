// Fatia 4 (Ingestão de Formulário Meta Lead Ads + Cliente Graph API):
// Testes unitários puros (sem banco e sem rede real).
// Uso: node_modules/.bin/tsx --test scripts/meta-leadgen-ingest.test.ts
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  buildSubmissionReferenceId,
  isMetaTestLead,
  normalizeLeadFormContact,
  resolveLeadCreatedAt,
  sanitizeFormAnswers,
} from '../src/lib/lead-form-ingest'
import {
  fetchMetaFormLeads,
  isValidMetaNumericId,
  mapMetaFieldData,
  parseMetaFormLead,
} from '../src/lib/meta-leadgen'

describe('Fatia 4 — regras puras de ingestão (lead-form-ingest)', () => {
  test('rejeita test lead da Meta por e-mail test@meta.com ou marcador <test lead...>', () => {
    assert.equal(
      isMetaTestLead({
        email: 'TEST@META.COM ',
        name: 'Maria Teste',
        phoneRaw: '+55 11 99999-0001',
      }),
      true,
    )

    assert.equal(
      isMetaTestLead({
        email: 'contato@exemplo.invalid',
        name: '<test lead: dummy data for full_name>',
        phoneRaw: '+55 11 99999-0001',
      }),
      true,
    )

    assert.equal(
      isMetaTestLead({
        email: 'contato@exemplo.invalid',
        name: 'Maria Teste',
        phoneRaw: '+55 11 99999-0001',
        answers: [{ key: 'objetivo', label: 'Objetivo', value: '<test lead: dummy data for objetivo>' }],
      }),
      true,
    )

    assert.equal(
      isMetaTestLead({
        email: 'maria.teste@exemplo.invalid',
        name: 'Maria Teste',
        phoneRaw: '+55 11 99999-0001',
        answers: [{ key: 'objetivo', label: 'Objetivo', value: 'Escalar vendas' }],
      }),
      false,
    )
  })

  test('normaliza celular BR no formato do webhook WhatsApp e distingue DDD 55 de DDI 55', () => {
    const cases = [
      ['(11) 99999-0001', '5511999990001'],
      ['p:+55 11 9999-0002', '5511999990002'],
      ['(55) 99999-0000', '5555999990000'],
      ['(55) 9999-0000', '5555999990000'],
      ['+55 (55) 99999-0000', '5555999990000'],
      ['+55 11 8888-0022', '5511988880022'],
    ]
    for (const [phoneRaw, phone] of cases) {
      assert.deepEqual(normalizeLeadFormContact({ phoneRaw, email: ' Maria@Exemplo.INVALID ' }), {
        phone, email: 'maria@exemplo.invalid',
      })
    }
  })

  test('só e-mail, fixo ou número sem DDI/DDDs confirmados não geram telefone de lead', () => {
    for (const phoneRaw of [
      null, 'invalido', '+55 11 3333-9002', '(55) 3222-1000', '+51 900 000 000', '+51 9999-0000',
      '0051900000000', '141555501010', '551199999000100', '9999-0001',
    ]) {
      assert.deepEqual(normalizeLeadFormContact({ phoneRaw, email: 'contato@exemplo.invalid' }), {
        phone: null, email: 'contato@exemplo.invalid',
      }, String(phoneRaw))
    }
    assert.deepEqual(normalizeLeadFormContact({ email: 'sem-arroba' }), { phone: null, email: null })
  })

  test('sanitiza respostas: remove chaves "_", controle/bidi, limita 50 perguntas e 500 chars', () => {
    const manyAnswers = [
      { key: '_internal_row', label: '_internal_row', value: 'ignorar' },
      { key: 'normal_field', label: '_hidden_label', value: 'ignorar também' },
      {
        key: 'observacao_bidi',
        label: 'Qual\u202e seu \u0000objetivo?',
        value: `Quero\u200b \u202ecrescer\u0007 ${'crescer '.repeat(80)}`,
      },
      ...Array.from({ length: 60 }, (_, idx) => ({
        key: `pergunta_${idx + 1}`,
        label: `Pergunta ${idx + 1}`,
        value: `Resposta ${idx + 1}`,
      })),
    ]

    const sanitized = sanitizeFormAnswers(manyAnswers)
    assert.equal(sanitized.answers.length, 50)
    assert.equal(sanitized.answers[0]?.label, 'Qual seu objetivo?')
    assert.equal(sanitized.answers[0]?.value.length, 500)
    assert.ok(!sanitized.answers[0]?.value.includes('\u202e'))
    assert.ok(!sanitized.answers[0]?.value.includes('\u200b'))
    assert.ok(!sanitized.answers[0]?.value.includes('\u0007'))
    assert.equal('_internal_row' in sanitized.formData, false)
    assert.equal('normal_field' in sanitized.formData, false)
  })

  test('descarta dados pessoais, credenciais e identificadores mesmo após os limites de texto', () => {
    const sensitiveTexts = [
      'Ligue para +55 (11) 9 1234–5678',
      'Retorno em 991234567',
      'Telefone local 123.4567',
      'WhatsApp +４４／２０／７９４６／０９５８',
      '11\u200b98\u202e765\u200b4321',
      'CPF 123.456.789-00',
      'CNPJ 12.345.678/0001-00',
      'contato@exemplo.invalid',
      'cliente (arroba) exemplo',
      'Bearer abcDEFGHIJ0123456789_XyZwT',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.assinatura_sintetica',
      'https://exemplo.invalid/?fbclid=curto',
      'CLID: curto',
      'https://exemplo.invalid/?gclid=curto',
      `${'texto '.repeat(90)}12345678900`,
    ]
    const sensitiveKeys = ['cel_tel', 'fone', 'userPhone', 'cpf', 'cnpj', 'access-token', 'senha', 'appSecret', 'apiKey', 'e-mail', 'fbclid']
    const answers = [
      ...sensitiveTexts.map(value => ({ key: 'observacao', value })),
      ...sensitiveKeys.map(key => ({ key, label: 'Pergunta', value: 'segredo curto' })),
      { key: 'observacao', label: 'A/C cliente@exemplo.invalid', value: 'Retornar' },
      { key: `${'pergunta '.repeat(30)}token`, value: 'curto' },
      { key: 'objetivo', value: ['Melhorar atendimento', '10 pessoas'] },
    ]
    assert.deepEqual(sanitizeFormAnswers(answers), {
      answers: [{ label: 'Objetivo', value: 'Melhorar atendimento, 10 pessoas' }],
      formData: { objetivo: 'Melhorar atendimento, 10 pessoas' },
    })
  })

  test('respeita atraso máximo de 60 minutos para createdAt', () => {
    const now = new Date('2026-12-13T12:00:00.000Z')
    const within20m = new Date('2026-12-13T11:40:00.000Z')
    const olderThan60m = new Date('2026-12-13T10:30:00.000Z')
    const future = new Date('2026-12-13T12:15:00.000Z')

    assert.equal(resolveLeadCreatedAt(within20m, now).toISOString(), within20m.toISOString())
    assert.equal(resolveLeadCreatedAt(olderThan60m, now).toISOString(), now.toISOString())
    assert.equal(resolveLeadCreatedAt(future, now).toISOString(), now.toISOString())
    assert.equal(resolveLeadCreatedAt(null, now).toISOString(), now.toISOString())
  })

  test('gera referenceId determinístico quando não há leadgenId', () => {
    const a = buildSubmissionReferenceId({
      companyId: 10,
      source: 'google_sheets',
      leadgenId: null,
      formId: '9001',
      formName: 'Formulario A',
      sheetName: 'Leads',
      phone: '5511999990001',
      email: 'maria@exemplo.invalid',
      submittedAtIso: '2026-12-13T11:50:00.000Z',
      answers: [{ label: 'Faturamento', value: '50k' }],
    })
    const b = buildSubmissionReferenceId({
      companyId: 10,
      source: 'google_sheets',
      leadgenId: null,
      formId: '9001',
      formName: 'Formulario A',
      sheetName: 'Leads',
      phone: '5511999990001',
      email: 'maria@exemplo.invalid',
      submittedAtIso: '2026-12-13T11:50:00.000Z',
      answers: [{ label: 'Faturamento', value: '50k' }],
    })
    assert.equal(a, b)
    assert.match(a, /^[a-f0-9]{24,64}$/)
    assert.equal(
      buildSubmissionReferenceId({
        companyId: 10,
        source: 'meta_leadgen',
        leadgenId: '123456789012345',
        formId: null,
        formName: null,
        sheetName: null,
        phone: '5511999990001',
        email: null,
        submittedAtIso: null,
        answers: [],
      }),
      '123456789012345',
    )
  })
})

describe('Fatia 4 — mapeamento e cliente Graph API (meta-leadgen)', () => {
  test('mapeia field_data da Meta separando contato, empresa e cargo das respostas customizadas e filtrando chaves "_"', () => {
    const mapped = mapMetaFieldData([
      { name: 'first_name', values: ['Ana'] },
      { name: 'last_name', values: ['Silva Teste'] },
      { name: 'phone_number', values: ['+55 11 99999-0001'] },
      { name: 'email', values: ['ana.teste@exemplo.invalid'] },
      { name: 'company_name', values: ['Clínica Exemplo Ltda'] },
      { name: 'job_title', values: ['Diretora Comercial'] },
      { name: '_meta_internal_flag', values: ['1'] },
      { name: '_fbp', values: ['fb.1.12345'] },
      { name: 'qual_seu_faturamento_mensal', values: ['Acima de 100k'] },
      { name: 'melhor_horario', values: ['Manhã', 'Tarde'] },
    ])

    assert.equal(mapped.name, 'Ana Silva Teste')
    assert.equal(mapped.phoneRaw, '+55 11 99999-0001')
    assert.equal(mapped.email, 'ana.teste@exemplo.invalid')
    assert.equal(mapped.company, 'Clínica Exemplo Ltda')
    assert.equal(mapped.jobTitle, 'Diretora Comercial')
    assert.deepEqual(mapped.answers, [
      { key: 'qual_seu_faturamento_mensal', label: 'Qual seu faturamento mensal', value: 'Acima de 100k' },
      { key: 'melhor_horario', label: 'Melhor horario', value: 'Manhã, Tarde' },
    ])
  })

  test('rejeita ID Graph não numérico antes de chamar fetch', async (t) => {
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('fetch não deveria ser chamado')
    })
    for (const id of ['', '   ', '../me', '123/../../settings', '123?fields=token', 'abc123', '123%2F456', '123 456']) {
      assert.equal(isValidMetaNumericId(id), false)
      await assert.rejects(fetchMetaFormLeads(id, null, {
        token: 'token-ficticio', after: null, timeLeft: () => 1000,
      }), { message: 'invalid-response' })
    }
    assert.equal(fetchMock.mock.callCount(), 0)
    assert.equal(isValidMetaNumericId('987654321012345'), true)
  })

  test('distingue resposta parcial de telefone explicitamente deixado em branco', () => {
    const form = { id: '10', name: 'Formulário', phoneKeys: ['phone_number'] }
    const lead = { id: '11', form_id: '10', created_time: '2026-12-14T10:00:00Z' }
    const email = { name: 'email', values: ['contato@example.invalid'] }
    for (const field_data of [undefined, [], [email], [{ name: 'phone_number', values: {} }, email]]) {
      assert.equal(parseMetaFormLead({ ...lead, field_data }, form), null)
    }
    assert.equal(parseMetaFormLead({
      ...lead, field_data: [email, { name: 'phone_number', values: [] }],
    }, form)?.phoneRaw, null)
  })

  test('escolhe o primeiro celular brasileiro válido entre campos e valores de telefone', () => {
    const form = { id: '10', name: 'Formulário', phoneKeys: ['work_phone_number', 'phone_number', 'celular'] }
    const lead = parseMetaFormLead({
      id: '11', form_id: '10', created_time: '2026-12-14T10:00:00Z',
      field_data: [
        { name: 'work_phone_number', values: ['+55 11 3333-9999'] },
        { name: 'phone_number', values: ['+65 88884001', '+55 65 98888-4001'] },
        { name: 'celular', values: ['+55 11 98888-4002'] },
      ],
    }, form)
    assert.equal(lead?.phoneRaw, '+55 65 98888-4001')
    assert.equal(normalizeLeadFormContact(lead ?? {}).phone, '5565988884001')
  })
})
