import { bench, describe, expect } from 'vitest'
import { FormStore } from '../../src/core/store.js'
import { generateFormData } from './utils/benchmark-helpers.js'

export let result: unknown
const timing = { warmupTime: 100, time: 300 }
console.info(`Runtime: Node.js ${process.versions.node}, ${process.platform}/${process.arch}`)

describe('Unchanged scalar updates', () => {
  for (const size of [100, 1_000, 10_000]) {
    const store = new FormStore(generateFormData(size))
    const original = store.getInternalValues()
    store.setValue('field0', 'value0')
    expect(store.getInternalValues()).toBe(original)

    bench(`${size} flat fields`, () => {
      store.setValue('field0', 'value0')
      result = store.getInternalValue('field0')
    }, timing)
  }

  const nested = new FormStore({
    items: Array.from({ length: 10_000 }, (_, index) => ({ value: index })),
  })
  bench('one unchanged item in a 10k-item array', () => {
    nested.setValue('items.5000.value', 5_000)
    result = nested.getInternalValue('items.5000.value')
  }, timing)

  const store = new FormStore(generateFormData(1_000))
  bench('batch 100 unchanged fields in a 1k-field store', () => {
    store.batch(() => {
      for (let index = 0; index < 100; index++) {
        store.setValue(`field${index}`, `value${index}`)
      }
    })
    result = store.getInternalValue('field99')
  }, timing)
})

describe('Changed updates and construction', () => {
  const values = generateFormData(1_000)
  const store = new FormStore(values)
  let version = 0
  bench('change one field in a 1k-field store', () => {
    store.setValue('field0', `changed-${version++}`)
    result = store.getInternalValue('field0')
  }, timing)

  bench('create a 1k-field store', () => {
    result = new FormStore(values)
  }, timing)
})
