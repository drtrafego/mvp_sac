import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

class FakeAuthError extends Error { readonly status = 401 }
class FakeForbiddenError extends Error { readonly status = 403 }

let role: 'membro' | 'admin' | 'platform_admin' = 'membro'
let selectedCompany = 1

mock.module('@/lib/auth', {
  namedExports: {
    AuthError: FakeAuthError,
    ForbiddenError: FakeForbiddenError,
    requireCompanyRole: async () => {
      if (role === 'membro') throw new FakeForbiddenError('Acesso negado: requer administrador da empresa')
      return { company: { id: selectedCompany, slug: `tenant-${selectedCompany}` }, role }
    },
  },
})

const guardModule = import('../src/lib/mass-dispatch-admin')

test('membro recebe 403 antes de qualquer estado de Meta ou lote', async () => {
  role = 'membro'
  const { requireMassDispatchAdmin } = await guardModule
  const result = await requireMassDispatchAdmin()
  assert.ok('response' in result && result.response)
  assert.equal(result.response?.status, 403)
})

test('Admin do tenant recebe acesso 200 lógico no tenant selecionado', async () => {
  role = 'admin'
  selectedCompany = 7
  const { requireMassDispatchAdmin } = await guardModule
  const result = await requireMassDispatchAdmin()
  assert.ok('access' in result)
  assert.equal(result.access?.role, 'admin')
  assert.equal(result.access?.company.id, 7)
})

test('Super Admin global mantém acesso ao tenant selecionado, sem trocar company por input', async () => {
  role = 'platform_admin'
  selectedCompany = 9
  const { requireMassDispatchAdmin } = await guardModule
  const result = await requireMassDispatchAdmin()
  assert.ok('access' in result)
  assert.equal(result.access?.role, 'platform_admin')
  assert.equal(result.access?.company.id, 9)
})
