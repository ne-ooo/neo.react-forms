/**
 * useForm hook - The main API for @lpm.dev/neo.react-forms
 *
 * Key features:
 * - Perfect TypeScript inference from initialValues (no generics needed!)
 * - Field-level subscriptions for isolated re-renders
 * - Fully typed paths with autocomplete
 * - Built-in validation support
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type ReactNode,
} from 'react'
import {
  FormStore,
  getValueByPath,
  type FormStoreSlice,
  type SyncValidationToken,
} from '../core/store.js'
import { Field as FieldComponent } from '../components/Field.js'
import { FieldArray as FieldArrayComponent } from '../components/FieldArray.js'
import {
  createBoundUseField,
  createBoundUseFormState,
  type FieldHookOperations,
} from './boundHooks.js'
import { createLazyImmutableSnapshot } from '../utils/immutable.js'
import type {
  UseFormOptions,
  UseFormReturn,
  Path,
  ArrayPath,
  ValueAtPath,
  FieldState,
  ValidationSchema,
  Validator,
  ValidationContext,
  FieldComponentProps,
  FieldArrayComponentProps,
  DeepReadonly,
} from '../types.js'

const EMPTY_ERRORS = Object.freeze({}) as Record<never, never>

const SLICE_BIT: Record<FormStoreSlice, number> = {
  values: 1,
  errors: 2,
  valid: 4,
  touched: 8,
  dirty: 16,
  validating: 32,
  submission: 64,
}

interface LazyValidationContextTarget<Values extends object> {
  name: Path<Values>
  signal: AbortSignal | undefined
  values: DeepReadonly<Values>
}

function createValidationContextProxyHandler<Values extends object>(
  resolve: (name: Path<Values>) => AbortSignal
): ProxyHandler<LazyValidationContextTarget<Values>> {
  let explicitSignals: WeakSet<object> | undefined
  const materialize = (target: LazyValidationContextTarget<Values>): void => {
    if (!explicitSignals?.has(target) && target.signal === undefined) {
      target.signal = resolve(target.name)
    }
  }
  return {
    get(target, key, receiver) {
      if (key === 'signal') materialize(target)
      return Reflect.get(target, key, receiver)
    },
    set(target, key, value, receiver) {
      if (key === 'signal') {
        ;(explicitSignals ??= new WeakSet()).add(target)
      }
      return Reflect.set(target, key, value, receiver)
    },
    deleteProperty(target, key) {
      if (key === 'signal') {
        ;(explicitSignals ??= new WeakSet()).add(target)
      }
      return Reflect.deleteProperty(target, key)
    },
    defineProperty(target, key, descriptor) {
      if (key === 'signal') {
        if (
          !('value' in descriptor) &&
          !('get' in descriptor) &&
          !('set' in descriptor)
        ) {
          materialize(target)
        }
        ;(explicitSignals ??= new WeakSet()).add(target)
      }
      return Reflect.defineProperty(target, key, descriptor)
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === 'signal') materialize(target)
      return Reflect.getOwnPropertyDescriptor(target, key)
    },
    preventExtensions(target) {
      materialize(target)
      return Reflect.preventExtensions(target)
    },
  }
}

function createLazyValidationContext<Values extends object>(
  name: Path<Values>,
  values: DeepReadonly<Values>,
  handler: ProxyHandler<LazyValidationContextTarget<Values>>
): ValidationContext<Values> {
  return new Proxy<LazyValidationContextTarget<Values>>(
    { name, signal: undefined, values },
    handler
  ) as unknown as ValidationContext<Values>
}

function createDetachedSignal(aborted: boolean): AbortSignal {
  const controller = new AbortController()
  if (aborted) controller.abort()
  return controller.signal
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

function getValidatorForPath<Values extends object>(
  schema: ValidationSchema<Values> | undefined,
  path: string
): Validator<unknown, Values> | Validator<unknown, Values>[] | undefined {
  if (!schema) return undefined

  if (path.indexOf('.') === -1) {
    return (schema as Record<string, unknown>)[path] as
      | Validator<unknown, Values>
      | Validator<unknown, Values>[]
      | undefined
  }

  const keys = path.split('.')
  let current: unknown = schema

  for (const key of keys) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined
    }

    // Array item validation schemas describe one item, so numeric path
    // segments do not appear in the schema itself.
    if (/^\d+$/.test(key) && !(key in (current as Record<string, unknown>))) {
      continue
    }
    current = (current as Record<string, unknown>)[key]
  }

  return current as
    | Validator<unknown, Values>
    | Validator<unknown, Values>[]
    | undefined
}

const RESERVED_VALIDATION_PATH_SEGMENTS = new Set([
  '__proto__',
  'prototype',
  'constructor',
])

function assertSafeValidationPath(path: string): void {
  if (!path) {
    throw new Error(`Unsafe form validation error path: ${path}`)
  }
  const firstDot = path.indexOf('.')
  if (firstDot === -1) {
    if (RESERVED_VALIDATION_PATH_SEGMENTS.has(path)) {
      throw new Error(`Unsafe form validation error path: ${path}`)
    }
    return
  }
  let start = 0
  while (true) {
    const nextDot = path.indexOf('.', start)
    const segment = nextDot === -1 ? path.slice(start) : path.slice(start, nextDot)
    if (RESERVED_VALIDATION_PATH_SEGMENTS.has(segment)) {
      throw new Error(`Unsafe form validation error path: ${path}`)
    }
    if (nextDot === -1) return
    start = nextDot + 1
  }
}

function mergeFormValidationErrors<Values extends object>(
  target: Partial<Record<Path<Values>, string>>,
  source: Partial<Record<Path<Values>, string>>
): void {
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError('Form validation must return an error record')
  }
  const prototype = Object.getPrototypeOf(source)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('Form validation must return a plain error record')
  }

  for (const [path, error] of Object.entries(source)) {
    assertSafeValidationPath(path)
    if (typeof error !== 'string') {
      throw new TypeError(`Form validation error at "${path}" must be a string`)
    }
    target[path as Path<Values>] = error
  }
}

/**
 * Main useForm hook
 *
 * @example
 * ```tsx
 * const form = useForm({
 *   initialValues: {
 *     email: '',
 *     password: '',
 *     profile: {
 *       firstName: '',
 *       lastName: ''
 *     }
 *   },
 *   validate: {
 *     email: (value) => !value ? 'Required' : null,
 *     password: (value) => value.length < 8 ? 'Too short' : null
 *   },
 *   onSubmit: async (values) => {
 *     await api.register(values)
 *   }
 * })
 *
 * // Perfect TypeScript inference!
 * form.setFieldValue('email', 'test@example.com') // ✓ typed
 * form.setFieldValue('profile.firstName', 'John') // ✓ nested paths
 * form.setFieldValue('invalid', 'value') // ✗ TypeScript error
 * ```
 */
export function useForm<Values extends object>(
  options: UseFormOptions<Values>
): UseFormReturn<Values> {
  const { initialValues, validate, validateForm, onSubmit, onSubmitError, mode = 'onBlur', reValidateMode = 'onChange', computed } = options

  // Create one store per mounted form instance. initialValues and computed are
  // intentionally snapshots; reset() is the API for changing the baseline.
  const [store] = useState(() => new FormStore(initialValues, computed))
  const observedSliceMask = useRef(0)
  let renderSliceMask = 0
  const storeRequestedOwnerRender = useRef(false)
  const renderedFromStoreUpdate = storeRequestedOwnerRender.current
  const [useBoundFormState] = useState(() => createBoundUseFormState(store))
  const registeredFieldValidators = useRef<Map<
    string,
    Array<{
      token: symbol
      validator: Validator<unknown, Values>
    }>
  > | null>(null)
  const formValidationGeneration = useRef(0)
  const validationConfigGeneration = useRef(0)
  const previousValidationConfig = useRef({ validate, validateForm })

  const registerFieldValidator = useCallback(
    <P extends Path<Values>>(
      name: P,
      validator: Validator<ValueAtPath<Values, P>, Values>
    ): (() => void) => {
      assertSafeValidationPath(name)
      formValidationGeneration.current++
      store.cancelValidation(name)
      const token = Symbol(name)
      const map = (registeredFieldValidators.current ??= new Map())
      const registrations = map.get(name) ?? []
      registrations.push({
        token,
        validator: validator as Validator<unknown, Values>,
      })
      map.set(name, registrations)

      return () => {
        const currentMap = registeredFieldValidators.current
        const currentRegistrations = currentMap?.get(name)
        if (!currentRegistrations) return
        const registrationIndex = currentRegistrations.findIndex(
          (registration) => registration.token === token
        )
        if (registrationIndex === -1) return
        const wasActive = registrationIndex === currentRegistrations.length - 1
        currentRegistrations.splice(registrationIndex, 1)
        if (currentRegistrations.length === 0) {
          currentMap!.delete(name)
        }
        if (wasActive) {
          formValidationGeneration.current++
          store.cancelValidation(name)
        }
      }
    },
    [store]
  )

  // Re-render only for form-state slices actually read by the owner. A form
  // that only renders bound Fields stays isolated from unrelated field work.
  useSyncExternalStore(
    useCallback(
      (callback) =>
        store.subscribeToStore((changedSlices) => {
          const mask = observedSliceMask.current
          if (mask === 0) return
          for (const slice of changedSlices) {
            if ((mask & SLICE_BIT[slice]) !== 0) {
              storeRequestedOwnerRender.current = true
              callback()
              return
            }
          }
        }),
      [store]
    ),
    useCallback(() => store.getVersion(), [store]),
    useCallback(() => store.getVersion(), [store])
  )

  // Commit only the slices read by this render. Reads made later from event
  // handlers or imperative code do not widen the component subscription.
  useEffect(() => {
    observedSliceMask.current = renderSliceMask
    storeRequestedOwnerRender.current = false
  })

  useEffect(() => {
    const previous = previousValidationConfig.current
    if (previous.validate === validate && previous.validateForm === validateForm) {
      return
    }
    previousValidationConfig.current = { validate, validateForm }
    if (renderedFromStoreUpdate) return
    validationConfigGeneration.current++
    formValidationGeneration.current++
    store.cancelAllValidations()
  }, [renderedFromStoreUpdate, store, validate, validateForm])

  const runFieldValidation = useCallback(
    async (
      name: Path<Values>,
      validators: Validator<unknown, Values> | Validator<unknown, Values>[]
    ): Promise<{ error: string | undefined; current: boolean }> => {
      const configGeneration = validationConfigGeneration.current
      const resetRevision = store.getResetRevision()
      const sourceValues = store.getInternalValues()
      const rawValue = getValueByPath(sourceValues, name)
      const readonlyValues = createLazyImmutableSnapshot(sourceValues)
      const value =
        rawValue !== null && typeof rawValue === 'object'
          ? getValueByPath(readonlyValues, name)
          : rawValue

      let controller: AbortController | undefined
      let detachedController = false
      let registeredDetached = false
      let syncToken: SyncValidationToken | undefined
      let settled = false
      let settledAborted = false

      if (store.isFieldValidating(name)) {
        // Abort the previous async run in-place without emitting an
        // intermediate non-validating state.
        controller = store.startValidation(name)
      } else {
        store.markValidated(name)
        syncToken = store.beginSyncFieldValidation(name)
      }

      const releaseSyncToken = (): { stale: boolean; aborted: boolean } => {
        if (!syncToken) return { stale: false, aborted: false }
        const aborted = syncToken.aborted
        const stale = store.endSyncFieldValidation(syncToken)
        syncToken = undefined
        return { stale, aborted }
      }

      const isSyncRunAborted = (): boolean =>
        (syncToken?.aborted ?? false) ||
        store.getResetRevision() !== resetRevision ||
        validationConfigGeneration.current !== configGeneration

      const isSyncRunStale = (): boolean =>
        (syncToken?.stale ?? false) ||
        isSyncRunAborted() ||
        store.getInternalValues() !== sourceValues

      const ensureController = (): AbortController => {
        if (controller) return controller
        if (settled) {
          controller = new AbortController()
          if (settledAborted) controller.abort()
          detachedController = true
          return controller
        }
        const aborted = isSyncRunAborted()
        const stale = isSyncRunStale()
        const tokenState = releaseSyncToken()
        if (aborted || stale || tokenState.stale || tokenState.aborted) {
          controller = new AbortController()
          if (aborted || tokenState.aborted) {
            controller.abort()
          } else {
            // Stale via manual error (not yet aborted): register so a later
            // reset/cancel still aborts this signal.
            store.registerDetachedAbortController(name, controller)
            registeredDetached = true
          }
          detachedController = true
          return controller
        }
        controller = store.startValidation(name)
        return controller
      }

      const context = createLazyValidationContext<Values>(
        name,
        readonlyValues,
        createValidationContextProxyHandler<Values>(() => ensureController().signal)
      )

      let crossedAsyncBoundary = false
      try {
        let error: string | undefined
        if (Array.isArray(validators)) {
          if (validators.length === 0) {
            // Match HEAD's `await runValidators(...)` when no validators run.
            await undefined
          } else {
            const firstValidator = validators[0]!
            const firstRaw = firstValidator(value, readonlyValues, context)
            if (
              !isPromiseLike(firstRaw) &&
              (validators.length === 1 ||
                (firstRaw !== null && firstRaw !== undefined))
            ) {
              error =
                firstRaw !== null && firstRaw !== undefined
                  ? firstRaw
                  : undefined
              // Match HEAD's `await validator(...)` inside `runValidators`
              // plus `await runValidators(...)` in `runFieldValidation`.
              await undefined
              await undefined
            } else {
              ensureController()
              crossedAsyncBoundary = true
              error = await (async () => {
                const first = (await firstRaw) as string | null | undefined
                if (first !== null && first !== undefined) {
                  return first
                }
                for (let i = 1; i < validators.length; i++) {
                  const validator = validators[i]!
                  const next = (await validator(
                    value,
                    readonlyValues,
                    context
                  )) as string | null | undefined
                  if (next !== null && next !== undefined) {
                    return next
                  }
                }
                return undefined
              })()
            }
          }
        } else {
          const rawResult = validators(value, readonlyValues, context)
          if (isPromiseLike(rawResult)) {
            ensureController()
            crossedAsyncBoundary = true
            error = await (async () => {
              const resolved = (await rawResult) as string | null | undefined
              return resolved !== null && resolved !== undefined
                ? resolved
                : undefined
            })()
          } else {
            error =
              rawResult !== null && rawResult !== undefined
                ? rawResult
                : undefined
            // Match HEAD's `await validator(...)` inside `runValidators`
            // plus `await runValidators(...)` in `runFieldValidation`.
            await undefined
            await undefined
          }
        }

        const wasAborted =
          (controller?.signal.aborted ?? false) || isSyncRunAborted()
        const tokenState = releaseSyncToken()
        const current =
          (controller
            ? !detachedController && store.isValidationCurrent(name, controller)
            : !tokenState.stale && !store.isFieldValidating(name)) &&
          store.getResetRevision() === resetRevision &&
          store.getInternalValues() === sourceValues &&
          validationConfigGeneration.current === configGeneration

        if (wasAborted || tokenState.aborted) {
          settledAborted = true
        }
        if (current) {
          store.setError(name, error)
        }
        return { error, current }
      } catch (error) {
        if (!crossedAsyncBoundary) {
          // Match HEAD's async `runValidators()` rejection boundary when the
          // first validator threw synchronously before crossing an await.
          await undefined
        }
        if (controller?.signal.aborted || isSyncRunAborted()) {
          settledAborted = true
          return { error: undefined, current: false }
        }
        throw error
      } finally {
        settled = true
        releaseSyncToken()
        if (controller && registeredDetached) {
          store.unregisterDetachedAbortController(name, controller)
        }
        if (controller && !detachedController) {
          store.endValidation(name, controller)
        }
      }
    },
    [store]
  )

  // Validate a single field
  const validateField = useCallback(
    async <P extends Path<Values>>(name: P): Promise<boolean> => {
      const validators =
        registeredFieldValidators.current?.get(name)?.at(-1)?.validator ??
        getValidatorForPath(validate, name)

      if (!validators) {
        store.cancelValidation(name)
        store.markValidated(name)
        store.setError(name, undefined)
        return true
      }

      const { error, current } = await runFieldValidation(
        name,
        validators as Validator<unknown, Values> | Validator<unknown, Values>[]
      )
      return current && error === undefined
    },
    [runFieldValidation, validate, store]
  )

  // Keep the bound Field component type stable even when callers declare the
  // validation schema inline and therefore create a new validateField closure
  // on each form render. Changing a JSX component function unmounts its input.
  const validateFieldRef = useRef(validateField)
  useEffect(() => {
    validateFieldRef.current = validateField
  }, [validateField])
  const boundValidateField = useCallback(
    <P extends Path<Values>>(name: P) => validateFieldRef.current(name),
    []
  )

  useEffect(() => {
    return () => {
      formValidationGeneration.current++
      registeredFieldValidators.current?.clear()
      store.dispose()
    }
  }, [store])

  // Validate entire form
  const runFormValidation = useCallback(async (
    touchFields = false
  ): Promise<{ isValid: boolean; values: DeepReadonly<Values> }> => {
    const generation = ++formValidationGeneration.current
    const configGeneration = validationConfigGeneration.current
    const errorRevision = store.getErrorRevision()
    const resetRevision = store.getResetRevision()
    // Run all field validators
    const currentValues = store.getInternalValues()
    const readonlyValues = createLazyImmutableSnapshot(currentValues)
    const values = readonlyValues
    let errors: Partial<Record<Path<Values>, string>> | undefined
    const setErrorEntry = (path: Path<Values>, message: string): void => {
      ;(errors ??= Object.create(null) as Partial<Record<Path<Values>, string>>)[path] = message
    }

    const taskNames: Path<Values>[] = []
    const taskValidators: Array<
      Validator<unknown, Values> | Validator<unknown, Values>[]
    > = []
    const registeredMap = registeredFieldValidators.current
    const hasRegistered = registeredMap !== null && registeredMap.size > 0
    let taskIndexByName: Map<string, number> | undefined

    const ensureTaskIndexMap = (): Map<string, number> => {
      if (!taskIndexByName) {
        taskIndexByName = new Map<string, number>()
        for (let i = 0; i < taskNames.length; i++) {
          taskIndexByName.set(taskNames[i]!, i)
        }
      }
      return taskIndexByName
    }

    const addTask = (
      path: string,
      validators: Validator<unknown, Values> | Validator<unknown, Values>[],
      needsDedupe: boolean
    ): void => {
      if (taskIndexByName || needsDedupe) {
        const indexMap = ensureTaskIndexMap()
        const existingIndex = indexMap.get(path)
        if (existingIndex !== undefined) {
          taskValidators[existingIndex] = validators
          return
        }
        indexMap.set(path, taskNames.length)
      }
      taskNames.push(path as Path<Values>)
      taskValidators.push(validators)
    }

    if (validate) {
      // Expand nested schemas, including the schema for every current array item.
      const collectValidationTasks = (obj: unknown, prefix = ''): void => {
        if (obj === null || obj === undefined || typeof obj !== 'object') {
          return
        }

        const keys = Object.keys(obj)
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i]!
          const validators = (obj as Record<string, unknown>)[key]
          const path = prefix ? `${prefix}.${key}` : key
          assertSafeValidationPath(path)

          // Check if this is a validator function or array of validators
          if (typeof validators === 'function' || Array.isArray(validators)) {
            addTask(
              path,
              validators as Validator<unknown, Values> | Validator<unknown, Values>[],
              prefix !== '' || key.indexOf('.') !== -1
            )
          } else if (validators !== null && typeof validators === 'object') {
            const fieldValue = getValueByPath(currentValues, path)
            if (Array.isArray(fieldValue)) {
              fieldValue.forEach((_, index) => {
                collectValidationTasks(validators, `${path}.${index}`)
              })
            } else {
              collectValidationTasks(validators, path)
            }
          }
        }
      }

      collectValidationTasks(validate)
    }

    if (hasRegistered) {
      for (const [name, registrations] of registeredMap!) {
        const validator = registrations.at(-1)?.validator
        if (!validator) continue
        assertSafeValidationPath(name)
        addTask(name, validator, true)
      }
    }

    const taskCount = taskNames.length
    // Mark all task fields validated up front (matching startValidation()
    // semantics) so reValidateMode triggers even if validation throws or is
    // still pending.
    store.markValidatedBatch(taskNames)

    let controllers: Map<Path<Values>, AbortController> | undefined
    let detachedControllers: Map<Path<Values>, AbortController> | undefined
    let registeredDetachedControllers: Map<Path<Values>, AbortController> | undefined
    let settled = false
    let formWideAborted = false
    let settledAbortedFields: Set<Path<Values>> | undefined

    // If any task fields already have an in-flight async validation, take over
    // their controllers up front in a single batch so there is no
    // true -> false -> true validating flicker and reentrant field validations
    // started during this run are never cancelled by later loop iterations.
    if (taskCount > 0 && store.isValidating()) {
      store.batch(() => {
        for (let i = 0; i < taskCount; i++) {
          const name = taskNames[i]!
          if (store.isFieldValidating(name)) {
            ;(controllers ??= new Map()).set(
              name,
              store.startFormFieldValidation(name)
            )
          }
        }
      })
    }

    const externalValidationStart = store.beginFormValidationWatch()

    const isFieldOrFormAborted = (name: Path<Values>): boolean =>
      generation !== formValidationGeneration.current ||
      store.getResetRevision() !== resetRevision ||
      validationConfigGeneration.current !== configGeneration ||
      store.hasFieldBeenExternallyValidated(externalValidationStart, name)

    const getOrStartController = (name: Path<Values>): AbortController => {
      const existing = controllers?.get(name)
      if (existing) return existing
      const existingDetached = detachedControllers?.get(name)
      if (existingDetached) return existingDetached
      if (settled) {
        const detached = new AbortController()
        if (formWideAborted || settledAbortedFields?.has(name)) detached.abort()
        ;(detachedControllers ??= new Map()).set(name, detached)
        return detached
      }
      if (isFieldOrFormAborted(name)) {
        const detached = new AbortController()
        detached.abort()
        ;(detachedControllers ??= new Map()).set(name, detached)
        return detached
      }
      if (
        store.getErrorRevision() !== errorRevision ||
        store.getInternalValues() !== currentValues
      ) {
        const detached = new AbortController()
        store.registerDetachedAbortController(name, detached)
        ;(registeredDetachedControllers ??= new Map()).set(name, detached)
        ;(detachedControllers ??= new Map()).set(name, detached)
        return detached
      }
      const controller = store.startFormFieldValidation(name)
      ;(controllers ??= new Map()).set(name, controller)
      return controller
    }

    const resolveContextSignal = (name: Path<Values>): AbortSignal => {
      const existing = controllers?.get(name)
      if (existing) return existing.signal
      if (settled) {
        return createDetachedSignal(
          formWideAborted || (settledAbortedFields?.has(name) ?? false)
        )
      }
      return getOrStartController(name).signal
    }

    const contextHandler = createValidationContextProxyHandler<Values>(
      resolveContextSignal
    )

    const ensureAllTaskControllers = (): void => {
      if (taskCount === 0) return
      if (controllers && controllers.size === taskCount) return
      store.batch(() => {
        for (let i = 0; i < taskCount; i++) {
          getOrStartController(taskNames[i]!)
        }
      })
    }

    let validationsEnded = false
    const endValidations = (abort = false): void => {
      if (registeredDetachedControllers && registeredDetachedControllers.size > 0) {
        for (const [name, controller] of registeredDetachedControllers) {
          if (abort) controller.abort()
          store.unregisterDetachedAbortController(name, controller)
        }
        registeredDetachedControllers.clear()
      }
      if (validationsEnded || !controllers || controllers.size === 0) return
      store.batch(() => {
        for (const [name, controller] of controllers!) {
          if (abort) controller.abort()
          store.endValidation(name, controller)
        }
      })
      validationsEnded = true
    }

    try {
      let asyncPromises:
        | Array<
            Promise<{
              taskIndex: number
              name: Path<Values>
              error: string | undefined
              current: boolean
            }>
          >
        | undefined
      let syncErrorsByIndex: Map<number, string> | undefined
      let hasStaleResult = false
      let hasSyncTask = false
      let maxSyncValidatorsRun = 0

      const isSyncTaskCurrent = (syncName: Path<Values>): boolean => {
        const controller = controllers?.get(syncName)
        if (controller) {
          return (
            store.isValidationCurrent(syncName, controller) &&
            store.getResetRevision() === resetRevision &&
            store.getInternalValues() === currentValues &&
            validationConfigGeneration.current === configGeneration &&
            !store.hasFieldBeenExternallyValidated(externalValidationStart, syncName)
          )
        }
        if (detachedControllers?.has(syncName)) return false
        return (
          store.getResetRevision() === resetRevision &&
          store.getInternalValues() === currentValues &&
          validationConfigGeneration.current === configGeneration &&
          !store.hasFieldBeenExternallyValidated(externalValidationStart, syncName)
        )
      }

      const scheduleSyncCurrencyCheck = (
        syncName: Path<Values>,
        isEmptyArray: boolean
      ): void => {
        if (isEmptyArray) {
          queueMicrotask(() => {
            if (!hasStaleResult && !isSyncTaskCurrent(syncName)) {
              hasStaleResult = true
            }
          })
        } else {
          queueMicrotask(() => {
            queueMicrotask(() => {
              if (!hasStaleResult && !isSyncTaskCurrent(syncName)) {
                hasStaleResult = true
              }
            })
          })
        }
      }

      for (let taskIndex = 0; taskIndex < taskCount; taskIndex++) {
        const name = taskNames[taskIndex]!
        const validators = taskValidators[taskIndex]!
        const rawValue = getValueByPath(currentValues, name)
        const value =
          rawValue !== null && typeof rawValue === 'object'
            ? getValueByPath(readonlyValues, name)
            : rawValue
        const context = createLazyValidationContext<Values>(
          name,
          readonlyValues,
          contextHandler
        )

        try {
          if (Array.isArray(validators)) {
            if (validators.length === 0) {
              hasSyncTask = true
              scheduleSyncCurrencyCheck(name, true)
            } else {
              const firstValidator = validators[0]!
              const firstRaw = firstValidator(value, readonlyValues, context)
              if (
                !isPromiseLike(firstRaw) &&
                (validators.length === 1 ||
                  (firstRaw !== null && firstRaw !== undefined))
              ) {
                hasSyncTask = true
                maxSyncValidatorsRun = 1
                scheduleSyncCurrencyCheck(name, false)
                if (firstRaw !== null && firstRaw !== undefined) {
                  if (asyncPromises) {
                    ;(syncErrorsByIndex ??= new Map()).set(taskIndex, firstRaw)
                  } else {
                    setErrorEntry(name, firstRaw)
                  }
                }
              } else {
                const controller = getOrStartController(name)
                const isDetached = detachedControllers?.get(name) === controller
                const capturedTaskIndex = taskIndex
                const validatorArray = validators
                ;(asyncPromises ??= []).push(
                  (async () =>
                    await (async () => {
                      try {
                        const error = await (async () => {
                          const first = (await firstRaw) as
                            | string
                            | null
                            | undefined
                          if (first !== null && first !== undefined) {
                            return first
                          }
                          for (let i = 1; i < validatorArray.length; i++) {
                            const validator = validatorArray[i]!
                            const next = (await validator(
                              value,
                              readonlyValues,
                              context
                            )) as string | null | undefined
                            if (next !== null && next !== undefined) {
                              return next
                            }
                          }
                          return undefined
                        })()
                        const current =
                          !isDetached &&
                          store.isValidationCurrent(name, controller) &&
                          store.getResetRevision() === resetRevision &&
                          store.getInternalValues() === currentValues &&
                          validationConfigGeneration.current === configGeneration
                        return { taskIndex: capturedTaskIndex, name, error, current }
                      } catch (err) {
                        if (controller.signal.aborted) {
                          return {
                            taskIndex: capturedTaskIndex,
                            name,
                            error: undefined,
                            current: false,
                          }
                        }
                        throw err
                      }
                    })())()
                )
              }
            }
          } else {
            const rawResult = validators(value, readonlyValues, context)
            if (isPromiseLike(rawResult)) {
              const controller = getOrStartController(name)
              const isDetached = detachedControllers?.get(name) === controller
              const startPromise = rawResult
              const capturedTaskIndex = taskIndex
              ;(asyncPromises ??= []).push(
                (async () =>
                  await (async () => {
                    try {
                      const error = await (async () => {
                        const resolved = (await startPromise) as
                          | string
                          | null
                          | undefined
                        return resolved !== null && resolved !== undefined
                          ? resolved
                          : undefined
                      })()
                      const current =
                        !isDetached &&
                        store.isValidationCurrent(name, controller) &&
                        store.getResetRevision() === resetRevision &&
                        store.getInternalValues() === currentValues &&
                        validationConfigGeneration.current === configGeneration
                      return { taskIndex: capturedTaskIndex, name, error, current }
                    } catch (err) {
                      if (controller.signal.aborted) {
                        return {
                          taskIndex: capturedTaskIndex,
                          name,
                          error: undefined,
                          current: false,
                        }
                      }
                      throw err
                    }
                  })())()
              )
            } else {
              hasSyncTask = true
              maxSyncValidatorsRun = 1
              scheduleSyncCurrencyCheck(name, false)
              if (rawResult !== null && rawResult !== undefined) {
                if (asyncPromises) {
                  ;(syncErrorsByIndex ??= new Map()).set(taskIndex, rawResult)
                } else {
                  setErrorEntry(name, rawResult)
                }
              }
            }
          }
        } catch (err) {
          const capturedTaskIndex = taskIndex
          const capturedField = name
          const capturedError = err
          ;(asyncPromises ??= []).push(
            (async () =>
              await (async () => {
                try {
                  await Promise.reject(capturedError)
                  return {
                    taskIndex: capturedTaskIndex,
                    name: capturedField,
                    error: undefined,
                    current: true,
                  }
                } catch (rejectedErr) {
                  const failedController =
                    controllers?.get(capturedField) ??
                    detachedControllers?.get(capturedField)
                  if (
                    failedController?.signal.aborted ||
                    isFieldOrFormAborted(capturedField)
                  ) {
                    return {
                      taskIndex: capturedTaskIndex,
                      name: capturedField,
                      error: undefined,
                      current: false,
                    }
                  }
                  throw rejectedErr
                }
              })())()
          )
        }
      }

      if (asyncPromises && asyncPromises.length > 0) {
        // Ensure all task fields report validating state while async,
        // multi-element array, or throwing tasks are in flight.
        ensureAllTaskControllers()
        if (hasSyncTask) {
          // Pace mixed sync + async runs to match HEAD's map-async completion
          // tick (2 for empty arrays, 3 for single-validator sync tasks).
          // Per-field currency was already scheduled in exact declaration order.
          const syncPacingTicks = maxSyncValidatorsRun + 2
          asyncPromises.push(
            (async () => {
              for (let t = 0; t < syncPacingTicks; t++) {
                await undefined
              }
              return {
                taskIndex: -1,
                name: '' as Path<Values>,
                error: undefined,
                current: true,
              }
            })()
          )
        }
        const results = await Promise.all(asyncPromises)
        let asyncErrorsByIndex: Map<number, string> | undefined
        for (let i = 0; i < results.length; i++) {
          const result = results[i]!
          if (result.taskIndex < 0) continue
          if (!result.current) {
            hasStaleResult = true
          } else if (result.error !== undefined) {
            ;(asyncErrorsByIndex ??= new Map()).set(result.taskIndex, result.error)
          }
        }
        if (
          (asyncErrorsByIndex && asyncErrorsByIndex.size > 0) ||
          (syncErrorsByIndex && syncErrorsByIndex.size > 0)
        ) {
          // Preserve exact validationTaskList key insertion order when sync and
          // async field validators both produce errors.
          const orderedErrors = Object.create(null) as Partial<
            Record<Path<Values>, string>
          >
          for (let i = 0; i < taskCount; i++) {
            const name = taskNames[i]!
            const message =
              errors?.[name] ??
              syncErrorsByIndex?.get(i) ??
              asyncErrorsByIndex?.get(i)
            if (message !== undefined) orderedErrors[name] = message
          }
          errors = orderedErrors
        }
      } else if (taskCount > 0) {
        // Match HEAD's Promise.all(tasks.map(async () => await runFieldValidation(...)))
        // exact microtask timing: 4 ticks for empty-array-only forms, 5 ticks
        // when any single-validator sync field ran. Per-field currency checks
        // were already scheduled in exact declaration order at tick 1 / tick 2.
        const totalSyncMicrotasks = maxSyncValidatorsRun + 4
        for (let t = 0; t < totalSyncMicrotasks; t++) {
          await undefined
        }
      } else {
        await undefined
      }

      // A newer field validation superseded this form validation. Treat the
      // form result as stale instead of clearing errors or allowing submit.
      if (
        hasStaleResult ||
        generation !== formValidationGeneration.current ||
        store.getResetRevision() !== resetRevision ||
        store.getErrorRevision() !== errorRevision ||
        validationConfigGeneration.current !== configGeneration
      ) {
        if (
          generation !== formValidationGeneration.current ||
          store.getResetRevision() !== resetRevision ||
          validationConfigGeneration.current !== configGeneration
        ) {
          formWideAborted = true
        }
        return { isValid: false, values }
      }

      // Run form-level validation
      if (validateForm) {
        const rawFormErrors = validateForm(values)
        let formErrors: Partial<Record<Path<Values>, string>> | null | undefined
        if (isPromiseLike(rawFormErrors)) {
          // Ensure form.isValidating and task fields reflect pending async
          // form-level validation even when all field validators were sync.
          ensureAllTaskControllers()
          formErrors = (await rawFormErrors) as
            | Partial<Record<Path<Values>, string>>
            | null
            | undefined
        } else {
          // Match HEAD's `await validateForm(values)` microtask boundary.
          await undefined
          formErrors = rawFormErrors
        }
        if (formErrors) {
          errors ??= Object.create(null) as Partial<Record<Path<Values>, string>>
          mergeFormValidationErrors(errors, formErrors)
        }
      }

      // Do not publish a form-level result when a newer field/form run or value
      // snapshot superseded it while asynchronous validation was running.
      let controllersCurrent = true
      if (controllers) {
        for (const [name, controller] of controllers) {
          if (!store.isValidationCurrent(name, controller)) {
            controllersCurrent = false
            break
          }
        }
      }
      if (
        generation !== formValidationGeneration.current ||
        store.getResetRevision() !== resetRevision ||
        store.getErrorRevision() !== errorRevision ||
        store.getInternalValues() !== currentValues ||
        validationConfigGeneration.current !== configGeneration ||
        !controllersCurrent ||
        store.hasFormValidationBeenSuperseded(externalValidationStart, taskNames)
      ) {
        if (
          generation !== formValidationGeneration.current ||
          store.getResetRevision() !== resetRevision ||
          validationConfigGeneration.current !== configGeneration
        ) {
          formWideAborted = true
        }
        return { isValid: false, values }
      }

      const errorKeys = errors ? (Object.keys(errors) as Path<Values>[]) : []
      let touchedPaths: Path<Values>[]
      if (!touchFields) {
        touchedPaths = []
      } else if (errorKeys.length === 0) {
        touchedPaths = taskNames
      } else {
        touchedPaths = Array.from(new Set<Path<Values>>([...taskNames, ...errorKeys]))
      }

      const nextErrors = errors ?? (EMPTY_ERRORS as Partial<Record<Path<Values>, string>>)
      if (controllers && controllers.size > 0) {
        store.batch(() => {
          for (const [name, controller] of controllers!) {
            store.endValidation(name, controller)
          }
          validationsEnded = true
          store.replaceErrors(nextErrors, touchedPaths)
        })
      } else {
        store.replaceErrors(nextErrors, touchedPaths)
      }

      return { isValid: errorKeys.length === 0, values }
    } catch (error) {
      formWideAborted = true
      endValidations(true)
      throw error
    } finally {
      if (!formWideAborted && store.hasFormValidationBeenSuperseded(externalValidationStart, taskNames)) {
        for (let i = 0; i < taskCount; i++) {
          const name = taskNames[i]!
          if (store.hasFieldBeenExternallyValidated(externalValidationStart, name)) {
            ;(settledAbortedFields ??= new Set()).add(name)
          }
        }
      }
      settled = true
      store.endFormValidationWatch()
      endValidations()
    }
  }, [validate, validateForm, store])

  const validateFormFn = useCallback(
    async (touchFields = false): Promise<boolean> =>
      (await runFormValidation(touchFields)).isValid,
    [runFormValidation]
  )

  // Form submission handler
  const handleSubmit = useCallback(
    async (e?: FormEvent) => {
      e?.preventDefault()

      const submission = store.startSubmission()
      if (!submission) return

      try {
        const { isValid, values } = await runFormValidation(true)
        if (!isValid || !onSubmit) return

        try {
          await onSubmit(values)
        } catch (error) {
          if (onSubmitError) {
            onSubmitError(error)
          } else {
            throw error
          }
        }
      } finally {
        store.endSubmission(submission)
      }
    },
    [runFormValidation, onSubmit, onSubmitError, store]
  )

  // Field operations
  const setFieldValue = useCallback(
    <P extends Path<Values>>(name: P, value: ValueAtPath<Values, P>) => {
      const wasValidated = store.hasValidated(name)
      store.setValue(name, value)

      const activeMode = wasValidated ? reValidateMode : mode
      if (activeMode === 'onChange' || activeMode === 'all') {
        void validateField(name).catch(() => undefined)
      }
    },
    [store, validateField, mode, reValidateMode]
  )

  const setFieldError = useCallback(
    <P extends Path<Values>>(name: P, error: string | undefined) => {
      store.setError(name, error)
    },
    [store]
  )

  const setFieldTouched = useCallback(
    <P extends Path<Values>>(name: P, touched: boolean) => {
      const wasValidated = store.hasValidated(name)
      store.setTouched(name, touched)

      const activeMode = wasValidated ? reValidateMode : mode
      if (touched && (activeMode === 'onBlur' || activeMode === 'all')) {
        void validateField(name).catch(() => undefined)
      }
    },
    [store, validateField, mode, reValidateMode]
  )

  const getFieldState = useCallback(
    <P extends Path<Values>>(
      name: P
    ): FieldState<DeepReadonly<ValueAtPath<Values, P>>> => {
      return store.getFieldState(name)
    },
    [store]
  )

  const reset = useCallback(
    (values?: Partial<Values>) => {
      store.reset(values)
    },
    [store]
  )

  const batch = useCallback(
    <Result,>(callback: () => Result): Result => store.batch(callback),
    [store]
  )

  const subscribe = useCallback(
    <P extends Path<Values>>(
      name: P,
      callback: (
        state: FieldState<DeepReadonly<ValueAtPath<Values, P>>>
      ) => void
    ) => {
      return store.subscribe(name, callback)
    },
    [store]
  )

  // Field component (pre-bound to this form)
  const BoundField = useCallback(
    function BoundField<P extends Path<Values>>(
      props: FieldComponentProps<Values, P>
    ): ReactNode {
      return (
        <FieldComponent
          {...props}
          store={store}
          mode={props.mode ?? mode}
          reValidateMode={props.reValidateMode ?? reValidateMode}
          validateField={boundValidateField}
          registerValidator={registerFieldValidator}
          preserveValidateDuringStoreRender={storeRequestedOwnerRender.current}
        />
      )
    },
    [store, mode, reValidateMode, boundValidateField, registerFieldValidator]
  ) as <P extends Path<Values>>(props: FieldComponentProps<Values, P>) => ReactNode

  // FieldArray component (pre-bound to this form)
  const BoundFieldArray = useCallback(
    function BoundFieldArray<P extends ArrayPath<Values>>(
      props: FieldArrayComponentProps<Values, P>
    ): ReactNode {
      return <FieldArrayComponent {...props} store={store} />
    },
    [store]
  ) as <P extends ArrayPath<Values>>(
    props: FieldArrayComponentProps<Values, P>
  ) => ReactNode

  const fieldOperations = useMemo<FieldHookOperations<Values>>(() => ({
    setFieldValue,
    setFieldError,
    setFieldTouched,
    validateField,
  }), [setFieldValue, setFieldError, setFieldTouched, validateField])
  const useBoundField = useMemo(
    () => createBoundUseField(store, fieldOperations),
    [fieldOperations, store]
  )

  return {
    // Form state is exposed through live getters. Reading a getter during
    // render subscribes the owner only to that state slice.
    get values(): DeepReadonly<Values> {
      renderSliceMask |= 1
      return store.getValues() as DeepReadonly<Values>
    },
    get errors() {
      renderSliceMask |= 2
      return store.getErrors()
    },
    get touched() {
      renderSliceMask |= 8
      return store.getTouchedFields()
    },
    get isSubmitting() {
      renderSliceMask |= 64
      return store.isSubmitting()
    },
    get isSubmitted() {
      renderSliceMask |= 64
      return store.getSubmitCount() > 0
    },
    get isValid() {
      renderSliceMask |= 4
      return store.isValid()
    },
    get isDirty() {
      renderSliceMask |= 16
      return store.isDirty()
    },
    get isValidating() {
      renderSliceMask |= 32
      return store.isValidating()
    },
    get submitCount() {
      renderSliceMask |= 64
      return store.getSubmitCount()
    },

    // Operations
    setFieldValue,
    setFieldError,
    setFieldTouched,
    getFieldState,
    validateField,
    validate: validateFormFn,
    handleSubmit,
    reset,
    batch,
    subscribe,

    // Hooks
    useField: useBoundField,
    useFormState: useBoundFormState,

    // Components
    Field: BoundField,
    FieldArray: BoundFieldArray,
  }
}
