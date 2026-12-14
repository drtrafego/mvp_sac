import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { maskSettingsRow, shouldWriteSettingsField } from '../src/lib/settings-mask'

test('a credencial de formulários tem máscara e rejeita round-trip do placeholder', () => {
  const key = 'metaLeadsPageAccessToken'
  const raw = { [key]: 'token-ficticio-1234' }
  const masked = maskSettingsRow(raw)
  assert.equal(masked[key], '****1234')
  assert.equal(shouldWriteSettingsField(key, masked[key]), false)
  assert.equal(shouldWriteSettingsField(key, '****'), false)
  assert.equal(shouldWriteSettingsField(key, ' ****'), false)
  assert.equal(shouldWriteSettingsField(key, '\u200B* * * *2468\uFEFF'), false)
  assert.equal(shouldWriteSettingsField(key, ' \u200C '), false)
  assert.equal(shouldWriteSettingsField(key, raw[key]), true)
})

test('o cron de formulários foi adicionado sem substituir os agendamentos existentes', () => {
  const { crons } = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'))
  assert.deepEqual(crons, [
    { path: '/api/cron/sync-agents', schedule: '*/10 12-23 * * *' },
    { path: '/api/cron/sync-agents', schedule: '*/10 0-1 * * *' },
    { path: '/api/cron/sync-agents', schedule: '*/30 9-11 * * *' },
    { path: '/api/cron', schedule: '*/10 0-1,9-23 * * *' },
    { path: '/api/cron/resolve-ad-attribution', schedule: '*/10 0-1,9-23 * * *' },
    { path: '/api/cron/sync-sheets', schedule: '*/10 0-1,9-23 * * *' },
    { path: '/api/cron/sync-meta-leadforms', schedule: '*/10 0-1,9-23 * * *' },
  ])
})

test('o cron de formulários exige o Bearer correto e retorna 401 sem segredo configurado', async (t) => {
  const { NextRequest } = await import('next/server')
  const { GET } = await import('../src/app/api/cron/sync-meta-leadforms/route')
  t.mock.method(console, 'error', () => {})
  const previous = process.env.CRON_SECRET
  const url = 'http://localhost/api/cron/sync-meta-leadforms'
  try {
    delete process.env.CRON_SECRET
    assert.equal((await GET(new NextRequest(url))).status, 401)
    process.env.CRON_SECRET = 'cron-ficticio'
    assert.equal((await GET(new NextRequest(url))).status, 401)
    assert.equal((await GET(new NextRequest(url, { headers: { Authorization: 'Bearer token-errado' } }))).status, 401)
  } finally {
    if (previous === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = previous
  }
})
