import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CODEX_ACTION_ALLOWLIST, containsSecretLikeText, isAllowlistedCodexIntent, parseCodexIntent, safeActionContext, stableCodexIdempotencyKey, validateAudioUpload } from '../src/lib/codex-actions'

test('reconhece intenção de comentário e mantém media_id explícito', () => {
  const parsed = parseCodexIntent('Crie este comentário no Instagram: "Olá, pessoal!"', { mediaId: '17841400000000000' })
  assert.equal(parsed.intent, 'instagram.comment.create')
  assert.equal(parsed.targetText, 'Olá, pessoal!')
  assert.equal(parsed.mediaId, '17841400000000000')
})

test('texto sem operação externa não vira comentário', () => {
  assert.equal(parseCodexIntent('Mostre o status do atendimento').intent, 'generic.request')
  assert.equal(isAllowlistedCodexIntent('generic.request'), false)
  assert.deepEqual(CODEX_ACTION_ALLOWLIST, ['instagram.comment.create', 'instagram.comment.reply'])
})

test('contexto é reduzido a chaves não secretas e idempotência é estável', () => {
  const context = safeActionContext({ surface: 'painel_sac', mediaId: 'não deveria entrar', token: 'secret' })
  assert.deepEqual(context, { surface: 'painel_sac' })
  assert.equal(stableCodexIdempotencyKey(1, 'session', 'texto', '42', 'comentário'), stableCodexIdempotencyKey(1, 'session', 'texto', '42', 'comentário'))
  assert.equal(containsSecretLikeText('Authorization: Bearer abcdefghijklmnop'), true)
})

test('áudio aplica limite e allowlist de tipo', () => {
  assert.equal(validateAudioUpload(1024, 'audio/ogg'), null)
  assert.match(validateAudioUpload(26 * 1024 * 1024, 'audio/ogg') ?? '', /25 MB/)
  assert.match(validateAudioUpload(1024, 'application/octet-stream') ?? '', /Tipo de áudio/)
})
