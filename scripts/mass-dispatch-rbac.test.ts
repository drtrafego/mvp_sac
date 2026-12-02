import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { resolveCompanyRole, roleSatisfies } from '../src/lib/company-role'
import { hasMassDispatchIntent, hasMetaMassDispatchConfig } from '../src/lib/mass-dispatch-access'

const importRoute = readFileSync(resolve(process.cwd(), 'src/app/api/leads/import/route.ts'), 'utf8')
const dispatchRoute = readFileSync(resolve(process.cwd(), 'src/app/api/leads/import/[batchId]/dispatch/route.ts'), 'utf8')
const pageLayout = readFileSync(resolve(process.cwd(), 'src/app/(dashboard)/disparo-em-massa/layout.tsx'), 'utf8')
const page = readFileSync(resolve(process.cwd(), 'src/app/(dashboard)/disparo-em-massa/page.tsx'), 'utf8')

const membership = (companyId: number, userId: string, role: string = 'admin') => ({
  companyId, stackAuthUserId: userId, email: `${userId}@example.test`, role, status: 'ativo',
})

test('RBAC efetivo: membro não administra lote; admin do tenant e platform_admin administram', () => {
  const common = { companyId: 1, email: 'member@example.test', companyOwnerUserId: 'owner', memberships: [] }
  const member = resolveCompanyRole({ ...common, userId: 'member', isPlatformAdmin: false, memberships: [membership(1, 'member', 'membro')] })
  const tenantAdmin = resolveCompanyRole({ ...common, userId: 'admin', email: 'admin@example.test', isPlatformAdmin: false, memberships: [membership(1, 'admin')] })
  const foreignAdmin = resolveCompanyRole({ ...common, userId: 'foreign', email: 'foreign@example.test', isPlatformAdmin: false, memberships: [membership(2, 'foreign')] })
  const platformAdmin = resolveCompanyRole({ ...common, userId: 'platform', isPlatformAdmin: true, memberships: [] })

  assert.equal(member.role, 'membro')
  assert.equal(roleSatisfies(member.role, 'admin'), false)
  assert.equal(tenantAdmin.role, 'admin')
  assert.equal(roleSatisfies(tenantAdmin.role, 'admin'), true)
  assert.equal(foreignAdmin.role, null, 'Admin de outro tenant não herda acesso ao tenant ativo')
  assert.equal(platformAdmin.role, 'platform_admin')
  assert.equal(roleSatisfies(platformAdmin.role, 'admin'), true)
})

test('rota compartilhada preserva importação comum e exige admin quando há intenção de lote', () => {
  assert.equal(hasMassDispatchIntent({ items: [{ phone: 'fake' }] }), false)
  assert.equal(hasMassDispatchIntent({ items: [{ phone: 'fake' }], createMassDispatch: true }), true)
  assert.equal(hasMassDispatchIntent({ items: [{ phone: 'fake' }], massDispatchTemplate: { templateName: 'fake' } }), true)
  assert.equal(hasMassDispatchIntent({ items: [{ phone: 'fake' }] }, new URLSearchParams('mode=batch')), true)
  assert.match(importRoute, /const auth = intent \? await requireMassDispatchAdmin\(\)/)
  assert.match(importRoute, /const \{ company \} = auth\.access/)
})

test('todas as superfícies do lote usam guarda server-side e preservam company_id', () => {
  assert.match(pageLayout, /requireCompanyRole\('admin'\)/)
  assert.match(importRoute, /export async function GET[\s\S]*?requireMassDispatchAdmin\(\)/)
  assert.match(importRoute, /export async function POST[\s\S]*?requireMassDispatchAdmin\(\)/)
  assert.match(dispatchRoute, /export async function GET[\s\S]*?requireMassDispatchAdmin\(\)/)
  assert.match(dispatchRoute, /export async function POST[\s\S]*?requireMassDispatchAdmin\(\)/)
  assert.match(dispatchRoute, /eq\(massDispatchBatches\.companyId, companyId\)/)
  assert.match(page, /disabled=\{canUseMassDispatch !== true\}/)
})

test('Meta ausente desabilita preparo na UI sem vazar credenciais; confirmação continua no servidor', () => {
  assert.equal(hasMetaMassDispatchConfig(null), false)
  assert.equal(hasMetaMassDispatchConfig({ metaWabaId: 'waba', metaPhoneNumberId: 'phone', metaAccessToken: '' }), false)
  assert.equal(hasMetaMassDispatchConfig({ whatsappProvider: 'meta', metaWabaId: 'waba', metaPhoneNumberId: 'phone', metaAccessToken: 'token' }), true)
  assert.match(importRoute, /canUseMassDispatch: hasMetaMassDispatchConfig\(config\)/)
  assert.match(dispatchRoute, /Disparo em massa exige Meta Cloud API configurada/)
  assert.doesNotMatch(page, /metaAccessToken|metaWabaId|metaPhoneNumberId/)
})
