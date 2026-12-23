import { afterEach, describe, expect, it, vi } from 'vitest'
import { FormStore } from '../store.js'

afterEach(() => vi.restoreAllMocks())

describe('unchanged scalar updates', () => {
  it('preserves values, field snapshots, validation, and subscriptions', () => {
    const values = { text: 'same', number: 1, boolean: false, nil: null, absent: undefined, bigint: 1n, nan: NaN }
    const store = new FormStore(values)
    store.setError('text', 'Existing error')
    store.setTouched('text', true)
    const validation = store.startValidation('text')
    const root = store.getInternalValues()
    const snapshot = store.getValues()
    const field = store.getFieldState('text')
    const callback = vi.fn()
    store.subscribe('text', callback)
    store.subscribeToField('text', callback)
    store.subscribeToStore(callback)

    for (const [key, value] of Object.entries(values)) {
      store.setValue(key as keyof typeof values, value)
    }

    expect(store.getInternalValues()).toBe(root)
    expect(store.getValues()).toBe(snapshot)
    expect(store.getFieldState('text')).toBe(field)
    expect(store.isDirty()).toBe(false)
    expect(store.isFieldValidating('text')).toBe(true)
    expect(validation.signal.aborted).toBe(false)
    expect(callback).not.toHaveBeenCalled()
  })

  it('does not enumerate unrelated fields, including after a real scalar update', () => {
    const store = new FormStore(Object.fromEntries(
      Array.from({ length: 10_000 }, (_, index) => [`field${index}`, 'value'])
    ))
    store.setValue('field1', 'changed')
    const root = store.getInternalValues()
    const ownKeys = vi.spyOn(Reflect, 'ownKeys')
    store.setValue('field0', 'value')
    expect(ownKeys).not.toHaveBeenCalled()
    expect(store.getInternalValues()).toBe(root)
    expect(store.isDirty()).toBe(true)
  })

  it('skips nested scalar writes in arrays and null-prototype records', () => {
    const record = Object.assign(Object.create(null) as { value: string }, { value: 'same' })
    const store = new FormStore({ items: [{ value: 'same' }], record })
    const root = store.getInternalValues()
    const ownKeys = vi.spyOn(Reflect, 'ownKeys')
    store.setValue('items.0.value', 'same')
    store.setValue('record.value', 'same')
    expect(ownKeys).not.toHaveBeenCalled()
    expect(store.getInternalValues()).toBe(root)
  })

  it('keeps the fast path after an ordinary object replacement and reset', () => {
    const store = new FormStore({ data: { value: 1 } })
    store.setValue('data', { value: 2 })
    const ownKeys = vi.spyOn(Reflect, 'ownKeys')
    store.setValue('data.value', 2)
    expect(ownKeys).not.toHaveBeenCalled()

    store.reset()
    ownKeys.mockClear()
    store.setValue('data.value', 1)
    expect(ownKeys).not.toHaveBeenCalled()
  })

  it('treats negative zero as a change', () => {
    const store = new FormStore({ number: 0 })
    const callback = vi.fn()
    store.subscribe('number', callback)
    store.setValue('number', -0)
    expect(Object.is(store.getValue('number'), -0)).toBe(true)
    expect(store.isDirty()).toBe(true)
    expect(callback).toHaveBeenCalledTimes(1)
    store.setValue('number', -0)
    expect(callback).toHaveBeenCalledTimes(1)
  })

  it('creates missing undefined properties and fills sparse array holes', () => {
    const store = new FormStore<{ optional?: string; nested: { optional?: string }; items: Array<string | undefined> }>({
      nested: {},
      items: new Array<string | undefined>(2),
    })
    store.setValue('optional', undefined)
    store.setValue('nested.optional', undefined)
    store.setValue('items.0', undefined)
    expect(Object.hasOwn(store.getInternalValues(), 'optional')).toBe(true)
    expect(Object.hasOwn(store.getInternalValues().nested, 'optional')).toBe(true)
    expect(0 in store.getInternalValues().items).toBe(true)
    expect(1 in store.getInternalValues().items).toBe(false)
    expect(store.isDirty()).toBe(true)
  })

  it('preserves invalid-path and unsupported-value errors', () => {
    const store = new FormStore<any>({ items: [undefined], value: 1 })
    for (const path of ['__proto__.missing', 'constructor.missing', 'prototype.missing']) {
      expect(() => store.setValue(path, undefined)).toThrow('Unsafe form field path')
    }
    for (const path of ['items.-1', 'items.01', 'items.4294967295']) {
      expect(() => store.setValue(path, undefined)).toThrow('Invalid array index')
    }
    expect(() => store.setValue('items.length', 1)).toThrow('Invalid array index')
    expect(() => store.setValue('value.child', undefined)).toThrow('Cannot traverse non-object')
    expect(() => store.setValue('value', Symbol('unsupported'))).toThrow('cannot contain symbols or functions')
    expect(() => store.setValue('value', () => 1)).toThrow('cannot contain symbols or functions')
  })

  it('still detaches shared ancestors when a scalar value is equal', () => {
    const shared = { value: 1 }
    const store = new FormStore({ left: shared, right: shared })
    const callback = vi.fn()
    store.subscribeToStore(callback)
    store.setValue('left.value', 1)
    expect(store.getInternalValues().left).not.toBe(store.getInternalValues().right)
    expect(store.isDirty()).toBe(true)
    expect(callback).toHaveBeenCalledTimes(1)
  })

  it('preserves array copy errors from custom metadata', () => {
    for (const key of ['slice', 'constructor']) {
      const items = Object.assign([1], { [key]: 0 })
      const store = new FormStore({ items })
      expect(() => store.setValue('items.0', 1)).toThrow(TypeError)
    }
  })

  it('preserves cycle topology changes on equal root scalar writes', () => {
    const values: { value: number; self?: unknown } = { value: 1 }
    values.self = values
    const store = new FormStore<any>(values)
    const root = store.getInternalValues()
    store.setValue('value', 1)
    expect(store.getInternalValues()).not.toBe(root)
    expect(store.getInternalValues().self).toBe(root)
    expect(store.isDirty()).toBe(true)
  })

  it('tracks shared values reached through symbol metadata', () => {
    const shared = { value: 1 }
    const metadata = Symbol('metadata')
    const store = new FormStore({ data: shared, [metadata]: shared })
    store.setValue('data.value', 1)
    expect(store.getInternalValues().data).not.toBe(store.getInternalValues()[metadata])
    expect(store.isDirty()).toBe(true)
  })

  it('uses the full comparison after shared values enter through setValue', () => {
    const store = new FormStore({ data: { left: { value: 1 }, right: { value: 1 } } })
    const shared = { value: 2 }
    store.setValue('data', { left: shared, right: shared })
    expect(store.getInternalValues().data.left).toBe(store.getInternalValues().data.right)
    store.setValue('data.left.value', 2)
    expect(store.getInternalValues().data.left).not.toBe(store.getInternalValues().data.right)
  })

  it('uses the full comparison after array remapping creates an alias', () => {
    const store = new FormStore({ items: [{ value: 1 }] })
    const item = store.getInternalValue('items.0')
    store.setArrayValue('items', [item, item], [0, 0])
    expect(store.getInternalValues().items[0]).toBe(store.getInternalValues().items[1])
    store.setValue('items.0.value', 1)
    expect(store.getInternalValues().items[0]).not.toBe(store.getInternalValues().items[1])
  })

  it('does not restore the fast path after a reentrant ingress getter creates aliases', () => {
    const store = new FormStore({
      container: { value: 0 },
      other: { left: { value: 1 }, right: { value: 1 } },
    })
    const shared = { value: 1 }
    store.setValue('container', {
      get value() {
        store.setValue('other', { left: shared, right: shared })
        return 2
      },
    })
    expect(store.getInternalValues().other.left).toBe(store.getInternalValues().other.right)
    store.setValue('other.left.value', 1)
    expect(store.getInternalValues().other.left).not.toBe(store.getInternalValues().other.right)
  })

  it('uses the full comparison for computed values and opaque containers', () => {
    const shared = { value: 1 }
    const compute = vi.fn(() => ({ left: shared, right: shared }))
    const store = new FormStore({ input: 1, data: { left: shared, right: shared } }, {
      data: compute,
    })
    const root = store.getInternalValues()
    store.setValue('data.left.value', 1)
    expect(compute).toHaveBeenCalledTimes(2)
    expect(store.getInternalValues()).not.toBe(root)
    expect(store.getInternalValues().data.left).toBe(store.getInternalValues().data.right)

    const mapped = new FormStore({ data: shared, map: new Map([['key', shared]]) })
    const mappedRoot = mapped.getInternalValues()
    const ownKeys = vi.spyOn(Reflect, 'ownKeys')
    mapped.setValue('data.value', 1)
    expect(ownKeys).toHaveBeenCalled()
    expect(mapped.getInternalValues()).toBe(mappedRoot)
    expect(mapped.isDirty()).toBe(false)
  })

  it('preserves intermediate snapshots and batches only real notifications', () => {
    const store = new FormStore({ first: 'initial', second: 'initial' })
    const callback = vi.fn()
    store.subscribeToStore(callback)
    const before = store.getValues()
    store.batch(() => {
      store.setValue('first', 'initial')
      expect(store.getValues()).toBe(before)
      store.setValue('first', 'changed')
      const intermediate = store.getValues()
      store.batch(() => {
        store.setValue('first', 'changed')
        expect(store.getValues()).toBe(intermediate)
        store.setValue('second', 'changed')
      })
      expect(intermediate.second).toBe('initial')
      expect(store.getValue('second')).toBe('changed')
      expect(callback).not.toHaveBeenCalled()
    })
    expect(before.first).toBe('initial')
    expect(callback).toHaveBeenCalledTimes(1)

    callback.mockClear()
    store.batch(() => {
      store.setValue('first', 'changed')
      store.setValue('second', 'changed')
    })
    expect(callback).not.toHaveBeenCalled()
  })
})
