// The dashboard's read key in the tab's sessionStorage.

import { expect, test } from 'vitest'
import { forgetKey, saveKey, savedKey } from '../app/key-store.ts'

/** A Storage with only the methods the key store calls. */
function memoryStorage() {
  const items = new Map<string, string>()
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => { items.set(k, v) },
    removeItem: (k: string) => { items.delete(k) },
    items,
  }
}

/** A Storage that refuses every call, as some private windows do. */
const refusing = {
  getItem: () => { throw new DOMException('denied', 'SecurityError') },
  setItem: () => { throw new DOMException('denied', 'SecurityError') },
  removeItem: () => { throw new DOMException('denied', 'SecurityError') },
}

test('a saved key is read back until it is forgotten', () => {
  const store = memoryStorage()
  expect(savedKey(store)).toBe('')
  saveKey(store, 'h4a_read_abc')
  expect(savedKey(store)).toBe('h4a_read_abc')
  forgetKey(store)
  expect(savedKey(store)).toBe('')
  expect(store.items.size).toBe(0)
})

test('the key store uses one entry and leaves the period entry alone', () => {
  const store = memoryStorage()
  store.setItem('h4a-period', 'days=30')
  saveKey(store, 'k1')
  saveKey(store, 'k2')
  expect([...store.items.keys()].sort()).toEqual(['h4a-period', 'h4a-read-key'])
  forgetKey(store)
  expect([...store.items.entries()]).toEqual([['h4a-period', 'days=30']])
})

test('without storage the key is not kept, and nothing throws', () => {
  for (const store of [refusing, undefined]) {
    expect(() => saveKey(store, 'k')).not.toThrow()
    expect(savedKey(store)).toBe('')
    expect(() => forgetKey(store)).not.toThrow()
  }
})

test('failed removal overwrites the key or reports failure', () => {
  const store = memoryStorage()
  saveKey(store, 'synthetic')
  store.removeItem = refusing.removeItem
  expect(forgetKey(store)).toBe(true)
  expect(savedKey(store)).toBe('')
  expect(forgetKey(refusing)).toBe(false)
})
