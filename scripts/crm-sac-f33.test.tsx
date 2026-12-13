import assert from 'node:assert/strict'
import { mock, test, type TestContext } from 'node:test'
import React, { isValidElement, type ReactNode } from 'react'

// Executa os handlers do selo com estado entre renders, sem montar os filhos.
let slots: unknown[] = []
let cursor = 0

function useSlot<T>(initial: () => T): [T, (next: T) => void] {
  const index = cursor++
  if (!(index in slots)) slots[index] = initial()
  return [slots[index] as T, next => { slots[index] = next }]
}

function useState<T>(initial: T | (() => T)) {
  const [value, set] = useSlot(() => typeof initial === 'function' ? (initial as () => T)() : initial)
  const index = cursor - 1
  return [value, (next: React.SetStateAction<T>) => set(typeof next === 'function' ? (next as (value: T) => T)(slots[index] as T) : next)]
}

const mockModule = (mock as unknown as { module: (id: string, options: { namedExports: object }) => void }).module.bind(mock)
mockModule('react', { namedExports: {
  ...React,
  useState,
  useRef: <T,>(current: T) => useSlot(() => ({ current }))[0],
  useEffect: () => {},
} })
mockModule('react-dom', { namedExports: { createPortal: (node: ReactNode) => node } })

type Props = { children?: ReactNode; [key: string]: unknown }

function render(component: () => ReactNode) {
  cursor = 0
  return component()
}

function* elements(node: ReactNode): Generator<React.ReactElement<Props>> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child)
  } else if (isValidElement<Props>(node)) {
    yield node
    yield* elements(node.props.children)
  }
}

function find(node: ReactNode, match: (element: React.ReactElement<Props>) => boolean) {
  const element = Array.from(elements(node)).find(match)
  assert.ok(element, 'controle esperado no componente')
  return element.props
}

function content(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(content).join('')
  if (isValidElement<Props>(node)) return content(node.props.children)
  return typeof node === 'string' || typeof node === 'number' ? String(node) : ''
}

function stubGlobal(t: TestContext, key: 'document' | 'window', value: object) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { configurable: true, value })
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else Reflect.deleteProperty(globalThis, key)
  })
}

test('selo reaberto mantém a resposta mais recente quando a primeira termina por último', async t => {
  slots = []
  const { LeadOriginBadgeButton } = await import('../src/components/pipeline/lead-card-tools')
  stubGlobal(t, 'document', { body: {} })
  stubGlobal(t, 'window', { innerWidth: 800, innerHeight: 600 })
  const requests: Array<(response: Response) => void> = []
  t.mock.method(globalThis, 'fetch', (url: string) => {
    assert.equal(url, '/api/inbox/7/origin')
    return new Promise<Response>(resolve => requests.push(resolve))
  })
  const ui = () => render(() => LeadOriginBadgeButton({ leadId: 7, children: 'Selo', onOpenHistory() {} }))
  const click = () => (find(ui(), e => e.props['data-testid'] === 'lead-origin-badge').onClick as (event: object) => Promise<void>)({
    stopPropagation() {}, currentTarget: { getBoundingClientRect: () => ({ top: 60, bottom: 90, left: 20 }) },
  })
  const origin = (title: string) => Response.json({ details: { origin: { kind: 'entrada', title, rows: [], notes: [], paid: false }, timeline: [] } })

  const first = click()
  await click()
  const second = click()
  assert.equal(requests.length, 2)
  requests[1](origin('Origem atual'))
  await second
  assert.match(content(ui()), /Origem atual/)
  requests[0](origin('Origem antiga'))
  await first
  assert.match(content(ui()), /Origem atual/)
  assert.doesNotMatch(content(ui()), /Origem antiga/)
})
