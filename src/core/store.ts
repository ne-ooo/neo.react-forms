/**
 * Form state store with field-level subscriptions
 *
 * This is the core that enables:
 * - Field-level re-renders (1 component per change vs Formik's 30+)
 * - Isolated updates (only subscribed fields update)
 * - Predictable state management
 *
 * Key innovation: Uses a subscription model where each field
 * subscribes to its own state, preventing unnecessary re-renders.
 */

import type {
  DeepReadonly,
  Path,
  ValueAtPath,
  FieldState,
  SubscriptionCallback,
  SupportedFormValues,
  Unsubscribe,
} from '../types.js'
import {
  cloneFormValue,
  copyEnumerableArrayMetadata,
  createCachedImmutableSnapshot,
  createCachedLazyImmutableSnapshot,
  createLazyImmutableSnapshot,
  registerEnumerableArrayMetadataKey,
} from '../utils/immutable.js'

export type FormStoreSlice =
  | 'values'
  | 'errors'
  | 'valid'
  | 'touched'
  | 'dirty'
  | 'validating'
  | 'submission'

type StoreSubscriptionCallback = (changedSlices: ReadonlySet<FormStoreSlice>) => void
type InternalFieldSubscriptionCallback = () => void

/** @internal Token tracking per-field staleness for a synchronous validation. */
export interface SyncValidationToken {
  readonly name: string
  stale: boolean
  aborted: boolean
}

interface SubscriptionNode {
  children: Map<string, SubscriptionNode>
  path?: string
}

function createSubscriptionNode(): SubscriptionNode {
  return { children: new Map() }
}

/**
 * Get value at a nested path
 *
 * @param obj - Object to get value from
 * @param path - Dot-separated path (e.g., "user.profile.name")
 * @returns Value at path or undefined
 *
 * @example
 * getValueByPath({ user: { name: "John" } }, "user.name") // "John"
 */
export function getValueByPath<T>(obj: T, path: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') {
    return undefined
  }
  const firstDot = path.indexOf('.')
  if (firstDot === -1) {
    return (obj as Record<string, unknown>)[path]
  }

  let value: unknown = (obj as Record<string, unknown>)[path.slice(0, firstDot)]
  let start = firstDot + 1
  const len = path.length

  while (start <= len) {
    if (value === null || value === undefined || typeof value !== 'object') {
      return undefined
    }
    const nextDot = path.indexOf('.', start)
    if (nextDot === -1) {
      return (value as Record<string, unknown>)[path.slice(start)]
    }
    value = (value as Record<string, unknown>)[path.slice(start, nextDot)]
    start = nextDot + 1
  }

  return value
}

function cloneShallowContainer(
  current: object
): Record<PropertyKey, unknown> | unknown[] {
  const prototype = Object.getPrototypeOf(current)
  if (Array.isArray(current)) {
    const clone = current.slice()
    copyEnumerableArrayMetadata(current, clone)
    return clone
  }
  if (prototype === Object.prototype) {
    return { ...(current as Record<PropertyKey, unknown>) }
  }
  if (prototype === null) {
    return Object.assign(
      Object.create(null) as Record<PropertyKey, unknown>,
      current
    )
  }

  const clone = Object.create(prototype) as Record<PropertyKey, unknown>
  for (const property of Reflect.ownKeys(current)) {
    if (!Object.prototype.propertyIsEnumerable.call(current, property)) continue
    Object.defineProperty(clone, property, {
      configurable: true,
      enumerable: true,
      value: Reflect.get(current, property),
      writable: true,
    })
  }
  return clone
}

/**
 * Set value at a nested path (immutably)
 *
 * @param obj - Object to set value in
 * @param path - Dot-separated path
 * @param value - Value to set
 * @returns New object with updated value
 *
 * @example
 * setValueByPath({ user: { name: "John" } }, "user.name", "Jane")
 * // { user: { name: "Jane" } }
 */
export function setValueByPath<T>(obj: T, path: string, value: unknown): T {
  const firstDot = path.indexOf('.')
  if (firstDot === -1) {
    if (!path) return obj
    if (path === '__proto__' || path === 'prototype' || path === 'constructor') {
      throw new Error(`Unsafe form field path: ${path}`)
    }
    if (Array.isArray(obj) && !isCanonicalArrayIndex(path)) {
      throw new Error(`Invalid array index in form field path: ${path}`)
    }
    const clone: Record<PropertyKey, unknown> | unknown[] =
      obj !== null && typeof obj === 'object'
        ? cloneShallowContainer(obj)
        : isCanonicalArrayIndex(path)
          ? []
          : {}
    ;(clone as Record<string, unknown>)[path] = value
    if (Array.isArray(clone)) registerEnumerableArrayMetadataKey(clone, path)
    return clone as T
  }

  const keys = path.split('.')
  if (keys.length === 0 || keys.some((key) => !key)) {
    return obj
  }

  if (keys.some((key) => key === '__proto__' || key === 'prototype' || key === 'constructor')) {
    throw new Error(`Unsafe form field path: ${path}`)
  }

  const setAtPath = (current: unknown, index: number): unknown => {
    const key = keys[index]
    if (key === undefined) return current
    if (Array.isArray(current) && !isCanonicalArrayIndex(key)) {
      throw new Error(`Invalid array index in form field path: ${key}`)
    }
    if (
      current !== null &&
      current !== undefined &&
      typeof current !== 'object' &&
      keys.length > 1
    ) {
      throw new Error(`Cannot traverse non-object form field path: ${path}`)
    }

    const clone: Record<PropertyKey, unknown> | unknown[] =
      current !== null && typeof current === 'object'
        ? cloneShallowContainer(current)
        : isCanonicalArrayIndex(key)
          ? []
          : {}

    if (index === keys.length - 1) {
      ;(clone as Record<string, unknown>)[key] = value
      if (Array.isArray(clone)) registerEnumerableArrayMetadataKey(clone, key)
      return clone
    }

    const nextKey = keys[index + 1]
    const currentChild =
      current !== null && typeof current === 'object'
        ? (current as Record<string, unknown>)[key]
        : undefined
    const fallback = nextKey !== undefined && isCanonicalArrayIndex(nextKey) ? [] : {}
    ;(clone as Record<string, unknown>)[key] = setAtPath(currentChild ?? fallback, index + 1)
    return clone
  }

  return setAtPath(obj, 0) as T
}

function isProxyableObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value)
  return Array.isArray(value) || prototype === Object.prototype || prototype === null
}

function cloneIngressValue<Value>(value: Value): Value {
  return cloneFormValue(value)
}

function isPrimitiveValue(value: unknown): boolean {
  return value === null || (typeof value !== 'object' && typeof value !== 'function')
}

const MISSING_PATH = Symbol('missing-path')

function parseCanonicalArrayIndex(key: string): number {
  const len = key.length
  if (len === 0 || len > 10) return -1
  const first = key.charCodeAt(0)
  if (first === 48) return len === 1 ? 0 : -1
  if (first < 49 || first > 57) return -1
  let value = first - 48
  for (let i = 1; i < len; i++) {
    const c = key.charCodeAt(i)
    if (c < 48 || c > 57) return -1
    value = value * 10 + (c - 48)
  }
  return value <= 4_294_967_294 ? value : -1
}

/** Match only existing, valid own paths and return the value in a single traversal. */
function readOwnValueByPath(value: unknown, path: string): unknown {
  const len = path.length
  if (len === 0) return MISSING_PATH
  const firstDot = path.indexOf('.')
  if (firstDot === -1) {
    if (
      path === '__proto__' || path === 'prototype' || path === 'constructor' ||
      value === null || typeof value !== 'object'
    ) {
      return MISSING_PATH
    }
    if (Array.isArray(value)) {
      const idx = parseCanonicalArrayIndex(path)
      if (idx < 0 || idx >= value.length || !Object.hasOwn(value, idx)) {
        return MISSING_PATH
      }
      return value[idx]
    }
    if (!Object.hasOwn(value, path)) return MISSING_PATH
    return (value as Record<string, unknown>)[path]
  }

  let start = 0
  while (start <= len) {
    const nextDot = path.indexOf('.', start)
    const key = nextDot === -1 ? path.slice(start) : path.slice(start, nextDot)
    if (
      !key || key === '__proto__' || key === 'prototype' || key === 'constructor' ||
      value === null || typeof value !== 'object'
    ) {
      return MISSING_PATH
    }
    if (Array.isArray(value)) {
      const idx = parseCanonicalArrayIndex(key)
      if (idx < 0 || idx >= value.length || !Object.hasOwn(value, idx)) {
        return MISSING_PATH
      }
      value = value[idx]
    } else {
      if (!Object.hasOwn(value, key)) return MISSING_PATH
      value = (value as Record<string, unknown>)[key]
    }
    if (nextDot === -1) return value
    start = nextDot + 1
  }
  return value
}

interface EqualityBucketContext {
  nextPrototypeId: number
  nextSymbolId: number
  prototypeIds: WeakMap<object, number>
  symbolIds: Map<symbol, number>
}

function createEqualityBucketContext(): EqualityBucketContext {
  return {
    nextPrototypeId: 1,
    nextSymbolId: 1,
    prototypeIds: new WeakMap(),
    symbolIds: new Map(),
  }
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1

function getBinaryEqualityHash(
  buffer: ArrayBufferLike,
  byteOffset: number,
  byteLength: number
): string {
  let hash = 2166136261
  const wordLength = Math.floor(byteLength / 4)
  const wordBytes = wordLength * 4
  if (byteOffset % 4 === 0) {
    const words = new Uint32Array(buffer, byteOffset, wordLength)
    for (let index = 0; index < words.length; index++) {
      hash = Math.imul(hash ^ (words[index] ?? 0), 16777619)
    }
  } else {
    const view = new DataView(buffer, byteOffset, wordBytes)
    for (let index = 0; index < wordBytes; index += 4) {
      hash = Math.imul(hash ^ view.getUint32(index, IS_LITTLE_ENDIAN), 16777619)
    }
  }
  const tail = new Uint8Array(buffer, byteOffset + wordBytes, byteLength - wordBytes)
  for (const byte of tail) hash = Math.imul(hash ^ byte, 16777619)
  return (hash >>> 0).toString(36)
}

function getEqualityBucket(
  value: unknown,
  context: EqualityBucketContext,
  active = new WeakSet<object>()
): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'undefined': return 'undefined'
    case 'boolean': return value ? 'boolean:1' : 'boolean:0'
    case 'number':
      return Number.isNaN(value)
        ? 'number:NaN'
        : Object.is(value, -0)
          ? 'number:-0'
          : `number:${value}`
    case 'bigint': return `bigint:${value}`
    case 'string': return `string:${JSON.stringify(value)}`
    case 'symbol': {
      let id = context.symbolIds.get(value)
      if (id === undefined) {
        id = context.nextSymbolId++
        context.symbolIds.set(value, id)
      }
      return `symbol:${id}`
    }
    case 'function': return 'function'
  }

  const prototype = Object.getPrototypeOf(value) as object | null
  let prototypeId = 0
  if (prototype) {
    const existingId = context.prototypeIds.get(prototype)
    if (existingId !== undefined) {
      prototypeId = existingId
    } else {
      prototypeId = context.nextPrototypeId++
      context.prototypeIds.set(prototype, prototypeId)
    }
  }

  let base = `object:${prototypeId}`
  if (value instanceof Date) base = `date:${value.getTime()}:${prototypeId}`
  else if (value instanceof RegExp) {
    base = `regexp:${value.source}:${value.flags}:${value.lastIndex}:${prototypeId}`
  } else if (value instanceof Error) {
    base = `error:${value.name}:${value.message}:${value.stack ?? ''}:${prototypeId}`
  } else if (value instanceof Map) base = `map:${value.size}:${prototypeId}`
  else if (value instanceof Set) base = `set:${value.size}:${prototypeId}`
  else if (value instanceof ArrayBuffer) {
    base = `buffer:${value.byteLength}:${getBinaryEqualityHash(
      value,
      0,
      value.byteLength
    )}:${prototypeId}`
  } else if (ArrayBuffer.isView(value)) {
    base = `view:${value.byteLength}:${getBinaryEqualityHash(
      value.buffer,
      value.byteOffset,
      value.byteLength
    )}:${prototypeId}`
  } else if (Array.isArray(value)) base = `array:${value.length}:${prototypeId}`

  if (active.has(value)) return base
  active.add(value)
  let semanticEntries: string[] = []
  if (value instanceof Error && 'cause' in value) {
    semanticEntries = [
      `cause=${getEqualityBucket(value.cause, context, active)}`,
    ]
  } else if (value instanceof Map) {
    semanticEntries = Array.from(value.entries(), ([key, entry]) =>
      `${getEqualityBucket(key, context, active)}=>${getEqualityBucket(
        entry,
        context,
        active
      )}`
    ).sort()
  } else if (value instanceof Set) {
    semanticEntries = Array.from(value, (entry) =>
      getEqualityBucket(entry, context, active)
    ).sort()
  }
  const keys = (ArrayBuffer.isView(value)
    ? Object.getOwnPropertySymbols(value)
    : Reflect.ownKeys(value)
  )
    .filter((key) => Object.prototype.propertyIsEnumerable.call(value, key))
    .map((key) => {
      if (typeof key === 'string') return { key, token: `key:${JSON.stringify(key)}` }
      let id = context.symbolIds.get(key)
      if (id === undefined) {
        id = context.nextSymbolId++
        context.symbolIds.set(key, id)
      }
      return { key, token: `symbol-key:${id}` }
    })
    .sort((left, right) => left.token.localeCompare(right.token))
  const properties = keys.map(({ key, token }) =>
    `${token}=${getEqualityBucket(
      (value as Record<PropertyKey, unknown>)[key],
      context,
      active
    )}`
  )
  active.delete(value)
  return `${base}[${semanticEntries.join('|')}]{${properties.join('|')}}`
}

function areBinaryRegionsEqual(
  leftBuffer: ArrayBufferLike,
  leftOffset: number,
  rightBuffer: ArrayBufferLike,
  rightOffset: number,
  byteLength: number
): boolean {
  const wordLength = Math.floor(byteLength / Uint32Array.BYTES_PER_ELEMENT)
  const wordBytes = wordLength * Uint32Array.BYTES_PER_ELEMENT

  if (leftOffset % 4 === 0 && rightOffset % 4 === 0) {
    const leftWords = new Uint32Array(leftBuffer, leftOffset, wordLength)
    const rightWords = new Uint32Array(rightBuffer, rightOffset, wordLength)
    for (let index = 0; index < wordLength; index++) {
      if (leftWords[index] !== rightWords[index]) return false
    }
  } else {
    const leftView = new DataView(leftBuffer, leftOffset, wordBytes)
    const rightView = new DataView(rightBuffer, rightOffset, wordBytes)
    for (let index = 0; index < wordBytes; index += 4) {
      if (leftView.getUint32(index) !== rightView.getUint32(index)) return false
    }
  }

  const leftTail = new Uint8Array(leftBuffer, leftOffset + wordBytes, byteLength - wordBytes)
  const rightTail = new Uint8Array(
    rightBuffer,
    rightOffset + wordBytes,
    byteLength - wordBytes
  )
  for (let index = 0; index < leftTail.length; index++) {
    if (leftTail[index] !== rightTail[index]) return false
  }
  return true
}

function isCanonicalArrayIndex(key: PropertyKey): boolean {
  if (typeof key !== 'string') return false
  const len = key.length
  if (len === 0 || len > 10) return false
  const first = key.charCodeAt(0)
  if (first === 48) return len === 1
  if (first < 49 || first > 57) return false
  for (let i = 1; i < len; i++) {
    const c = key.charCodeAt(i)
    if (c < 48 || c > 57) return false
  }
  return len < 10 || Number(key) <= 4_294_967_294
}

interface EqualityState {
  binaryBufferLeftToRight: WeakMap<object, object>
  binaryBufferMappings: Array<[object, object, number]>
  binaryBufferOffsetDeltas: WeakMap<object, number>
  binaryBufferRightToLeft: WeakMap<object, object>
  leftToRight: WeakMap<object, object>
  mappings: Array<[object, object]>
  parent?: EqualityState
  rightToLeft: WeakMap<object, object>
}

function createEqualityState(parent?: EqualityState): EqualityState {
  return parent
    ? {
        binaryBufferLeftToRight: new WeakMap(),
        binaryBufferMappings: [],
        binaryBufferOffsetDeltas: new WeakMap(),
        binaryBufferRightToLeft: new WeakMap(),
        leftToRight: new WeakMap(),
        mappings: [],
        parent,
        rightToLeft: new WeakMap(),
      }
    : {
        binaryBufferLeftToRight: new WeakMap(),
        binaryBufferMappings: [],
        binaryBufferOffsetDeltas: new WeakMap(),
        binaryBufferRightToLeft: new WeakMap(),
        leftToRight: new WeakMap(),
        mappings: [],
        rightToLeft: new WeakMap(),
      }
}

function getMappedBinaryBuffer(
  state: EqualityState,
  value: object,
  direction: 'left' | 'right'
): object | undefined {
  let current: EqualityState | undefined = state
  while (current) {
    const mapped = direction === 'left'
      ? current.binaryBufferLeftToRight.get(value)
      : current.binaryBufferRightToLeft.get(value)
    if (mapped !== undefined) return mapped
    current = current.parent
  }
  return undefined
}

function getBinaryBufferOffsetDelta(
  state: EqualityState,
  left: object
): number | undefined {
  let current: EqualityState | undefined = state
  while (current) {
    const delta = current.binaryBufferOffsetDeltas.get(left)
    if (delta !== undefined) return delta
    current = current.parent
  }
  return undefined
}

function mapBinaryBufferTopology(
  state: EqualityState,
  left: ArrayBufferLike,
  right: ArrayBufferLike,
  offsetDelta: number
): boolean {
  const leftObject = left as object
  const rightObject = right as object
  const mappedRight = getMappedBinaryBuffer(state, leftObject, 'left')
  if (mappedRight !== undefined) {
    return (
      mappedRight === rightObject &&
      getBinaryBufferOffsetDelta(state, leftObject) === offsetDelta
    )
  }
  const mappedLeft = getMappedBinaryBuffer(state, rightObject, 'right')
  if (mappedLeft !== undefined) return false
  state.binaryBufferLeftToRight.set(leftObject, rightObject)
  state.binaryBufferRightToLeft.set(rightObject, leftObject)
  state.binaryBufferOffsetDeltas.set(leftObject, offsetDelta)
  state.binaryBufferMappings.push([leftObject, rightObject, offsetDelta])
  return true
}

function getMappedEqualityObject(
  state: EqualityState,
  value: object,
  direction: 'left' | 'right'
): object | undefined {
  let current: EqualityState | undefined = state
  while (current) {
    const mapped = direction === 'left'
      ? current.leftToRight.get(value)
      : current.rightToLeft.get(value)
    if (mapped !== undefined) return mapped
    current = current.parent
  }
  return undefined
}

function addEqualityMapping(
  state: EqualityState,
  left: object,
  right: object
): void {
  state.leftToRight.set(left, right)
  state.rightToLeft.set(right, left)
  state.mappings.push([left, right])
}

function commitEqualityState(source: EqualityState, target: EqualityState): void {
  for (const [left, right] of source.mappings) {
    if (getMappedEqualityObject(target, left, 'left') === undefined) {
      addEqualityMapping(target, left, right)
    }
  }
  for (const [left, right, offsetDelta] of source.binaryBufferMappings) {
    if (getMappedBinaryBuffer(target, left, 'left') === undefined) {
      target.binaryBufferLeftToRight.set(left, right)
      target.binaryBufferRightToLeft.set(right, left)
      target.binaryBufferOffsetDeltas.set(left, offsetDelta)
      target.binaryBufferMappings.push([left, right, offsetDelta])
    }
  }
}

function haveEqualEnumerableProperties(
  left: object,
  right: object,
  seen: EqualityState,
  skipArrayIndices = false,
  symbolKeysOnly = false
): boolean {
  const leftKeys = (
    symbolKeysOnly ? Object.getOwnPropertySymbols(left) : Reflect.ownKeys(left)
  ).filter(
    (key) =>
      (!skipArrayIndices || !isCanonicalArrayIndex(key)) &&
      Object.prototype.propertyIsEnumerable.call(left, key)
  )
  const rightKeys = (
    symbolKeysOnly ? Object.getOwnPropertySymbols(right) : Reflect.ownKeys(right)
  ).filter(
    (key) =>
      (!skipArrayIndices || !isCanonicalArrayIndex(key)) &&
      Object.prototype.propertyIsEnumerable.call(right, key)
  )
  if (leftKeys.length !== rightKeys.length) return false

  return leftKeys.every(
    (key) =>
      Object.prototype.propertyIsEnumerable.call(right, key) &&
      isDeepEqual(
        (left as Record<PropertyKey, unknown>)[key],
        (right as Record<PropertyKey, unknown>)[key],
        seen
      )
  )
}

function isDeepEqual(
  left: unknown,
  right: unknown,
  seen?: EqualityState
): boolean {
  if (Object.is(left, right)) {
    if (seen && left !== null && typeof left === 'object') {
      if (
        left instanceof ArrayBuffer &&
        !mapBinaryBufferTopology(seen, left, right as ArrayBuffer, 0)
      ) {
        return false
      }
      if (
        ArrayBuffer.isView(left) &&
        !mapBinaryBufferTopology(
          seen,
          left.buffer,
          (right as ArrayBufferView).buffer,
          0
        )
      ) {
        return false
      }
      const mappedRight = getMappedEqualityObject(seen, left, 'left')
      if (mappedRight !== undefined) return mappedRight === right
      const mappedLeft = getMappedEqualityObject(seen, right as object, 'right')
      if (mappedLeft !== undefined) return mappedLeft === left
      addEqualityMapping(seen, left, right as object)
    }
    return true
  }
  if (
    left === null ||
    right === null ||
    typeof left !== 'object' ||
    typeof right !== 'object'
  ) {
    return false
  }

  seen ??= createEqualityState()
  const mappedRight = getMappedEqualityObject(seen, left, 'left')
  if (mappedRight !== undefined) return mappedRight === right
  const mappedLeft = getMappedEqualityObject(seen, right, 'right')
  if (mappedLeft !== undefined) return mappedLeft === left
  addEqualityMapping(seen, left, right)

  if (left instanceof Date || right instanceof Date) {
    return (
      left instanceof Date &&
      right instanceof Date &&
      Object.getPrototypeOf(left) === Object.getPrototypeOf(right) &&
      Object.is(left.getTime(), right.getTime()) &&
      haveEqualEnumerableProperties(left, right, seen)
    )
  }
  if (left instanceof RegExp || right instanceof RegExp) {
    return (
      left instanceof RegExp &&
      right instanceof RegExp &&
      Object.getPrototypeOf(left) === Object.getPrototypeOf(right) &&
      left.source === right.source &&
      left.flags === right.flags &&
      left.lastIndex === right.lastIndex &&
      haveEqualEnumerableProperties(left, right, seen)
    )
  }
  if (left instanceof Error || right instanceof Error) {
    if (!(left instanceof Error) || !(right instanceof Error)) return false
    if (
      Object.getPrototypeOf(left) !== Object.getPrototypeOf(right) ||
      left.name !== right.name ||
      left.message !== right.message ||
      left.stack !== right.stack ||
      !isDeepEqual(left.cause, right.cause, seen)
    ) {
      return false
    }
  }
  if (left instanceof ArrayBuffer || right instanceof ArrayBuffer) {
    if (!(left instanceof ArrayBuffer) || !(right instanceof ArrayBuffer)) return false
    if (!mapBinaryBufferTopology(seen, left, right, 0)) return false
    if (left.byteLength !== right.byteLength) return false
    return (
      areBinaryRegionsEqual(left, 0, right, 0, left.byteLength) &&
      haveEqualEnumerableProperties(left, right, seen)
    )
  }
  if (ArrayBuffer.isView(left) || ArrayBuffer.isView(right)) {
    if (!ArrayBuffer.isView(left) || !ArrayBuffer.isView(right)) return false
    if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false
    if (left.byteLength !== right.byteLength) return false
    if (
      !mapBinaryBufferTopology(
        seen,
        left.buffer,
        right.buffer,
        right.byteOffset - left.byteOffset
      )
    ) {
      return false
    }
    return (
      areBinaryRegionsEqual(
        left.buffer,
        left.byteOffset,
        right.buffer,
        right.byteOffset,
        left.byteLength
      ) &&
      haveEqualEnumerableProperties(left, right, seen, true, true)
    )
  }
  if (left instanceof Map || right instanceof Map) {
    if (
      !(left instanceof Map) ||
      !(right instanceof Map) ||
      Object.getPrototypeOf(left) !== Object.getPrototypeOf(right) ||
      left.size !== right.size
    ) {
      return false
    }
    const leftEntries = Array.from(left.entries())
    const primitiveKeys = leftEntries.every(([key]) => isPrimitiveValue(key))
    const entriesEqual = primitiveKeys
      ? leftEntries.every(([leftKey, leftValue]) => {
          if (!right.has(leftKey)) return false
          const candidateSeen = createEqualityState(seen)
          if (!isDeepEqual(leftValue, right.get(leftKey), candidateSeen)) {
            return false
          }
          commitEqualityState(candidateSeen, seen)
          return true
        })
      : (() => {
          const bucketContext = createEqualityBucketContext()
          const unmatched = new Map<string, Array<[unknown, unknown]>>()
          for (const entry of right.entries()) {
            const bucket = getEqualityBucket(entry[0], bucketContext)
            const entries = unmatched.get(bucket) ?? []
            entries.push(entry)
            unmatched.set(bucket, entries)
          }
          return leftEntries.every(([leftKey, leftValue]) => {
            const bucket = getEqualityBucket(leftKey, bucketContext)
            const candidates = unmatched.get(bucket)
            if (!candidates) return false
            let matchedState: EqualityState | undefined
            const index = candidates.findIndex(([rightKey, rightValue]) => {
              const candidateSeen = createEqualityState(seen)
              const matches = (
                isDeepEqual(leftKey, rightKey, candidateSeen) &&
                isDeepEqual(leftValue, rightValue, candidateSeen)
              )
              if (matches) matchedState = candidateSeen
              return matches
            })
            if (index === -1) return false
            if (matchedState) commitEqualityState(matchedState, seen)
            const last = candidates.pop()
            if (index < candidates.length && last) candidates[index] = last
            if (candidates.length === 0) unmatched.delete(bucket)
            return true
          })
        })()
    return entriesEqual && haveEqualEnumerableProperties(left, right, seen)
  }
  if (left instanceof Set || right instanceof Set) {
    if (
      !(left instanceof Set) ||
      !(right instanceof Set) ||
      Object.getPrototypeOf(left) !== Object.getPrototypeOf(right) ||
      left.size !== right.size
    ) {
      return false
    }
    const leftValues = Array.from(left.values())
    const entriesEqual = leftValues.every(isPrimitiveValue)
      ? leftValues.every((leftValue) => right.has(leftValue))
      : (() => {
          const bucketContext = createEqualityBucketContext()
          const unmatched = new Map<string, unknown[]>()
          for (const entry of right.values()) {
            const bucket = getEqualityBucket(entry, bucketContext)
            const entries = unmatched.get(bucket) ?? []
            entries.push(entry)
            unmatched.set(bucket, entries)
          }
          return leftValues.every((leftValue) => {
            const bucket = getEqualityBucket(leftValue, bucketContext)
            const candidates = unmatched.get(bucket)
            if (!candidates) return false
            let matchedState: EqualityState | undefined
            const index = candidates.findIndex((rightValue) => {
              const candidateSeen = createEqualityState(seen)
              const matches = isDeepEqual(leftValue, rightValue, candidateSeen)
              if (matches) matchedState = candidateSeen
              return matches
            })
            if (index === -1) return false
            if (matchedState) commitEqualityState(matchedState, seen)
            const last = candidates.pop()
            if (index < candidates.length && last !== undefined) {
              candidates[index] = last
            }
            if (candidates.length === 0) unmatched.delete(bucket)
            return true
          })
        })()
    return entriesEqual && haveEqualEnumerableProperties(left, right, seen)
  }

  if (typeof Blob !== 'undefined' && (left instanceof Blob || right instanceof Blob)) {
    // Blob content cannot be compared synchronously. Distinct instances must
    // be treated as changes even when their metadata is identical.
    return false
  }

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false
    }
  }

  if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false
  return haveEqualEnumerableProperties(left, right, seen)
}

/**
 * Form state store
 *
 * Manages form state with field-level subscription support.
 * This enables isolated re-renders - only components that subscribe
 * to a specific field will re-render when that field changes.
 */
export class FormStore<Values extends object> {
  private values: Values
  private initialValues: Values
  private initialIsPlainTree: boolean
  private scalarNoopSafe: boolean
  private structureMatchesInitial: boolean
  private readonly hasComputedFields: boolean
  private errors: Partial<Record<Path<Values>, string>> = {}
  private errorCount = 0
  private touched: Partial<Record<Path<Values>, boolean>> = {}
  private validatingFields: Set<string> | undefined
  private pendingValidations: Map<string, AbortController> | undefined
  private subscriptions: Map<string, Set<SubscriptionCallback<unknown>>> | undefined
  private internalFieldSubscriptions:
    | Map<string, Set<InternalFieldSubscriptionCallback>>
    | undefined
  private subscriptionRoot: SubscriptionNode | undefined
  private globalSubscribers: Set<StoreSubscriptionCallback> | undefined
  private fieldSnapshots: Map<string, FieldState<unknown>> | undefined
  private exposedValuesSource: Values | undefined
  private exposedValuesSnapshot: Values | undefined
  private exposedFieldSnapshots: WeakMap<object, FieldState<unknown>> | undefined
  private validatedFields: Set<string> | undefined
  private dirtyLeafPaths: Set<string> | undefined
  private dirtyPathCounts: Map<string, number> | undefined
  private version = 0
  private computedFields: Partial<
    Record<keyof Values, (values: DeepReadonly<Values>) => unknown>
  >
  private computedDependencies: Map<string, Set<string>> | undefined
  private batchDepth = 0
  private pendingNotificationPaths: Set<string> | undefined
  private pendingSlices: Set<FormStoreSlice> | undefined
  private isFlushingNotifications = false
  private activeSubmission: object | undefined
  private submitCount = 0
  private errorRevision = 0
  private resetRevision = 0
  private externalValidationRevision = 0
  private activeFormWatchCount = 0
  private touchedFieldValidations: Map<string, number> | undefined
  private touchedArrayPrefixes: Map<string, number> | undefined
  private fieldErrorRevisions: Map<string, number> = new Map()
  private validationErrorRevisions: WeakMap<AbortController, number> | undefined
  private activeSyncValidations: Set<SyncValidationToken> | undefined
  private detachedAbortControllers: Map<string, Set<AbortController>> | undefined

  constructor(
    initialValues: SupportedFormValues<Values>,
    computed?: Partial<Record<keyof Values, (values: DeepReadonly<Values>) => unknown>>
  ) {
    this.computedFields = computed ? { ...computed } : {}
    this.hasComputedFields = computed !== undefined && Object.keys(this.computedFields).length > 0
    const graph = { isPlainTree: true }
    const initialClone = cloneFormValue(initialValues, graph) as Values
    this.values = this.hasComputedFields
      ? this.applyComputedFields(initialClone).values
      : initialClone
    this.initialValues = this.values
    this.initialIsPlainTree = graph.isPlainTree
    this.scalarNoopSafe = graph.isPlainTree && !this.hasComputedFields
    this.structureMatchesInitial = this.scalarNoopSafe
  }

  /**
   * Resolve computed fields lazily so dependencies are order-independent and
   * cycles are rejected before any live form state is changed.
   */
  private applyComputedFields(
    values: Values,
    changedSourcePaths?: Iterable<string>
  ): {
    values: Values
    changedPaths: string[]
  } {
    const entries = Object.entries(this.computedFields) as Array<
      [string, ((values: DeepReadonly<Values>) => unknown) | undefined]
    >
    if (entries.length === 0) return { values, changedPaths: [] }

    const computeFunctions = new Map(
      entries.filter((entry): entry is [string, (values: DeepReadonly<Values>) => unknown] =>
        typeof entry[1] === 'function'
      )
    )
    const affectedComputed = new Set<string>()
    const computedDependencies = this.computedDependencies
    if (changedSourcePaths && computedDependencies && computedDependencies.size === computeFunctions.size) {
      const changedKeys = new Set(
        Array.from(changedSourcePaths, (path) => path.split('.')[0]).filter(
          (key): key is string => key !== undefined
        )
      )
      for (const key of changedKeys) {
        if (computeFunctions.has(key)) affectedComputed.add(key)
      }
      let foundDependency = true
      while (foundDependency) {
        foundDependency = false
        for (const key of computeFunctions.keys()) {
          if (affectedComputed.has(key)) continue
          const dependencies = computedDependencies.get(key)
          if (dependencies && Array.from(dependencies).some((dependency) => changedKeys.has(dependency))) {
            affectedComputed.add(key)
            changedKeys.add(key)
            foundDependency = true
          }
        }
      }
    } else {
      for (const key of computeFunctions.keys()) affectedComputed.add(key)
    }

    if (affectedComputed.size === 0) return { values, changedPaths: [] }

    const resolved = new Map<string, unknown>()
    const resolving: string[] = []
    const nextDependencies = new Map<string, Set<string>>()
    const readonlyProxies = new WeakMap<object, object>()
    const readonlyTargets = new WeakMap<object, object>()
    const detachedReadonlyValues = new WeakMap<object, object>()

    const readonlyValue = (value: unknown): unknown => {
      if (value === null || typeof value !== 'object') {
        return value
      }

      if (!isProxyableObject(value)) {
        const cachedDetached = detachedReadonlyValues.get(value)
        if (cachedDetached) return cachedDetached
        try {
          const detached = cloneFormValue(value) as object
          detachedReadonlyValues.set(value, detached)
          return detached
        } catch {
          // Values accepted by the store constructor are cloneable. This
          // fallback is for opaque values returned by another computed field.
          return value
        }
      }

      const cached = readonlyProxies.get(value)
      if (cached) return cached

      const proxy = new Proxy(value, {
        get: (target, property, receiver) =>
          readonlyValue(Reflect.get(target, property, receiver)),
        set: () => {
          throw new Error('Computed fields must not mutate form values')
        },
        deleteProperty: () => {
          throw new Error('Computed fields must not mutate form values')
        },
        defineProperty: () => {
          throw new Error('Computed fields must not mutate form values')
        },
      })
      readonlyProxies.set(value, proxy)
      readonlyTargets.set(proxy, value)
      return proxy
    }

    const unwrapReadonly = (
      value: unknown,
      seen = new WeakMap<object, unknown>()
    ): unknown => {
      if (value === null || typeof value !== 'object') return value
      const directTarget = readonlyTargets.get(value)
      if (directTarget) return directTarget
      if (!isProxyableObject(value)) return value

      const cached = seen.get(value)
      if (cached) return cached

      const clone: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {}
      seen.set(value, clone)
      for (const [key, entry] of Object.entries(value)) {
        ;(clone as Record<string, unknown>)[key] = unwrapReadonly(entry, seen)
      }
      return clone
    }

    let computedValues!: DeepReadonly<Values>
    const resolveComputed = (key: string): unknown => {
      if (resolved.has(key)) return resolved.get(key)

      const cycleStart = resolving.indexOf(key)
      if (cycleStart !== -1) {
        const cycle = [...resolving.slice(cycleStart), key].join(' -> ')
        throw new Error(`Circular computed field dependency: ${cycle}`)
      }

      const compute = computeFunctions.get(key)
      if (!compute || !affectedComputed.has(key)) {
        return (values as Record<string, unknown>)[key]
      }

      resolving.push(key)
      nextDependencies.set(key, new Set())
      try {
        const result = cloneIngressValue(unwrapReadonly(compute(computedValues)))
        if (
          result !== null &&
          (typeof result === 'object' || typeof result === 'function') &&
          typeof (result as { then?: unknown }).then === 'function'
        ) {
          throw new Error(`Computed field "${key}" returned a Promise`)
        }
        resolved.set(key, result)
        return result
      } finally {
        resolving.pop()
      }
    }

    computedValues = new Proxy(values, {
      get: (target, property, receiver) => {
        const activeKey = resolving[resolving.length - 1]
        if (activeKey && typeof property === 'string') {
          nextDependencies.get(activeKey)?.add(property)
        }
        if (typeof property === 'string' && computeFunctions.has(property)) {
          return readonlyValue(resolveComputed(property))
        }
        return readonlyValue(Reflect.get(target, property, receiver))
      },
      set: () => {
        throw new Error('Computed fields must not mutate form values')
      },
      deleteProperty: () => {
        throw new Error('Computed fields must not mutate form values')
      },
      defineProperty: () => {
        throw new Error('Computed fields must not mutate form values')
      },
    }) as DeepReadonly<Values>

    for (const key of affectedComputed) resolveComputed(key)

    let nextValues = values
    const changedPaths: string[] = []
    for (const [key, computedValue] of resolved) {
      if (!isDeepEqual((values as Record<string, unknown>)[key], computedValue)) {
        if (nextValues === values) {
          nextValues = cloneShallowContainer(values) as Values
        }
        ;(nextValues as Record<string, unknown>)[key] = computedValue
        changedPaths.push(key)
      }
    }

    const depsMap = (this.computedDependencies ??= new Map())
    for (const [key, dependencies] of nextDependencies) {
      depsMap.set(key, dependencies)
    }

    return { values: nextValues, changedPaths }
  }

  private getPathAndAncestors(path: string): string[] {
    const firstDot = path.indexOf('.')
    if (firstDot === -1) return [path]
    const paths: string[] = [path.slice(0, firstDot)]
    let start = firstDot + 1
    while (true) {
      const nextDot = path.indexOf('.', start)
      if (nextDot === -1) {
        paths.push(path)
        return paths
      }
      paths.push(path.slice(0, nextDot))
      start = nextDot + 1
    }
  }

  private invalidateFieldSnapshotAncestors(path: string): void {
    const snapshots = this.fieldSnapshots
    if (!snapshots || snapshots.size === 0) return
    const firstDot = path.indexOf('.')
    if (firstDot === -1) {
      snapshots.delete(path)
      return
    }
    snapshots.delete(path.slice(0, firstDot))
    let start = firstDot + 1
    while (true) {
      const nextDot = path.indexOf('.', start)
      if (nextDot === -1) {
        snapshots.delete(path)
        return
      }
      snapshots.delete(path.slice(0, nextDot))
      start = nextDot + 1
    }
  }

  private invalidateFieldSnapshotSubtree(path: string): void {
    const snapshots = this.fieldSnapshots
    if (!snapshots || snapshots.size === 0) return
    const prefix = `${path}.`
    for (const snapshotPath of snapshots.keys()) {
      if (snapshotPath === path || snapshotPath.startsWith(prefix)) {
        snapshots.delete(snapshotPath)
      }
    }
  }

  private invalidateExposedValues(): void {
    this.exposedValuesSource = undefined
    this.exposedValuesSnapshot = undefined
  }

  private abortDetachedControllers(path?: string, prefix?: string): void {
    const map = this.detachedAbortControllers
    if (!map || map.size === 0) return
    if (path !== undefined) {
      const set = map.get(path)
      if (!set) return
      map.delete(path)
      for (const controller of set) controller.abort()
      return
    }
    if (prefix !== undefined) {
      for (const [key, set] of map) {
        if (key.startsWith(prefix)) {
          map.delete(key)
          for (const controller of set) controller.abort()
        }
      }
      return
    }
    for (const set of map.values()) {
      for (const controller of set) controller.abort()
    }
    map.clear()
  }

  /** @internal Register a stale/detached AbortController so reset/cancel still aborts it. */
  registerDetachedAbortController(name: string, controller: AbortController): void {
    const map = (this.detachedAbortControllers ??= new Map())
    let set = map.get(name)
    if (!set) {
      set = new Set()
      map.set(name, set)
    }
    set.add(controller)
  }

  /** @internal Unregister a detached AbortController when its validation settles. */
  unregisterDetachedAbortController(name: string, controller: AbortController): void {
    const map = this.detachedAbortControllers
    const set = map?.get(name)
    if (!set) return
    set.delete(controller)
    if (set.size === 0) map!.delete(name)
  }

  private markSyncValidationsStale(path?: string, abort = false): void {
    if (abort) {
      this.abortDetachedControllers(path)
    }
    const active = this.activeSyncValidations
    if (!active || active.size === 0) return
    for (const token of active) {
      if (path === undefined || token.name === path) {
        token.stale = true
        if (abort) token.aborted = true
      }
    }
  }

  private markSyncValidationsStaleByPrefix(prefix: string): void {
    this.abortDetachedControllers(undefined, prefix)
    const active = this.activeSyncValidations
    if (!active || active.size === 0) return
    for (const token of active) {
      if (token.name.startsWith(prefix)) {
        token.stale = true
        token.aborted = true
      }
    }
  }

  private recordExternalValidationTouch(path?: string, prefix?: string): void {
    const rev = ++this.externalValidationRevision
    if (this.activeFormWatchCount === 0) return
    if (path !== undefined) {
      ;(this.touchedFieldValidations ??= new Map()).set(path, rev)
    }
    if (prefix !== undefined) {
      ;(this.touchedArrayPrefixes ??= new Map()).set(prefix, rev)
    }
  }

  /** @internal Begin tracking per-field staleness for a synchronous validation. */
  beginSyncFieldValidation(name: string): SyncValidationToken {
    this.markSyncValidationsStale(name, true)
    this.recordExternalValidationTouch(name)
    const token: SyncValidationToken = { name, stale: false, aborted: false }
    ;(this.activeSyncValidations ??= new Set()).add(token)
    return token
  }

  /** @internal Finish tracking per-field staleness for a synchronous validation. */
  endSyncFieldValidation(token: SyncValidationToken): boolean {
    this.activeSyncValidations?.delete(token)
    return token.stale
  }

  /** @internal Track external field validations while a whole-form run is active. */
  beginFormValidationWatch(): number {
    this.activeFormWatchCount++
    return this.externalValidationRevision
  }

  /** @internal Release a whole-form validation watch. */
  endFormValidationWatch(): void {
    if (this.activeFormWatchCount === 0) return
    this.activeFormWatchCount--
    if (this.activeFormWatchCount === 0) {
      this.touchedFieldValidations?.clear()
      this.touchedArrayPrefixes?.clear()
    }
  }

  /** @internal Check whether any field in a form run was superseded externally. */
  hasFormValidationBeenSuperseded(
    startRevision: number,
    taskNames: readonly string[]
  ): boolean {
    if (this.externalValidationRevision === startRevision) return false
    const touched = this.touchedFieldValidations
    const prefixes = this.touchedArrayPrefixes
    if ((!touched || touched.size === 0) && (!prefixes || prefixes.size === 0)) {
      return false
    }
    for (let i = 0; i < taskNames.length; i++) {
      const name = taskNames[i]!
      const fieldRev = touched?.get(name)
      if (fieldRev !== undefined && fieldRev > startRevision) return true
      if (prefixes && prefixes.size > 0) {
        for (const [prefix, prefixRev] of prefixes) {
          if (prefixRev > startRevision && name.startsWith(prefix)) return true
        }
      }
    }
    return false
  }

  /** @internal Check whether a specific field was touched externally since startRevision. */
  hasFieldBeenExternallyValidated(startRevision: number, name: string): boolean {
    if (this.externalValidationRevision === startRevision) return false
    const fieldRev = this.touchedFieldValidations?.get(name)
    if (fieldRev !== undefined && fieldRev > startRevision) return true
    const prefixes = this.touchedArrayPrefixes
    if (prefixes && prefixes.size > 0) {
      for (const [prefix, prefixRev] of prefixes) {
        if (prefixRev > startRevision && name.startsWith(prefix)) return true
      }
    }
    return false
  }

  /** @internal Monotonic revision incremented on reset() and dispose(). */
  getResetRevision(): number {
    return this.resetRevision
  }

  private bumpErrorRevision(paths: Iterable<string>): void {
    const revision = ++this.errorRevision
    const pending = this.pendingValidations
    const hasSyncWatch =
      this.activeSyncValidations !== undefined && this.activeSyncValidations.size > 0
    if ((!pending || pending.size === 0) && !hasSyncWatch) return
    for (const path of paths) {
      if (pending?.has(path)) {
        this.fieldErrorRevisions.set(path, revision)
      }
      if (hasSyncWatch) {
        this.markSyncValidationsStale(path)
      }
    }
  }

  private bumpSingleFieldErrorRevision(path: string): void {
    const revision = ++this.errorRevision
    if (this.pendingValidations?.has(path)) {
      this.fieldErrorRevisions.set(path, revision)
    }
    if (this.activeSyncValidations && this.activeSyncValidations.size > 0) {
      this.markSyncValidationsStale(path)
    }
  }

  private addDirtyLeaf(path: string): void {
    const leaves = (this.dirtyLeafPaths ??= new Set())
    if (leaves.has(path)) return
    leaves.add(path)
    const counts = (this.dirtyPathCounts ??= new Map())
    const firstDot = path.indexOf('.')
    if (firstDot === -1) {
      counts.set(path, (counts.get(path) ?? 0) + 1)
      return
    }
    const first = path.slice(0, firstDot)
    counts.set(first, (counts.get(first) ?? 0) + 1)
    let start = firstDot + 1
    while (true) {
      const nextDot = path.indexOf('.', start)
      const ancestor = nextDot === -1 ? path : path.slice(0, nextDot)
      counts.set(ancestor, (counts.get(ancestor) ?? 0) + 1)
      if (nextDot === -1) return
      start = nextDot + 1
    }
  }

  private removeDirtyLeaf(path: string): void {
    const leaves = this.dirtyLeafPaths
    if (!leaves || !leaves.delete(path)) return
    const counts = this.dirtyPathCounts
    if (!counts) return
    const firstDot = path.indexOf('.')
    if (firstDot === -1) {
      const nextCount = (counts.get(path) ?? 1) - 1
      if (nextCount === 0) counts.delete(path)
      else counts.set(path, nextCount)
      return
    }
    const first = path.slice(0, firstDot)
    const firstNext = (counts.get(first) ?? 1) - 1
    if (firstNext === 0) counts.delete(first)
    else counts.set(first, firstNext)
    let start = firstDot + 1
    while (true) {
      const nextDot = path.indexOf('.', start)
      const ancestor = nextDot === -1 ? path : path.slice(0, nextDot)
      const nextCount = (counts.get(ancestor) ?? 1) - 1
      if (nextCount === 0) counts.delete(ancestor)
      else counts.set(ancestor, nextCount)
      if (nextDot === -1) return
      start = nextDot + 1
    }
  }

  private collectDirtyLeaves(
    current: unknown,
    initial: unknown,
    path: string,
    output: string[]
  ): void {
    if (isDeepEqual(current, initial)) return

    const currentIsArray = Array.isArray(current)
    const initialIsArray = Array.isArray(initial)
    const currentIsRecord =
      current !== null && typeof current === 'object' && isProxyableObject(current)
    const initialIsRecord =
      initial !== null && typeof initial === 'object' && isProxyableObject(initial)

    if (
      currentIsRecord &&
      initialIsRecord &&
      currentIsArray === initialIsArray
    ) {
      const outputLength = output.length
      const currentKeys = Object.keys(current as Record<string, unknown>)
      const initialKeys = Object.keys(initial as Record<string, unknown>)
      if (currentKeys.length > 0 || initialKeys.length > 0) {
        if (initialKeys.length === 0) {
          for (let i = 0; i < currentKeys.length; i++) {
            const key = currentKeys[i]!
            const childPath = path ? `${path}.${key}` : key
            this.collectDirtyLeaves(
              (current as Record<string, unknown>)[key],
              undefined,
              childPath,
              output
            )
          }
        } else if (currentKeys.length === 0) {
          for (let i = 0; i < initialKeys.length; i++) {
            const key = initialKeys[i]!
            const childPath = path ? `${path}.${key}` : key
            this.collectDirtyLeaves(
              undefined,
              (initial as Record<string, unknown>)[key],
              childPath,
              output
            )
          }
        } else {
          const keys = new Set<string>(currentKeys)
          for (let i = 0; i < initialKeys.length; i++) keys.add(initialKeys[i]!)
          for (const key of keys) {
            const childPath = path ? `${path}.${key}` : key
            this.collectDirtyLeaves(
              (current as Record<string, unknown>)[key],
              (initial as Record<string, unknown>)[key],
              childPath,
              output
            )
          }
        }
        if (output.length > outputLength) return
      }
    }

    if (path) output.push(path)
  }

  private refreshDirtySubtree(path: string): void {
    const current = getValueByPath(this.values, path)
    const initial = getValueByPath(this.initialValues, path)

    if (
      this.structureMatchesInitial &&
      this.scalarNoopSafe &&
      isPrimitiveValue(current) &&
      isPrimitiveValue(initial)
    ) {
      if (Object.is(current, initial)) {
        this.removeDirtyLeaf(path)
      } else {
        this.addDirtyLeaf(path)
      }
      return
    }

    const canContainDirtyChildren =
      (current !== null && typeof current === 'object' && isProxyableObject(current)) ||
      (initial !== null && typeof initial === 'object' && isProxyableObject(initial))

    if (canContainDirtyChildren) {
      if (this.dirtyLeafPaths && this.dirtyLeafPaths.size > 0) {
        const prefix = `${path}.`
        for (const dirtyPath of Array.from(this.dirtyLeafPaths)) {
          if (dirtyPath === path || dirtyPath.startsWith(prefix)) {
            this.removeDirtyLeaf(dirtyPath)
          }
        }
      }
    } else {
      this.removeDirtyLeaf(path)
    }

    const dirtyLeaves: string[] = []
    this.collectDirtyLeaves(
      current,
      initial,
      path,
      dirtyLeaves
    )
    for (const dirtyPath of dirtyLeaves) this.addDirtyLeaf(dirtyPath)

    if (this.structureMatchesInitial && this.scalarNoopSafe) return

    // A leaf can return to its original value while the immutable update has
    // changed alias topology at an ancestor. Preserve a dirty marker at the
    // nearest structurally different ancestor that has no dirty descendant.
    const counts = this.dirtyPathCounts
    for (const ancestor of this.getPathAndAncestors(path).reverse()) {
      if (counts?.has(ancestor)) break
      if (
        !isDeepEqual(
          getValueByPath(this.values, ancestor),
          getValueByPath(this.initialValues, ancestor)
        )
      ) {
        this.addDirtyLeaf(ancestor)
        break
      }
    }
  }

  private addSubscriptionPath(path: string): void {
    let node = (this.subscriptionRoot ??= createSubscriptionNode())
    const firstDot = path.indexOf('.')
    if (firstDot === -1) {
      let child = node.children.get(path)
      if (!child) {
        child = createSubscriptionNode()
        node.children.set(path, child)
      }
      child.path = path
      return
    }
    let start = 0
    while (true) {
      const nextDot = path.indexOf('.', start)
      const segment = nextDot === -1 ? path.slice(start) : path.slice(start, nextDot)
      let child = node.children.get(segment)
      if (!child) {
        child = createSubscriptionNode()
        node.children.set(segment, child)
      }
      node = child
      if (nextDot === -1) break
      start = nextDot + 1
    }
    node.path = path
  }

  private hasFieldSubscriptions(path: string): boolean {
    return Boolean(
      this.subscriptions?.has(path) || this.internalFieldSubscriptions?.has(path)
    )
  }

  private removeSubscriptionPath(path: string): void {
    const root = this.subscriptionRoot
    if (!root) return
    const firstDot = path.indexOf('.')
    if (firstDot === -1) {
      const child = root.children.get(path)
      if (!child) return
      delete child.path
      if (child.children.size === 0) root.children.delete(path)
      return
    }
    const stack: Array<[SubscriptionNode, string]> = []
    let node = root
    for (const segment of path.split('.')) {
      const child = node.children.get(segment)
      if (!child) return
      stack.push([node, segment])
      node = child
    }
    delete node.path

    for (let index = stack.length - 1; index >= 0; index--) {
      const entry = stack[index]
      if (!entry || node.path || node.children.size > 0) break
      const [parent, segment] = entry
      parent.children.delete(segment)
      node = parent
    }
  }

  private collectSubscriptionSubtree(node: SubscriptionNode, output: Set<string>): void {
    if (node.path) output.add(node.path)
    for (const child of node.children.values()) {
      this.collectSubscriptionSubtree(child, output)
    }
  }

  private getAffectedSubscriptionPaths(path: string, output: Set<string>): void {
    const root = this.subscriptionRoot
    if (!root || root.children.size === 0) return
    const firstDot = path.indexOf('.')
    if (firstDot === -1) {
      const child = root.children.get(path)
      if (!child) return
      if (child.children.size === 0) {
        if (child.path) output.add(child.path)
      } else {
        this.collectSubscriptionSubtree(child, output)
      }
      return
    }
    let node: SubscriptionNode | undefined = root
    let start = 0
    while (true) {
      const nextDot = path.indexOf('.', start)
      const segment = nextDot === -1 ? path.slice(start) : path.slice(start, nextDot)
      node = node.children.get(segment)
      if (!node) return
      if (node.path) output.add(node.path)
      if (nextDot === -1) break
      start = nextDot + 1
    }
    this.collectSubscriptionSubtree(node, output)
  }

  private queueSingleNotification(
    path: string,
    slice1: FormStoreSlice,
    slice2?: FormStoreSlice
  ): void {
    if (
      this.batchDepth === 0 &&
      !this.isFlushingNotifications &&
      !(this.pendingNotificationPaths && this.pendingNotificationPaths.size > 0) &&
      !(this.pendingSlices && this.pendingSlices.size > 0)
    ) {
      const hasSubTree = this.subscriptionRoot !== undefined && this.subscriptionRoot.children.size > 0
      const hasGlobal = this.globalSubscribers !== undefined && this.globalSubscribers.size > 0
      if (!hasSubTree && !hasGlobal) {
        this.version++
        return
      }
      if (!hasGlobal && hasSubTree && path.indexOf('.') === -1) {
        const node = this.subscriptionRoot!.children.get(path)
        if (!node) {
          this.version++
          return
        }
        if (node.children.size === 0) {
          this.isFlushingNotifications = true
          try {
            if (node.path) this.notifySubscribers(node.path as Path<Values>)
            this.version++
            if (this.globalSubscribers && this.globalSubscribers.size > 0) {
              const slices = new Set<FormStoreSlice>([slice1])
              if (slice2 !== undefined) slices.add(slice2)
              this.globalSubscribers.forEach((callback) => callback(slices))
            }
          } finally {
            this.isFlushingNotifications = false
          }
          if (
            (this.pendingNotificationPaths && this.pendingNotificationPaths.size > 0) ||
            (this.pendingSlices && this.pendingSlices.size > 0)
          ) {
            this.flushNotifications()
          }
          return
        }
      }
    }

    const pendingPaths = (this.pendingNotificationPaths ??= new Set())
    pendingPaths.add(path)
    const pendingSlices = (this.pendingSlices ??= new Set())
    pendingSlices.add(slice1)
    if (slice2 !== undefined) pendingSlices.add(slice2)
    if (this.batchDepth === 0) this.flushNotifications()
  }

  private queueNotification(
    paths: Iterable<string>,
    slices: Iterable<FormStoreSlice>
  ): void {
    const pendingPaths = (this.pendingNotificationPaths ??= new Set())
    const pendingSlices = (this.pendingSlices ??= new Set())
    for (const path of paths) pendingPaths.add(path)
    for (const slice of slices) pendingSlices.add(slice)
    if (this.batchDepth === 0) this.flushNotifications()
  }

  private flushNotifications(): void {
    if (this.isFlushingNotifications || this.batchDepth > 0) return
    const pendingPaths = this.pendingNotificationPaths
    const pendingSlices = this.pendingSlices
    if (
      (!pendingPaths || pendingPaths.size === 0) &&
      (!pendingSlices || pendingSlices.size === 0)
    ) {
      return
    }
    this.isFlushingNotifications = true
    try {
      while (
        (pendingPaths && pendingPaths.size > 0) ||
        (pendingSlices && pendingSlices.size > 0)
      ) {
        const hasSubs = this.subscriptionRoot !== undefined && this.subscriptionRoot.children.size > 0
        const hasGlobal = this.globalSubscribers !== undefined && this.globalSubscribers.size > 0

        if (!hasSubs && !hasGlobal) {
          const hadSlices = pendingSlices !== undefined && pendingSlices.size > 0
          pendingPaths?.clear()
          pendingSlices?.clear()
          if (hadSlices) this.version++
          continue
        }

        const paths = pendingPaths && pendingPaths.size > 0 ? Array.from(pendingPaths) : null
        const slices = pendingSlices && pendingSlices.size > 0 ? new Set(pendingSlices) : null
        pendingPaths?.clear()
        pendingSlices?.clear()

        if (paths && hasSubs) {
          const affectedSubscriptions = new Set<string>()
          for (let i = 0; i < paths.length; i++) {
            this.getAffectedSubscriptionPaths(paths[i]!, affectedSubscriptions)
          }
          for (const path of affectedSubscriptions) {
            this.notifySubscribers(path as Path<Values>)
          }
        }

        if (slices) {
          this.version++
          if (this.globalSubscribers) {
            for (const callback of this.globalSubscribers) callback(slices)
          }
        }
      }
    } finally {
      this.isFlushingNotifications = false
    }
  }

  batch<Result>(callback: () => Result): Result {
    this.batchDepth++
    try {
      return callback()
    } finally {
      this.batchDepth--
      if (this.batchDepth === 0) this.flushNotifications()
    }
  }

  /**
   * Get current version (for useSyncExternalStore)
   */
  getVersion(): number {
    return this.version
  }

  /**
   * Get current form values
   */
  getValues(): DeepReadonly<Values> {
    if (this.exposedValuesSource !== this.values) {
      this.exposedValuesSource = this.values
      this.exposedValuesSnapshot = createLazyImmutableSnapshot(this.values) as Values
    }
    return this.exposedValuesSnapshot as DeepReadonly<Values>
  }

  /** @internal Read the immutable store root without creating a public view. */
  getInternalValues(): Values {
    return this.values
  }

  /**
   * Get value at specific field path
   */
  getValue<P extends Path<Values>>(
    name: P
  ): DeepReadonly<ValueAtPath<Values, P>> {
    return createCachedImmutableSnapshot(
      getValueByPath(this.values, name) as ValueAtPath<Values, P>
    )
  }

  /** @internal Read a store value without creating a public snapshot. */
  getInternalValue<P extends Path<Values>>(name: P): ValueAtPath<Values, P> {
    return getValueByPath(this.values, name) as ValueAtPath<Values, P>
  }

  /**
   * Set value at specific field path
   */
  setValue<P extends Path<Values>>(name: P, value: ValueAtPath<Values, P>): void {
    const sourceValues = this.values
    let ownPath = false
    let currentValue: unknown
    if (this.scalarNoopSafe) {
      const ownValue = readOwnValueByPath(sourceValues, name)
      if (ownValue !== MISSING_PATH) {
        ownPath = true
        currentValue = ownValue
        if (
          isPrimitiveValue(value) &&
          typeof value !== 'symbol' &&
          Object.is(currentValue, value)
        ) {
          return
        }
      } else {
        currentValue = getValueByPath(sourceValues, name)
      }
    } else {
      currentValue = getValueByPath(sourceValues, name)
    }

    const graph = this.scalarNoopSafe && value !== null && typeof value === 'object'
      ? { isPlainTree: true }
      : undefined
    const detachedValue = cloneFormValue(value, graph)
    let candidate: Values
    if (isDeepEqual(currentValue, detachedValue)) {
      candidate = setValueByPath(this.values, name, detachedValue)
      if (isDeepEqual(this.values, candidate)) return
    } else {
      candidate = setValueByPath(this.values, name, detachedValue)
    }

    const wasDirty = this.isDirty()
    const computed = this.hasComputedFields
      ? this.applyComputedFields(candidate, [name])
      : undefined
    // Ingress clones cannot alias the old tree. Unusual paths and graphs use
    // the topology-aware comparison until reset establishes a new safe tree.
    // An ingress getter can also reenter the store and replace that tree.
    const nextScalarNoopSafe =
      this.scalarNoopSafe &&
      ownPath &&
      graph?.isPlainTree !== false &&
      this.values === sourceValues
    this.scalarNoopSafe = nextScalarNoopSafe
    if (
      this.structureMatchesInitial &&
      (!nextScalarNoopSafe ||
        !isPrimitiveValue(currentValue) ||
        !isPrimitiveValue(detachedValue))
    ) {
      this.structureMatchesInitial = false
    }
    this.values = computed ? computed.values : candidate
    this.invalidateExposedValues()

    if (!computed || computed.changedPaths.length === 0) {
      this.invalidateFieldSnapshotAncestors(name)
      this.refreshDirtySubtree(name)
      if (
        (currentValue !== null && typeof currentValue === 'object') ||
        (detachedValue !== null && typeof detachedValue === 'object')
      ) {
        this.invalidateFieldSnapshotSubtree(name)
      }
      const dirtyChanged = wasDirty !== this.isDirty()
      this.queueSingleNotification(
        name,
        'values',
        dirtyChanged ? 'dirty' : undefined
      )
      return
    }

    const changedPaths = new Set<string>([name, ...computed.changedPaths])
    for (const path of changedPaths) {
      this.invalidateFieldSnapshotAncestors(path)
      this.refreshDirtySubtree(path)
    }
    if (
      (currentValue !== null && typeof currentValue === 'object') ||
      (detachedValue !== null && typeof detachedValue === 'object')
    ) {
      this.invalidateFieldSnapshotSubtree(name)
    }
    const dirtyChanged = wasDirty !== this.isDirty()

    this.queueNotification(
      changedPaths,
      dirtyChanged ? ['values', 'dirty'] : ['values']
    )
  }

  /**
   * Get error for specific field
   */
  getError<P extends Path<Values>>(name: P): string | undefined {
    return this.errors[name]
  }

  /**
   * Set error for specific field
   */
  setError<P extends Path<Values>>(name: P, error: string | undefined): void {
    this.bumpSingleFieldErrorRevision(name)
    const prevError = this.errors[name]
    if (prevError === error) return
    const wasValid = this.errorCount === 0

    if (error === undefined) {
      if (Object.hasOwn(this.errors, name)) {
        delete this.errors[name]
        this.errorCount--
      }
    } else {
      const hadOwn = Object.hasOwn(this.errors, name)
      this.errors[name] = error
      if (!hadOwn && Object.hasOwn(this.errors, name)) {
        this.errorCount++
      }
      ;(this.validatedFields ??= new Set()).add(name)
    }
    this.queueSingleNotification(
      name,
      'errors',
      wasValid !== (this.errorCount === 0) ? 'valid' : undefined
    )
  }

  /**
   * Get touched state for specific field
   */
  getTouched<P extends Path<Values>>(name: P): boolean {
    return this.touched[name] ?? false
  }

  /**
   * Set touched state for specific field
   */
  setTouched<P extends Path<Values>>(name: P, touched: boolean): void {
    if (this.getTouched(name) === touched) return

    if (touched) {
      this.touched[name] = true
    } else {
      delete this.touched[name]
    }
    this.queueSingleNotification(name, 'touched')
  }

  /**
   * Get complete field state
   */
  getFieldState<P extends Path<Values>>(
    name: P
  ): FieldState<DeepReadonly<ValueAtPath<Values, P>>> {
    const internal = this.getInternalFieldState(name)
    const cached = this.exposedFieldSnapshots?.get(internal)
    if (cached) {
      return cached as FieldState<DeepReadonly<ValueAtPath<Values, P>>>
    }

    const internalValue = internal.value
    const exposedValue = createCachedLazyImmutableSnapshot(internalValue)
    const exposed: FieldState<DeepReadonly<ValueAtPath<Values, P>>> = Object.freeze({
      ...internal,
      value: exposedValue as DeepReadonly<ValueAtPath<Values, P>>,
    })
    ;(this.exposedFieldSnapshots ??= new WeakMap()).set(
      internal,
      exposed as FieldState<unknown>
    )
    return exposed
  }

  /** @internal Read the stable field snapshot used by React subscriptions. */
  getInternalFieldState<P extends Path<Values>>(
    name: P
  ): FieldState<ValueAtPath<Values, P>> {
    const value = this.getInternalValue(name)
    const error = this.errors[name]
    const touched = this.touched[name] ?? false
    const dirty = this.dirtyPathCounts ? this.dirtyPathCounts.has(name) : false
    const isValidating = this.validatingFields ? this.validatingFields.has(name) : false

    const cached = this.fieldSnapshots?.get(name)
    if (
      cached &&
      Object.is(cached.value, value) &&
      cached.error === error &&
      cached.touched === touched &&
      cached.dirty === dirty &&
      cached.isValidating === isValidating
    ) {
      return cached as FieldState<ValueAtPath<Values, P>>
    }

    const frozenSnapshot: FieldState<ValueAtPath<Values, P>> = Object.freeze({
      value,
      error,
      touched,
      dirty,
      isValidating,
    })
    ;(this.fieldSnapshots ??= new Map()).set(name, frozenSnapshot as FieldState<unknown>)
    return frozenSnapshot
  }

  /**
   * Subscribe to field changes
   *
   * Returns unsubscribe function
   */
  subscribe<P extends Path<Values>>(
    name: P,
    callback: SubscriptionCallback<DeepReadonly<ValueAtPath<Values, P>>>
  ): Unsubscribe {
    const wasSubscribed = this.hasFieldSubscriptions(name)
    const subs = (this.subscriptions ??= new Map())
    let callbacks = subs.get(name)
    if (!callbacks) {
      callbacks = new Set()
      subs.set(name, callbacks)
    }
    callbacks.add(callback as SubscriptionCallback<unknown>)
    if (!wasSubscribed) this.addSubscriptionPath(name)

    // Return unsubscribe function
    return () => {
      const currentCallbacks = this.subscriptions?.get(name)
      if (currentCallbacks) {
        currentCallbacks.delete(callback as SubscriptionCallback<unknown>)
        if (currentCallbacks.size === 0) {
          this.subscriptions!.delete(name)
          if (!this.hasFieldSubscriptions(name)) {
            this.removeSubscriptionPath(name)
            this.fieldSnapshots?.delete(name)
          }
        }
      }
    }
  }

  /** @internal Subscribe to field notifications without exposing field values. */
  subscribeToField<P extends Path<Values>>(
    name: P,
    callback: InternalFieldSubscriptionCallback
  ): Unsubscribe {
    const wasSubscribed = this.hasFieldSubscriptions(name)
    const subs = (this.internalFieldSubscriptions ??= new Map())
    let callbacks = subs.get(name)
    if (!callbacks) {
      callbacks = new Set()
      subs.set(name, callbacks)
    }
    callbacks.add(callback)
    if (!wasSubscribed) this.addSubscriptionPath(name)

    return () => {
      const currentCallbacks = this.internalFieldSubscriptions?.get(name)
      if (!currentCallbacks) return
      currentCallbacks.delete(callback)
      if (currentCallbacks.size === 0) {
        this.internalFieldSubscriptions!.delete(name)
        if (!this.hasFieldSubscriptions(name)) {
          this.removeSubscriptionPath(name)
          this.fieldSnapshots?.delete(name)
        }
      }
    }
  }

  /**
   * Notify all subscribers of a field
   */
  private notifySubscribers<P extends Path<Values>>(name: P): void {
    const callbacks = this.subscriptions?.get(name)
    if (callbacks) {
      const state = this.getFieldState(name)
      callbacks.forEach((callback) => callback(state))
    }
    this.internalFieldSubscriptions?.get(name)?.forEach((callback) => callback())
  }

  /**
   * Replace validation errors and optionally touch fields in one notification.
   */
  replaceErrors(
    errors: Partial<Record<Path<Values>, string>>,
    touchedFields: Path<Values>[] = []
  ): void {
    const nextErrors = { ...errors }
    const nextErrorKeys = Object.keys(nextErrors)
    if (
      this.errorCount === 0 &&
      nextErrorKeys.length === 0 &&
      touchedFields.length === 0
    ) {
      this.errorRevision++
      return
    }

    const wasValid = this.errorCount === 0
    const prevErrorKeys = this.errorCount > 0 ? Object.keys(this.errors) : []
    const errorPaths = new Set<string>(prevErrorKeys)
    for (let i = 0; i < nextErrorKeys.length; i++) {
      errorPaths.add(nextErrorKeys[i]!)
    }
    this.bumpErrorRevision(errorPaths)
    const changedErrorPaths: string[] = []
    for (const path of errorPaths) {
      if (this.errors[path as Path<Values>] !== nextErrors[path as Path<Values>]) {
        changedErrorPaths.push(path)
      }
    }
    const newlyTouchedPaths: string[] = []
    for (let i = 0; i < touchedFields.length; i++) {
      const name = touchedFields[i]!
      if (!this.getTouched(name)) newlyTouchedPaths.push(name)
    }

    this.errors = nextErrors
    this.errorCount = nextErrorKeys.length
    if (nextErrorKeys.length > 0 || touchedFields.length > 0) {
      const validated = (this.validatedFields ??= new Set())
      for (let i = 0; i < nextErrorKeys.length; i++) validated.add(nextErrorKeys[i]!)
      for (let i = 0; i < touchedFields.length; i++) {
        const name = touchedFields[i]!
        this.touched[name] = true
        validated.add(name)
      }
    }

    const slices: FormStoreSlice[] = []
    if (changedErrorPaths.length > 0) slices.push('errors')
    if (wasValid !== (this.errorCount === 0)) slices.push('valid')
    if (newlyTouchedPaths.length > 0) slices.push('touched')
    if (changedErrorPaths.length > 0 || newlyTouchedPaths.length > 0 || slices.length > 0) {
      this.queueNotification(
        newlyTouchedPaths.length === 0
          ? changedErrorPaths
          : changedErrorPaths.length === 0
            ? newlyTouchedPaths
            : [...changedErrorPaths, ...newlyTouchedPaths],
        slices
      )
    }
  }

  /**
   * Subscribe to any store change (for form-level re-renders)
   */
  subscribeToStore(callback: StoreSubscriptionCallback): () => void {
    const subs = (this.globalSubscribers ??= new Set())
    subs.add(callback)

    return () => {
      this.globalSubscribers?.delete(callback)
    }
  }

  /**
   * Start async validation for a field
   */
  startValidation<P extends Path<Values>>(name: P): AbortController {
    return this.startValidationInternal(name, false)
  }

  /** @internal Start async validation owned by a whole-form validation run. */
  startFormFieldValidation<P extends Path<Values>>(name: P): AbortController {
    return this.startValidationInternal(name, true)
  }

  private startValidationInternal<P extends Path<Values>>(
    name: P,
    fromFormRun: boolean
  ): AbortController {
    const pending = (this.pendingValidations ??= new Map())
    // Cancel any pending validation for this field without emitting an
    // intermediate non-validating state.
    pending.get(name)?.abort()
    this.markSyncValidationsStale(name, true)
    if (!fromFormRun) {
      this.recordExternalValidationTouch(name)
    }

    // Create new abort controller
    const controller = new AbortController()
    pending.set(name, controller)
    ;(this.validationErrorRevisions ??= new WeakMap()).set(
      controller,
      this.fieldErrorRevisions.get(name) ?? 0
    )
    ;(this.validatedFields ??= new Set()).add(name)

    // Mark field as validating
    const validating = (this.validatingFields ??= new Set())
    const wasAnyFieldValidating = validating.size > 0
    const wasValidating = validating.has(name)
    validating.add(name)
    if (!wasValidating) {
      this.queueNotification(
        [name],
        wasAnyFieldValidating ? [] : ['validating']
      )
    }

    return controller
  }

  /**
   * End async validation for a field
   */
  endValidation<P extends Path<Values>>(name: P, controller?: AbortController): void {
    if (controller && this.pendingValidations?.get(name) !== controller) return

    const wasValidating = this.validatingFields?.delete(name) ?? false
    this.pendingValidations?.delete(name)
    this.fieldErrorRevisions.delete(name)
    if (wasValidating) {
      this.queueNotification(
        [name],
        this.isValidating() ? [] : ['validating']
      )
    }
  }

  /**
   * Cancel pending validation for a field
   */
  cancelValidation<P extends Path<Values>>(name: P): void {
    this.markSyncValidationsStale(name, true)
    this.recordExternalValidationTouch(name)
    const controller = this.pendingValidations?.get(name)
    if (controller) {
      controller.abort()
      this.validatingFields?.delete(name)
      this.pendingValidations!.delete(name)
      this.fieldErrorRevisions.delete(name)
      this.queueNotification(
        [name],
        this.isValidating() ? [] : ['validating']
      )
    }
  }

  /** @internal Cancel every pending validation after configuration replacement. */
  cancelAllValidations(): void {
    this.markSyncValidationsStale(undefined, true)
    this.recordExternalValidationTouch(undefined, '')
    const pending = this.pendingValidations
    if (!pending || pending.size === 0) return
    const paths = Array.from(pending.keys())
    for (const controller of pending.values()) controller.abort()
    pending.clear()
    this.validatingFields?.clear()
    this.fieldErrorRevisions.clear()
    this.queueNotification(paths, ['validating'])
  }

  /**
   * Return whether a validation result still belongs to the latest run.
   */
  isValidationCurrent<P extends Path<Values>>(
    name: P,
    controller: AbortController
  ): boolean {
    return (
      this.pendingValidations?.get(name) === controller &&
      !controller.signal.aborted &&
      this.validationErrorRevisions?.get(controller) ===
        (this.fieldErrorRevisions.get(name) ?? 0)
    )
  }

  /** @internal Current error-state revision for whole-form race detection. */
  getErrorRevision(): number {
    return this.errorRevision
  }

  /**
   * Check whether a field has already been validated.
   */
  hasValidated<P extends Path<Values>>(name: P): boolean {
    return this.validatedFields ? this.validatedFields.has(name) : false
  }

  /**
   * Mark a field as validated when it has no configured validators.
   */
  markValidated<P extends Path<Values>>(name: P): void {
    ;(this.validatedFields ??= new Set()).add(name)
  }

  /** @internal Mark multiple fields as validated and supersede any pending sync field runs. */
  markValidatedBatch(names: readonly string[]): void {
    if (names.length === 0) return
    const validated = (this.validatedFields ??= new Set())
    const hasSync =
      (this.activeSyncValidations !== undefined && this.activeSyncValidations.size > 0) ||
      (this.detachedAbortControllers !== undefined && this.detachedAbortControllers.size > 0)
    for (let i = 0; i < names.length; i++) {
      const name = names[i]!
      validated.add(name)
      if (hasSync) {
        this.markSyncValidationsStale(name, true)
      }
    }
  }

  /**
   * Check if a specific field is validating
   */
  isFieldValidating<P extends Path<Values>>(name: P): boolean {
    return this.validatingFields ? this.validatingFields.has(name) : false
  }

  /**
   * Check if any field is validating
   */
  isValidating(): boolean {
    return this.validatingFields !== undefined && this.validatingFields.size > 0
  }

  /**
   * Get all fields currently validating
   */
  getValidatingFields(): string[] {
    return this.validatingFields ? Array.from(this.validatingFields) : []
  }

  /**
   * Update an array and remap state from old indices to new indices.
   * Each entry contains the old index represented by the corresponding new index.
   */
  setArrayValue<P extends Path<Values>>(
    name: P,
    values: ValueAtPath<Values, P>,
    newToOldIndices: Array<number | undefined>
  ): void {
    const arrayPath = String(name)
    const prefix = `${arrayPath}.`
    const wasAnyFieldValidating = this.isValidating()
    let validationChanged = false

    // Convert the new-index -> old-index mapping once. Looking up every
    // metadata path with Array#indexOf made large array operations quadratic.
    const oldToNewIndices = new Map<number, number>()
    for (let newIndex = 0; newIndex < newToOldIndices.length; newIndex++) {
      const oldIndex = newToOldIndices[newIndex]
      if (oldIndex !== undefined && !oldToNewIndices.has(oldIndex)) {
        oldToNewIndices.set(oldIndex, newIndex)
      }
    }

    this.markSyncValidationsStaleByPrefix(prefix)
    this.recordExternalValidationTouch(undefined, prefix)
    if (this.pendingValidations && this.pendingValidations.size > 0) {
      for (const [path, controller] of this.pendingValidations) {
        if (path.startsWith(prefix)) {
          controller.abort()
          this.pendingValidations.delete(path)
          this.fieldErrorRevisions.delete(path)
          validationChanged =
            (this.validatingFields?.delete(path) ?? false) || validationChanged
        }
      }
    }

    const prefixLen = prefix.length
    const isAllDigits = (segment: string): boolean => {
      const len = segment.length
      if (len === 0) return false
      for (let i = 0; i < len; i++) {
        const code = segment.charCodeAt(i)
        if (code < 48 || code > 57) return false
      }
      return true
    }
    const remapPath = (path: string): string | undefined => {
      if (!path.startsWith(prefix)) return path

      const nextDot = path.indexOf('.', prefixLen)
      const indexSegment =
        nextDot === -1 ? path.slice(prefixLen) : path.slice(prefixLen, nextDot)
      if (!isAllDigits(indexSegment)) return path

      const newIndex = oldToNewIndices.get(Number(indexSegment))
      if (newIndex === undefined) return undefined
      return nextDot === -1
        ? `${prefix}${newIndex}`
        : `${prefix}${newIndex}${path.slice(nextDot)}`
    }

    const remapRecord = <T>(record: Partial<Record<Path<Values>, T>>) => {
      const next: Partial<Record<Path<Values>, T>> = {}
      let count = 0
      let changed = false
      const keys = Object.keys(record)
      for (let i = 0; i < keys.length; i++) {
        const path = keys[i]!
        const entry = record[path as Path<Values>]
        const remappedPath = remapPath(path)
        if (remappedPath !== undefined && entry !== undefined) {
          const hadOwn = Object.hasOwn(next, remappedPath)
          next[remappedPath as Path<Values>] = entry
          if (!hadOwn && Object.hasOwn(next, remappedPath)) {
            count++
          }
          if (remappedPath !== path && record[remappedPath as Path<Values>] !== entry) {
            changed = true
          }
        } else if (entry !== undefined) {
          changed = true
        }
      }
      if (!changed && count !== keys.length) changed = true
      return { next, count, changed }
    }

    let nextValidatedFields: Set<string> | undefined
    if (this.validatedFields && this.validatedFields.size > 0) {
      nextValidatedFields = new Set<string>()
      for (const path of this.validatedFields) {
        const remappedPath = remapPath(path)
        if (remappedPath !== undefined) nextValidatedFields.add(remappedPath)
      }
    }

    const remappedErrors = remapRecord(this.errors)
    const remappedTouched = remapRecord(this.touched)
    const nextErrors = remappedErrors.next
    const nextTouched = remappedTouched.next
    const errorsChanged = remappedErrors.changed
    const wasValid = this.errorCount === 0
    const touchedChanged = remappedTouched.changed

    const currentArrayValue = getValueByPath(this.values, arrayPath)
    const detachedValues = Array.isArray(values)
      ? values.map((entry, newIndex) => {
          const oldIndex = newToOldIndices[newIndex]
          if (
            oldIndex !== undefined &&
            Array.isArray(currentArrayValue) &&
            Object.is(entry, currentArrayValue[oldIndex])
          ) {
            return entry
          }
          return cloneIngressValue(entry)
        })
      : cloneIngressValue(values)
    if (Array.isArray(detachedValues)) {
      if (Array.isArray(currentArrayValue)) {
        copyEnumerableArrayMetadata(currentArrayValue, detachedValues)
      }
      copyEnumerableArrayMetadata(values as unknown[], detachedValues)
    }
    const candidate = setValueByPath(this.values, arrayPath, detachedValues)
    const computed = this.hasComputedFields
      ? this.applyComputedFields(candidate, [arrayPath])
      : undefined

    const wasDirty = this.isDirty()
    if (errorsChanged) {
      if (
        (this.pendingValidations && this.pendingValidations.size > 0) ||
        (this.activeSyncValidations && this.activeSyncValidations.size > 0)
      ) {
        const remappedErrorPaths = new Set([
          ...Object.keys(this.errors),
          ...Object.keys(nextErrors),
        ])
        this.bumpErrorRevision(remappedErrorPaths)
      } else {
        this.errorRevision++
      }
    }
    this.errors = nextErrors
    this.errorCount = remappedErrors.count
    this.touched = nextTouched
    this.validatedFields = nextValidatedFields
    this.values = computed ? computed.values : candidate
    // Array remapping can reuse one old item at multiple new indices.
    this.scalarNoopSafe = false
    this.structureMatchesInitial = false
    this.invalidateExposedValues()

    // Indexed snapshots contain values and state for the old arrangement.
    // Drop the complete subtree so removed payloads can be collected and live
    // subscribers rebuild snapshots from the remapped state below.
    this.invalidateFieldSnapshotSubtree(arrayPath)

    const changedPaths =
      computed && computed.changedPaths.length > 0
        ? new Set([arrayPath, ...computed.changedPaths])
        : [arrayPath]
    for (const path of changedPaths) {
      this.invalidateFieldSnapshotAncestors(path)
      this.refreshDirtySubtree(path)
    }
    const dirtyChanged = wasDirty !== this.isDirty()

    const slices: FormStoreSlice[] = ['values']
    if (dirtyChanged) slices.push('dirty')
    if (errorsChanged) slices.push('errors')
    if (wasValid !== (this.errorCount === 0)) slices.push('valid')
    if (touchedChanged) slices.push('touched')
    if (validationChanged && wasAnyFieldValidating !== this.isValidating()) {
      slices.push('validating')
    }
    this.queueNotification(changedPaths, slices)
  }

  /**
   * Acquire the synchronous submission lock and update submission state.
   */
  startSubmission(): object | undefined {
    if (this.activeSubmission) return undefined
    const token = {}
    this.activeSubmission = token
    this.submitCount++
    this.queueNotification([], ['submission'])
    return token
  }

  /**
   * Release a submission only if the token still owns the lock.
   */
  endSubmission(token: object): void {
    if (this.activeSubmission !== token) return
    this.activeSubmission = undefined
    this.queueNotification([], ['submission'])
  }

  isSubmitting(): boolean {
    return this.activeSubmission !== undefined
  }

  getSubmitCount(): number {
    return this.submitCount
  }

  /**
   * Release runtime resources owned by this store.
   *
   * The values and configuration remain reusable because React StrictMode can
   * run effect cleanup and setup again for the same mounted store instance.
   */
  dispose(): void {
    if (this.pendingValidations) {
      for (const controller of this.pendingValidations.values()) {
        controller.abort()
      }
      this.pendingValidations.clear()
    }
    this.validatingFields?.clear()
    this.validatedFields?.clear()

    if (this.subscriptions) {
      for (const callbacks of this.subscriptions.values()) callbacks.clear()
      this.subscriptions.clear()
    }
    if (this.internalFieldSubscriptions) {
      for (const callbacks of this.internalFieldSubscriptions.values()) callbacks.clear()
      this.internalFieldSubscriptions.clear()
    }
    this.subscriptionRoot = undefined
    this.globalSubscribers?.clear()
    this.fieldSnapshots?.clear()
    this.exposedFieldSnapshots = undefined
    this.invalidateExposedValues()

    this.pendingNotificationPaths?.clear()
    this.pendingSlices?.clear()
    this.fieldErrorRevisions.clear()
    this.resetRevision++
    this.markSyncValidationsStale(undefined, true)
    this.recordExternalValidationTouch(undefined, '')
    this.activeSubmission = undefined
  }

  /**
   * Reset form to initial values
   */
  reset(newInitialValues?: Partial<Values>): void {
    let resetValues: Values
    let resetIsPlainTree: boolean
    if (!newInitialValues && this.initialIsPlainTree && !this.hasComputedFields) {
      resetValues = this.initialValues
      resetIsPlainTree = true
    } else {
      const mergedInitialValues = newInitialValues
        ? Object.assign(
            cloneShallowContainer(this.initialValues) as Values,
            newInitialValues
          )
        : this.initialValues
      const graph = { isPlainTree: true }
      const clonedReset = cloneFormValue(mergedInitialValues, graph)
      resetValues = this.hasComputedFields
        ? this.applyComputedFields(clonedReset).values
        : clonedReset
      resetIsPlainTree = graph.isPlainTree
    }

    const subscribedPaths: string[] = []
    if (this.subscriptions && this.subscriptions.size > 0) {
      for (const path of this.subscriptions.keys()) subscribedPaths.push(path)
    }
    if (this.internalFieldSubscriptions && this.internalFieldSubscriptions.size > 0) {
      if (subscribedPaths.length === 0) {
        for (const path of this.internalFieldSubscriptions.keys()) subscribedPaths.push(path)
      } else {
        const seen = new Set(subscribedPaths)
        for (const path of this.internalFieldSubscriptions.keys()) {
          if (!seen.has(path)) subscribedPaths.push(path)
        }
      }
    }

    if (this.pendingValidations && this.pendingValidations.size > 0) {
      for (const controller of this.pendingValidations.values()) {
        controller.abort()
      }
      this.pendingValidations.clear()
    }
    this.validatingFields?.clear()
    this.validatedFields?.clear()

    this.values = resetValues
    this.initialValues = resetValues
    this.initialIsPlainTree = resetIsPlainTree
    this.scalarNoopSafe = resetIsPlainTree && !this.hasComputedFields
    this.structureMatchesInitial = this.scalarNoopSafe
    this.errors = {}
    this.errorCount = 0
    this.errorRevision++
    this.resetRevision++
    this.fieldErrorRevisions.clear()
    this.markSyncValidationsStale(undefined, true)
    this.recordExternalValidationTouch(undefined, '')
    this.touched = {}
    this.dirtyLeafPaths?.clear()
    this.dirtyPathCounts?.clear()
    this.fieldSnapshots?.clear()
    this.exposedFieldSnapshots = undefined
    this.invalidateExposedValues()
    this.activeSubmission = undefined
    this.submitCount = 0

    this.queueNotification(subscribedPaths, [
      'values',
      'errors',
      'valid',
      'touched',
      'dirty',
      'validating',
      'submission',
    ])
  }

  /**
   * Get all errors
   */
  getErrors(): Partial<Record<Path<Values>, string>> {
    return { ...this.errors }
  }

  /**
   * Get all touched fields
   */
  getTouchedFields(): Partial<Record<Path<Values>, boolean>> {
    return { ...this.touched }
  }

  /**
   * Check if form is dirty (any field changed)
   */
  isDirty(): boolean {
    if (this.values === this.initialValues) return false
    if (this.dirtyLeafPaths && this.dirtyLeafPaths.size > 0) return true
    if (this.structureMatchesInitial && this.scalarNoopSafe) return false
    return !isDeepEqual(this.values, this.initialValues)
  }

  /**
   * Check if form is valid (no errors)
   */
  isValid(): boolean {
    return this.errorCount === 0
  }
}
