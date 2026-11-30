import assert from 'node:assert/strict'
import { test, mock } from 'node:test'

mock.module('@/lib/db', { namedExports: {
  db: {
    select: () => ({
      from: () => ({
        where: async () => [{ brevoApiKey: 'test-key', brevoSenderEmail: 'nara@casaldotrafego.email', brevoSenderName: 'Nara' }],
      }),
    }),
  },
} })

test('company 498 routes future replies to Nara when caller omits Reply-To', async () => {
  const { sendBrevoEmail } = await import('../src/lib/email/brevo')
  const previousKey = process.env.BREVO_API_KEY
  process.env.BREVO_API_KEY = 'test-key'
  const realFetch = globalThis.fetch
  let payload: Record<string, unknown> | null = null
  globalThis.fetch = (async (_input, init) => {
    payload = JSON.parse(String(init?.body)) as Record<string, unknown>
    return new Response(JSON.stringify({ messageId: '<test>' }), { status: 201 })
  }) as typeof fetch
  try {
    const result = await sendBrevoEmail({
      companyId: 498, to: [{ email: 'gastao@example.test' }], subject: 'teste',
      htmlContent: '<p>teste</p>',
    })
    assert.equal(result.ok, true)
    assert.deepEqual((payload as Record<string, unknown> | null)?.replyTo, { email: 'nara@casaldotrafego.email', name: 'Nara' })
  } finally {
    globalThis.fetch = realFetch
    if (previousKey === undefined) delete process.env.BREVO_API_KEY
    else process.env.BREVO_API_KEY = previousKey
  }
})
