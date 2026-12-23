/**
 * Tests for useForm hook
 */

import { describe, it, expect, vi } from 'vitest'
import { StrictMode, Suspense, startTransition, useState } from 'react'
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react'
import { useForm } from '../useForm.js'
import type { Validator } from '../../types.js'

function deferred<Value>() {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function SuspendForever({ promise }: { promise: Promise<never> }): never {
  throw promise
}

describe('useForm', () => {
  describe('initialization', () => {
    it('should initialize with initial values', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: {
            email: '',
            password: '',
          },
        })
      )

      expect(result.current.values).toEqual({
        email: '',
        password: '',
      })
    })

    it('should initialize with default form state', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: '' },
        })
      )

      expect(result.current.isSubmitting).toBe(false)
      expect(result.current.isSubmitted).toBe(false)
      expect(result.current.isValid).toBe(true)
      expect(result.current.isDirty).toBe(false)
      expect(result.current.submitCount).toBe(0)
    })

    it('should accept nested initial values', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: {
            user: {
              profile: {
                firstName: 'John',
                lastName: 'Doe',
              },
            },
          },
        })
      )

      expect(result.current.values).toEqual({
        user: {
          profile: {
            firstName: 'John',
            lastName: 'Doe',
          },
        },
      })
    })
  })

  describe('setFieldValue', () => {
    it('should update field value', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: {
            email: '',
            password: '',
          },
        })
      )

      act(() => {
        result.current.setFieldValue('email', 'test@example.com')
      })

      expect(result.current.values.email).toBe('test@example.com')
      expect(result.current.values.password).toBe('') // Other fields unchanged
    })

    it('should update nested field value', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: {
            user: {
              profile: {
                firstName: '',
                lastName: '',
              },
            },
          },
        })
      )

      act(() => {
        result.current.setFieldValue('user.profile.firstName', 'John')
      })

      expect(result.current.values.user.profile.firstName).toBe('John')
      expect(result.current.values.user.profile.lastName).toBe('') // Other fields unchanged
    })

    it('should mark form as dirty when value changes', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: '' },
        })
      )

      expect(result.current.isDirty).toBe(false)

      act(() => {
        result.current.setFieldValue('email', 'test@example.com')
      })

      expect(result.current.isDirty).toBe(true)
    })
  })

  describe('setFieldError', () => {
    it('should set field error', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: '' },
        })
      )

      expect(result.current.errors.email).toBeUndefined()
      expect(result.current.isValid).toBe(true)

      act(() => {
        result.current.setFieldError('email', 'Invalid email')
      })

      expect(result.current.errors.email).toBe('Invalid email')
      expect(result.current.isValid).toBe(false)
    })

    it('should clear field error when set to undefined', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: '' },
        })
      )

      act(() => {
        result.current.setFieldError('email', 'Invalid email')
      })

      expect(result.current.errors.email).toBe('Invalid email')

      act(() => {
        result.current.setFieldError('email', undefined)
      })

      expect(result.current.errors.email).toBeUndefined()
      expect(result.current.isValid).toBe(true)
    })
  })

  describe('setFieldTouched', () => {
    it('should mark field as touched', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: '' },
        })
      )

      expect(result.current.touched.email).toBeUndefined()

      act(() => {
        result.current.setFieldTouched('email', true)
      })

      expect(result.current.touched.email).toBe(true)
    })

    it('should validate field on blur when mode is onBlur', async () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: '' },
          mode: 'onBlur',
          validate: {
            email: (value) => (!value ? 'Required' : null),
          },
        })
      )

      await act(async () => {
        result.current.setFieldTouched('email', true)
        // Wait for async validation
        await new Promise((resolve) => setTimeout(resolve, 10))
      })

      // Should auto-validate due to onBlur mode
      expect(result.current.errors.email).toBe('Required')
    })
  })

  describe('getFieldState', () => {
    it('should return complete field state', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'test@example.com' },
        })
      )

      const fieldState = result.current.getFieldState('email')

      expect(fieldState).toEqual({
        value: 'test@example.com',
        error: undefined,
        touched: false,
        dirty: false,
        isValidating: false,
      })
    })

    it('should reflect field changes in field state', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: '' },
        })
      )

      act(() => {
        result.current.setFieldValue('email', 'test@example.com')
        result.current.setFieldTouched('email', true)
      })

      // Set error separately to ensure it's applied
      act(() => {
        result.current.setFieldError('email', 'Invalid')
      })

      const fieldState = result.current.getFieldState('email')

      expect(fieldState).toEqual({
        value: 'test@example.com',
        error: 'Invalid',
        touched: true,
        dirty: true,
        isValidating: false,
      })
    })
  })

  describe('validation', () => {
    it('should validate field with single validator', async () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: '' },
          validate: {
            email: (value) => (!value ? 'Required' : null),
          },
        })
      )

      const isValid = await act(async () => {
        return await result.current.validateField('email')
      })

      expect(isValid).toBe(false)
      expect(result.current.errors.email).toBe('Required')
    })

    it('treats an empty-string validator result as an owned error', async () => {
      const onSubmit = vi.fn()
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: '' },
          validate: { email: () => '' },
          onSubmit,
        })
      )

      await act(async () => {
        expect(await result.current.validateField('email')).toBe(false)
      })

      expect(Object.prototype.hasOwnProperty.call(result.current.errors, 'email')).toBe(
        true
      )
      expect(result.current.errors.email).toBe('')

      await act(async () => {
        await result.current.handleSubmit()
      })

      expect(onSubmit).not.toHaveBeenCalled()
      expect(Object.prototype.hasOwnProperty.call(result.current.errors, 'email')).toBe(
        true
      )
    })

    it('should validate field with multiple validators', async () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { password: 'abc' },
          validate: {
            password: [
              (value) => (!value ? 'Required' : null),
              (value) => (value.length < 8 ? 'Too short' : null),
            ],
          },
        })
      )

      const isValid = await act(async () => {
        return await result.current.validateField('password')
      })

      expect(isValid).toBe(false)
      expect(result.current.errors.password).toBe('Too short')
    })

    it('should pass validation when valid', async () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'test@example.com' },
          validate: {
            email: (value) => (!value ? 'Required' : null),
          },
        })
      )

      const isValid = await act(async () => {
        return await result.current.validateField('email')
      })

      expect(isValid).toBe(true)
      expect(result.current.errors.email).toBeUndefined()
    })

    it('should support async validators', async () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { username: 'taken' },
          validate: {
            username: async (value) => {
              // Simulate API call
              await new Promise((resolve) => setTimeout(resolve, 10))
              return value === 'taken' ? 'Username taken' : null
            },
          },
        })
      )

      const isValid = await act(async () => {
        return await result.current.validateField('username')
      })

      expect(isValid).toBe(false)
      expect(result.current.errors.username).toBe('Username taken')
    })

    it('should validate entire form', async () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: {
            email: '',
            password: '',
          },
          validate: {
            email: (value) => (!value ? 'Email required' : null),
            password: (value) => (!value ? 'Password required' : null),
          },
        })
      )

      const isValid = await act(async () => {
        return await result.current.validate()
      })

      expect(isValid).toBe(false)
      expect(result.current.errors).toEqual({
        email: 'Email required',
        password: 'Password required',
      })
    })

    it('should support form-level validation', async () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: {
            password: 'password123',
            confirmPassword: 'different',
          },
          validateForm: (values) => {
            if (values.password !== values.confirmPassword) {
              return {
                confirmPassword: 'Passwords must match',
              }
            }
            return null
          },
        })
      )

      const isValid = await act(async () => {
        return await result.current.validate()
      })

      expect(isValid).toBe(false)
      expect(result.current.errors.confirmPassword).toBe('Passwords must match')
    })

    it('should auto-validate on change when reValidateMode is onChange', async () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: '' },
          reValidateMode: 'onChange',
          validate: {
            email: (value) => (!value ? 'Required' : null),
          },
        })
      )

      // First validation
      await act(async () => {
        await result.current.validateField('email')
      })

      expect(result.current.errors.email).toBe('Required')

      // Change value should auto-validate
      await act(async () => {
        result.current.setFieldValue('email', 'test@example.com')
      })

      // Wait for auto-validation
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
      })

      expect(result.current.errors.email).toBeUndefined()
    })
  })

  describe('reset', () => {
    it('should reset form to initial values', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: {
            email: '',
            password: '',
          },
        })
      )

      act(() => {
        result.current.setFieldValue('email', 'test@example.com')
        result.current.setFieldValue('password', 'secret123')
        result.current.setFieldError('email', 'Invalid')
        result.current.setFieldTouched('password', true)
      })

      act(() => {
        result.current.reset()
      })

      expect(result.current.values).toEqual({
        email: '',
        password: '',
      })
      expect(result.current.errors).toEqual({})
      expect(result.current.touched).toEqual({})
      expect(result.current.isDirty).toBe(false)
    })

    it('should reset to new initial values if provided', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: '' },
        })
      )

      act(() => {
        result.current.setFieldValue('email', 'test@example.com')
      })

      act(() => {
        result.current.reset({ email: 'new@example.com' })
      })

      expect(result.current.values.email).toBe('new@example.com')
      expect(result.current.isDirty).toBe(false)
    })
  })

  describe('handleSubmit', () => {
    it('should call onSubmit when form is valid', async () => {
      const onSubmit = vi.fn()

      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'test@example.com' },
          validate: {
            email: (value) => (!value ? 'Required' : null),
          },
          onSubmit,
        })
      )

      await act(async () => {
        await result.current.handleSubmit()
      })

      expect(onSubmit).toHaveBeenCalledTimes(1)
      expect(onSubmit).toHaveBeenCalledWith({ email: 'test@example.com' })
    })

    it('submits the immutable snapshot that passed async validation', async () => {
      const pending = deferred<void>()
      const onSubmit = vi.fn()
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'safe@example.com', profile: { name: 'Ada' } },
          validate: {
            email: async (_value, values) => {
              await pending.promise
              return values?.profile.name === 'Ada' ? undefined : 'Changed'
            },
          },
          onSubmit,
        })
      )

      let submission!: Promise<void>
      act(() => {
        submission = result.current.handleSubmit()
      })

      expect(() => {
        ;(result.current.values.profile as { name: string }).name = 'UNVALIDATED'
      }).toThrow()

      await act(async () => {
        pending.resolve()
        await submission
      })

      expect(onSubmit).toHaveBeenCalledWith({
        email: 'safe@example.com',
        profile: { name: 'Ada' },
      })
    })

    it('preserves custom Error guards before validation', async () => {
      type GuardedError = Error & { blocked: boolean; self?: GuardedError }
      const failure = new Error('blocked') as GuardedError
      failure.blocked = true
      failure.self = failure
      const onSubmit = vi.fn()
      const validateForm = vi.fn((values: { readonly failure: GuardedError }) =>
        values.failure.blocked ? { failure: 'Blocked error' } : undefined
      )
      const { result } = renderHook(() =>
        useForm({ initialValues: { failure }, validateForm, onSubmit })
      )

      await act(async () => {
        await result.current.handleSubmit()
      })

      const validatedFailure = validateForm.mock.calls[0]?.[0].failure
      expect(validatedFailure?.blocked).toBe(true)
      expect(validatedFailure?.self).toBe(validatedFailure)
      expect(onSubmit).not.toHaveBeenCalled()
    })

    it('should NOT call onSubmit when form is invalid', async () => {
      const onSubmit = vi.fn()

      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: '' },
          validate: {
            email: (value) => (!value ? 'Required' : null),
          },
          onSubmit,
        })
      )

      await act(async () => {
        await result.current.handleSubmit()
      })

      expect(onSubmit).not.toHaveBeenCalled()
      expect(result.current.errors.email).toBe('Required')
    })

    it('should call onSubmitError when submission fails', async () => {
      const error = new Error('Submission failed')
      const onSubmit = vi.fn().mockRejectedValue(error)
      const onSubmitError = vi.fn()

      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'test@example.com' },
          onSubmit,
          onSubmitError,
        })
      )

      await act(async () => {
        await result.current.handleSubmit()
      })

      expect(onSubmitError).toHaveBeenCalledTimes(1)
      expect(onSubmitError).toHaveBeenCalledWith(error)
    })

    it('should prevent default when event is provided', async () => {
      const onSubmit = vi.fn()
      const event = {
        preventDefault: vi.fn(),
      } as unknown as React.FormEvent

      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'test@example.com' },
          onSubmit,
        })
      )

      await act(async () => {
        await result.current.handleSubmit(event)
      })

      expect(event.preventDefault).toHaveBeenCalled()
    })
  })

  describe('validator context', () => {
    it('supplies a detached and read-only value snapshot', async () => {
      interface ContextValues {
        email: string
        profile: { name: string }
        createdAt: Date
      }

      const createdAt = new Date('2026-01-01T00:00:00.000Z')
      const validator: Validator<string, ContextValues> = vi.fn((_value, values, context) => {
        expect(context?.name).toBe('email')
        expect(context?.signal).toBeInstanceOf(AbortSignal)
        expect(context?.values).toBe(values)
        expect(() => {
          ;(context?.values as { email: string }).email = 'changed'
        }).toThrow('Form snapshots are read-only')
        expect(() => {
          ;(values as { profile: { name: string } }).profile.name = 'Changed'
        }).toThrow('Form snapshots are read-only')
        ;(context?.values.createdAt as Date).setUTCFullYear(2030)
        return undefined
      })

      const { result } = renderHook(() =>
        useForm({
          initialValues: {
            email: 'user@example.com',
            profile: { name: 'Ada' },
            createdAt,
          },
          validate: { email: validator },
        })
      )

      await act(async () => {
        expect(await result.current.validateField('email')).toBe(true)
      })

      expect(validator).toHaveBeenCalledTimes(1)
      expect(result.current.values.profile.name).toBe('Ada')
      expect(result.current.values.createdAt.toISOString()).toBe(
        '2026-01-01T00:00:00.000Z'
      )
    })

    it('uses one coherent snapshot for an object field and form values', async () => {
      interface Values {
        profile: { name: string }
      }
      const validator: Validator<Values['profile'], Values> = vi.fn(
        (value, values) => {
          expect(value).toBe(values?.profile)
          expect(() => {
            ;(value as { name: string }).name = 'Changed'
          }).toThrow('Form snapshots are read-only')
          return undefined
        }
      )
      const { result } = renderHook(() =>
        useForm({
          initialValues: { profile: { name: 'Ada' } },
          validate: { profile: validator },
        })
      )

      await act(async () => {
        expect(await result.current.validateField('profile')).toBe(true)
      })
      await act(async () => {
        expect(await result.current.validate()).toBe(true)
      })

      expect(validator).toHaveBeenCalledTimes(2)
      expect(result.current.values.profile.name).toBe('Ada')
    })

    it('does not clone unrelated top-level branches for one field', async () => {
      const profile = { name: 'Ada' }
      const attachment = new Uint8Array(1024 * 1024)
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'user@example.com', profile, attachment },
          validate: {
            email: (_value, values) =>
              values?.profile.name === 'Ada' ? undefined : 'Unexpected profile',
          },
        })
      )
      const clone = globalThis.structuredClone.bind(globalThis)
      const cloneSpy = vi
        .spyOn(globalThis, 'structuredClone')
        .mockImplementation((value, options) => clone(value, options))

      await act(async () => {
        expect(await result.current.validateField('email')).toBe(true)
      })

      expect(cloneSpy).not.toHaveBeenCalled()
      expect(cloneSpy).not.toHaveBeenCalledWith(expect.any(Uint8Array))
      cloneSpy.mockRestore()
    })
  })

  describe('validation lifecycle regressions', () => {
    it('includes a mounted Field validator in whole-form validation and submit', async () => {
      const onSubmit = vi.fn()

      function TestForm() {
        const form = useForm({
          initialValues: { email: '' },
          validate: { email: () => undefined },
          onSubmit,
        })

        return (
          <form onSubmit={form.handleSubmit}>
            <form.Field name="email" validate={() => 'Field required'}>
              {({ props, error }) => (
                <>
                  <input data-testid="registered-email" {...props} />
                  {error ? <span>{error}</span> : null}
                </>
              )}
            </form.Field>
            <button type="submit">Submit registered field</button>
          </form>
        )
      }

      render(
        <StrictMode>
          <TestForm />
        </StrictMode>
      )
      fireEvent.click(screen.getByRole('button', { name: 'Submit registered field' }))

      expect(await screen.findByText('Field required')).toBeTruthy()
      expect(onSubmit).not.toHaveBeenCalled()
    })

    it('updates and unregisters mounted Field validators', async () => {
      let validateForm!: () => Promise<boolean>
      let emailError: string | undefined

      function TestForm({
        message,
        showField,
      }: {
        message: string
        showField: boolean
      }) {
        const form = useForm({ initialValues: { email: '' } })
        validateForm = form.validate
        emailError = form.errors.email
        return showField ? (
          <form.Field name="email" validate={() => message}>
            {() => null}
          </form.Field>
        ) : null
      }

      const rendered = render(<TestForm message="First error" showField />)
      await act(async () => {
        expect(await validateForm()).toBe(false)
      })
      expect(emailError).toBe('First error')

      rendered.rerender(<TestForm message="Second error" showField />)
      await act(async () => {
        expect(await validateForm()).toBe(false)
      })
      expect(emailError).toBe('Second error')

      rendered.rerender(<TestForm message="Unused" showField={false} />)
      await act(async () => {
        expect(await validateForm()).toBe(true)
      })
      expect(emailError).toBeUndefined()
    })

    it('invalidates a pending mounted Field validator when it unmounts', async () => {
      const pending = deferred<string | null>()
      let validateForm!: () => Promise<boolean>
      let emailError: string | undefined

      function TestForm({ showField }: { showField: boolean }) {
        const form = useForm({ initialValues: { email: '' } })
        validateForm = form.validate
        emailError = form.errors.email
        return showField ? (
          <form.Field name="email" validate={() => pending.promise}>
            {() => null}
          </form.Field>
        ) : null
      }

      const rendered = render(<TestForm showField />)
      let validation!: Promise<boolean>
      act(() => {
        validation = validateForm()
      })

      rendered.rerender(<TestForm showField={false} />)
      await act(async () => {
        pending.resolve('Obsolete error')
        expect(await validation).toBe(false)
      })
      expect(emailError).toBeUndefined()
    })

    it('keeps inline mounted validators active across form-state rerenders', async () => {
      const pending = deferred<string | null>()
      let validateField!: () => Promise<boolean>

      function TestForm() {
        const form = useForm({ initialValues: { email: '' } })
        return (
          <>
            <span data-testid="validating">{String(form.isValidating)}</span>
            <form.Field name="email" validate={() => pending.promise}>
              {({ error, validate }) => {
                validateField = validate
                return error ? <span>{error}</span> : null
              }}
            </form.Field>
          </>
        )
      }

      render(
        <StrictMode>
          <TestForm />
        </StrictMode>
      )
      let validation!: Promise<boolean>
      act(() => {
        validation = validateField()
      })
      expect(screen.getByTestId('validating').textContent).toBe('true')

      await act(async () => {
        pending.resolve('Still current')
        expect(await validation).toBe(false)
      })
      expect(screen.getByText('Still current')).toBeTruthy()
    })

    it('does not commit an async field result for an older value snapshot', async () => {
      const pending = deferred<string | null>()
      const { result } = renderHook(() =>
        useForm({
          initialValues: { name: 'old' },
          reValidateMode: 'onBlur',
          validate: { name: () => pending.promise },
        })
      )

      let validation!: Promise<boolean>
      act(() => {
        validation = result.current.validateField('name')
      })
      act(() => {
        result.current.setFieldValue('name', 'new')
      })

      let validationResult!: boolean
      await act(async () => {
        pending.resolve('Error for old value')
        validationResult = await validation
      })

      expect(validationResult).toBe(false)
      expect(result.current.values.name).toBe('new')
      expect(result.current.errors.name).toBeUndefined()
    })

    it('does not commit a field result from a replaced validation schema', async () => {
      const pending = deferred<string | null>()
      type EmailValidator = Validator<string, { email: string }>
      let signal: AbortSignal | undefined
      const firstValidator: EmailValidator = (_value, _values, context) => {
        signal = context?.signal
        return pending.promise
      }
      const nextValidator: EmailValidator = () => undefined
      const { result, rerender } = renderHook(
        ({ validator }: { validator: EmailValidator }) =>
          useForm({
            initialValues: { email: '' },
            validate: { email: validator },
          }),
        {
          initialProps: { validator: firstValidator } as {
            validator: EmailValidator
          },
        }
      )

      let firstRun!: Promise<boolean>
      act(() => {
        firstRun = result.current.validateField('email')
      })
      rerender({ validator: nextValidator })
      expect(signal?.aborted).toBe(true)
      expect(result.current.isValidating).toBe(false)

      await act(async () => {
        pending.resolve('Obsolete error')
        expect(await firstRun).toBe(false)
      })
      expect(result.current.errors.email).toBeUndefined()
      await act(async () => {
        expect(await result.current.validateField('email')).toBe(true)
      })
    })

    it('does not let an older whole-form run clear a newer field result', async () => {
      const pendingForm = deferred<Record<string, string>>()
      const fieldValidator = vi
        .fn()
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce('Latest field error')
      const validateForm = vi.fn(() => pendingForm.promise)
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'same@example.com' },
          validate: { email: fieldValidator },
          validateForm,
        })
      )

      let wholeFormValidation!: Promise<boolean>
      act(() => {
        wholeFormValidation = result.current.validate()
      })
      await waitFor(() => expect(validateForm).toHaveBeenCalledTimes(1))

      await act(async () => {
        expect(await result.current.validateField('email')).toBe(false)
      })
      expect(result.current.errors.email).toBe('Latest field error')

      let wholeFormResult!: boolean
      await act(async () => {
        pendingForm.resolve({})
        wholeFormResult = await wholeFormValidation
      })

      expect(wholeFormResult).toBe(false)
      expect(result.current.errors.email).toBe('Latest field error')
    })

    it('publishes only the latest form-only validation run', async () => {
      const first = deferred<Record<string, string>>()
      const second = deferred<Record<string, string>>()
      const validateForm = vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
      const { result } = renderHook(() =>
        useForm({ initialValues: { email: '' }, validateForm })
      )

      let firstRun!: Promise<boolean>
      let secondRun!: Promise<boolean>
      act(() => {
        firstRun = result.current.validate()
      })
      await waitFor(() => expect(validateForm).toHaveBeenCalledTimes(1))
      act(() => {
        secondRun = result.current.validate()
      })
      await waitFor(() => expect(validateForm).toHaveBeenCalledTimes(2))

      await act(async () => {
        second.resolve({ email: 'Latest form error' })
        expect(await secondRun).toBe(false)
      })
      await act(async () => {
        first.resolve({})
        expect(await firstRun).toBe(false)
      })

      expect(result.current.errors.email).toBe('Latest form error')
    })

    it('does not let an async field result clear a newer manual error', async () => {
      const pending = deferred<string | null>()
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'user@example.com' },
          validate: { email: () => pending.promise },
        })
      )

      let validation!: Promise<boolean>
      act(() => {
        validation = result.current.validateField('email')
      })
      act(() => {
        result.current.setFieldError('email', 'Manual error')
      })

      await act(async () => {
        pending.resolve(null)
        expect(await validation).toBe(false)
      })
      expect(result.current.errors.email).toBe('Manual error')
    })

    it('does not submit when form-only validation is older than a manual error', async () => {
      const pending = deferred<Record<string, string>>()
      const onSubmit = vi.fn()
      const validateForm = vi.fn(() => pending.promise)
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'user@example.com' },
          validateForm,
          onSubmit,
        })
      )

      let submission!: Promise<void>
      act(() => {
        submission = result.current.handleSubmit()
      })
      await waitFor(() => expect(validateForm).toHaveBeenCalledTimes(1))
      act(() => {
        result.current.setFieldError('email', 'Manual error')
      })

      await act(async () => {
        pending.resolve({})
        await submission
      })
      expect(result.current.errors.email).toBe('Manual error')
      expect(onSubmit).not.toHaveBeenCalled()
    })

    it('restores an earlier mounted validator after the later one unmounts', async () => {
      let validateEmail!: () => Promise<boolean>
      let emailError: string | undefined

      function TestForm({ showSecond }: { showSecond: boolean }) {
        const form = useForm({ initialValues: { email: '' } })
        validateEmail = () => form.validateField('email')
        emailError = form.errors.email
        return (
          <>
            <form.Field name="email" validate={() => 'First error'}>
              {() => null}
            </form.Field>
            {showSecond ? (
              <form.Field name="email" validate={() => 'Second error'}>
                {() => null}
              </form.Field>
            ) : null}
          </>
        )
      }

      const rendered = render(<TestForm showSecond />)
      await act(async () => {
        expect(await validateEmail()).toBe(false)
      })
      expect(emailError).toBe('Second error')

      rendered.rerender(<TestForm showSecond={false} />)
      await act(async () => {
        expect(await validateEmail()).toBe(false)
      })
      expect(emailError).toBe('First error')
    })

    it('aborts unfinished sibling validators when whole-form validation throws', async () => {
      const unfinished = deferred<string | null>()
      let siblingSignal: AbortSignal | undefined
      const { result } = renderHook(() =>
        useForm({
          initialValues: { first: '', second: '' },
          validate: {
            first: () => {
              throw new Error('Validator failed')
            },
            second: (_value, _values, context) => {
              siblingSignal = context?.signal
              return unfinished.promise
            },
          },
        })
      )

      await expect(result.current.validate()).rejects.toThrow('Validator failed')
      expect(siblingSignal?.aborted).toBe(true)
      expect(result.current.isValidating).toBe(false)
      unfinished.resolve(null)
    })

    it('keeps lazy optional values detached from caller mutation', async () => {
      const pending = deferred<void>()
      const externalProfile = { name: 'Ada' }
      const validator = vi.fn(async (_value: string, values?: { readonly profile: { readonly name: string } }) => {
        await pending.promise
        return values?.profile.name === 'Ada' ? undefined : 'Snapshot changed'
      })
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: '', profile: externalProfile },
          validate: { email: validator },
        })
      )

      let validation!: Promise<boolean>
      act(() => {
        validation = result.current.validateField('email')
      })
      externalProfile.name = 'Grace'
      await act(async () => {
        pending.resolve()
        expect(await validation).toBe(true)
      })
    })

    it('does not clone a top-level array for nested scalar validation', async () => {
      const items = Array.from({ length: 1_000 }, (_, index) => ({ name: `${index}` }))
      const { result } = renderHook(() =>
        useForm({
          initialValues: { items },
          validate: { items: { name: () => undefined } },
        })
      )
      const clone = globalThis.structuredClone.bind(globalThis)
      const cloneSpy = vi
        .spyOn(globalThis, 'structuredClone')
        .mockImplementation((value, options) => clone(value, options))

      await act(async () => {
        expect(await result.current.validateField('items.0.name')).toBe(true)
      })
      expect(cloneSpy).not.toHaveBeenCalled()
      cloneSpy.mockRestore()
    })

    it('does not publish a validator from a suspended render', async () => {
      const never = new Promise<never>(() => undefined)
      let setVariant!: (variant: 'first' | 'second' | 'restored') => void
      let validateEmail!: () => Promise<boolean>
      const renders: string[] = []
      const validatorCalls: string[] = []

      function TestForm() {
        const [variant, updateVariant] = useState<'first' | 'second' | 'restored'>('first')
        setVariant = updateVariant
        const form = useForm({ initialValues: { email: '' } })
        validateEmail = () => form.validateField('email')
        renders.push(variant)
        return (
          <Suspense fallback={null}>
            <form.Field
              name="email"
              validate={() => {
                validatorCalls.push(variant)
                return `${variant} error`
              }}
            >
              {() => null}
            </form.Field>
            {variant === 'second' ? <SuspendForever promise={never} /> : null}
          </Suspense>
        )
      }

      render(<TestForm />)
      act(() => {
        startTransition(() => setVariant('second'))
      })
      await waitFor(() => expect(renders).toContain('second'))

      await act(async () => {
        expect(await validateEmail()).toBe(false)
      })
      expect(validatorCalls.at(-1)).toBe('first')

      act(() => setVariant('restored'))
      await act(async () => {
        expect(await validateEmail()).toBe(false)
      })
      expect(validatorCalls.at(-1)).toBe('restored')
    })

    it('aborts pending validation when the form unmounts', async () => {
      const pending = deferred<string | null>()
      let signal: AbortSignal | undefined
      const { result, unmount } = renderHook(() =>
        useForm({
          initialValues: { email: '' },
          validate: {
            email: (_value, _values, context) => {
              signal = context?.signal
              return pending.promise
            },
          },
        })
      )

      let validation!: Promise<boolean>
      act(() => {
        validation = result.current.validateField('email')
      })
      expect(signal?.aborted).toBe(false)

      unmount()
      expect(signal?.aborted).toBe(true)

      pending.resolve('Late error')
      expect(await validation).toBe(false)
    })

    it('rejects reserved form-level error paths without submitting', async () => {
      const onSubmit = vi.fn()
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'safe@example.com' },
          validateForm: () =>
            JSON.parse('{"__proto__":"blocked by server"}') as Record<
              'email',
              string
            >,
          onSubmit,
        })
      )

      let validationError: unknown
      await act(async () => {
        try {
          await result.current.handleSubmit()
        } catch (error) {
          validationError = error
        }
      })

      expect(validationError).toEqual(
        new Error('Unsafe form validation error path: __proto__')
      )
      expect(onSubmit).not.toHaveBeenCalled()
      expect((Object.prototype as { blocked?: string }).blocked).toBeUndefined()
    })

    it('runs async validators inside validator arrays for single-field and whole-form validation', async () => {
      const firstAsync = deferred<string | null>()
      const secondAsync = deferred<string | null>()
      const thirdCalled = vi.fn(() => 'Third error')

      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'a@b.com', username: 'ada' },
          validate: {
            email: [
              () => undefined,
              () => firstAsync.promise,
              thirdCalled,
            ],
            username: [
              () => undefined,
              () => secondAsync.promise,
            ],
          },
        })
      )

      let fieldPromise!: Promise<boolean>
      act(() => {
        fieldPromise = result.current.validateField('email')
      })
      expect(result.current.isValidating).toBe(true)

      await act(async () => {
        firstAsync.resolve(null)
        expect(await fieldPromise).toBe(false)
      })
      expect(thirdCalled).toHaveBeenCalledTimes(1)
      expect(result.current.errors.email).toBe('Third error')
      expect(result.current.isValidating).toBe(false)

      const formFirst = deferred<string | null>()
      const formSecond = deferred<string | null>()
      const { result: formResult } = renderHook(() =>
        useForm({
          initialValues: { email: 'a@b.com', username: 'ada' },
          validate: {
            email: [
              () => undefined,
              () => formFirst.promise,
              () => 'Final email error',
            ],
            username: [
              () => undefined,
              () => formSecond.promise,
            ],
          },
        })
      )

      let formPromise!: Promise<boolean>
      act(() => {
        formPromise = formResult.current.validate()
      })
      expect(formResult.current.isValidating).toBe(true)

      await act(async () => {
        formFirst.resolve(null)
        formSecond.resolve('Username taken')
        expect(await formPromise).toBe(false)
      })
      expect(formResult.current.errors).toEqual({
        email: 'Final email error',
        username: 'Username taken',
      })
      expect(formResult.current.isValidating).toBe(false)
    })

    it('preserves per-field staleness when a synchronous validator mutates another vs the same field error', async () => {
      let formApi!: ReturnType<typeof useForm<{ email: string; password: string }>>
      const { result } = renderHook(() => {
        const form = useForm({
          initialValues: { email: '', password: '' },
          validate: {
            email: () => {
              formApi.setFieldError('password', 'Side error')
              return 'Email required'
            },
            password: () => {
              formApi.setFieldError('password', 'Manual password error')
              return 'Validator password error'
            },
          },
        })
        formApi = form
        return form
      })

      await act(async () => {
        expect(await result.current.validateField('email')).toBe(false)
      })
      expect(result.current.errors.email).toBe('Email required')
      expect(result.current.errors.password).toBe('Side error')

      await act(async () => {
        expect(await result.current.validateField('password')).toBe(false)
      })
      expect(result.current.errors.password).toBe('Manual password error')
    })

    it('tracks nested reentrant synchronous field validations independently', async () => {
      let formApi!: ReturnType<typeof useForm<{ outer: string; inner: string }>>
      const { result } = renderHook(() => {
        const form = useForm({
          initialValues: { outer: '', inner: '' },
          validate: {
            outer: () => {
              void formApi.validateField('inner')
              return 'Outer error'
            },
            inner: () => {
              formApi.setFieldError('outer', 'Manual outer override')
              return 'Inner error'
            },
          },
        })
        formApi = form
        return form
      })

      await act(async () => {
        expect(await result.current.validateField('outer')).toBe(false)
      })
      expect(result.current.errors.inner).toBe('Inner error')
      expect(result.current.errors.outer).toBe('Manual outer override')
    })

    it('deduplicates dotted and nested validation schema keys identically to Map insertion order', async () => {
      const dottedValidator = vi.fn(() => 'Dotted error')
      const nestedValidator = vi.fn(() => 'Nested error')
      const { result } = renderHook(() =>
        useForm({
          initialValues: { user: { name: '' } },
          validate: {
            'user.name': dottedValidator,
            user: { name: nestedValidator },
          } as any,
        })
      )

      await act(async () => {
        expect(await result.current.validate()).toBe(false)
      })
      expect(dottedValidator).not.toHaveBeenCalled()
      expect(nestedValidator).toHaveBeenCalledTimes(1)
      expect(result.current.errors['user.name']).toBe('Nested error')
    })

    it('aborts async sibling validator arrays when a validator throws synchronously', async () => {
      const pending = deferred<string | null>()
      let siblingSignal: AbortSignal | undefined
      const { result } = renderHook(() =>
        useForm({
          initialValues: { a: '', b: '' },
          validate: {
            a: [
              () => {
                throw new Error('Sync boom')
              },
            ],
            b: [
              () => undefined,
              (_value, _values, context) => {
                siblingSignal = context?.signal
                return pending.promise
              },
            ],
          },
        })
      )

      await expect(result.current.validate()).rejects.toThrow('Sync boom')
      expect(siblingSignal?.aborted).toBe(true)
      expect(result.current.isValidating).toBe(false)
      pending.resolve(null)
    })

    it('skips submission when reset, setFieldError, or setFieldValue runs synchronously after handleSubmit', async () => {
      for (const mutate of [
        (form: ReturnType<typeof useForm<{ a: string }>>) => form.reset(),
        (form: ReturnType<typeof useForm<{ a: string }>>) =>
          form.setFieldError('a', 'manual'),
        (form: ReturnType<typeof useForm<{ a: string }>>) =>
          form.setFieldValue('a', 'changed'),
      ]) {
        const onSubmit = vi.fn()
        const { result } = renderHook(() =>
          useForm({
            initialValues: { a: 'initial' },
            validate: { a: () => undefined },
            onSubmit,
          })
        )

        await act(async () => {
          const pending = result.current.handleSubmit()
          mutate(result.current)
          await pending
        })

        expect(onSubmit).not.toHaveBeenCalled()
      }
    })

    it('supersedes whole-form validation when a concurrent async validateField starts on a synchronously validated field', async () => {
      const formPending = deferred<Record<string, string> | undefined>()
      const fieldPending = deferred<string | null>()
      let fieldCalls = 0
      const onSubmit = vi.fn()

      const { result } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok' },
          validate: {
            a: () => {
              fieldCalls++
              return fieldCalls === 1 ? undefined : fieldPending.promise
            },
          },
          validateForm: () => formPending.promise,
          onSubmit,
        })
      )

      let submitPromise!: Promise<void>
      let fieldPromise!: Promise<boolean>
      act(() => {
        submitPromise = result.current.handleSubmit()
      })
      await act(async () => {
        await Promise.resolve()
        fieldPromise = result.current.validateField('a')
        formPending.resolve(undefined)
        await submitPromise
      })

      expect(onSubmit).not.toHaveBeenCalled()

      await act(async () => {
        fieldPending.resolve('Async error')
        expect(await fieldPromise).toBe(false)
      })
      expect(result.current.errors.a).toBe('Async error')
    })

    it('preserves staleness across sync-to-async handoff, reset before await, reentrant newer runs, and reset before sync throw', async () => {
      // 1. setFieldError before await null -> preserves manual error, signal not aborted
      let formApi1!: ReturnType<typeof useForm<{ a: string }>>
      let signalAbortedBeforeAwait: boolean | undefined
      const { result: r1 } = renderHook(() => {
        const form = useForm({
          initialValues: { a: 'x' },
          validate: {
            a: async (_v, _vs, ctx) => {
              formApi1.setFieldError('a', 'Manual error')
              signalAbortedBeforeAwait = ctx?.signal.aborted
              await null
              return undefined
            },
          },
        })
        formApi1 = form
        return form
      })
      await act(async () => {
        expect(await r1.current.validateField('a')).toBe(false)
      })
      expect(signalAbortedBeforeAwait).toBe(false)
      expect(r1.current.errors.a).toBe('Manual error')

      // 2. reset() before await null -> does not write error to reset form
      let formApi2!: ReturnType<typeof useForm<{ a: string }>>
      const { result: r2 } = renderHook(() => {
        const form = useForm({
          initialValues: { a: 'x' },
          validate: {
            a: async () => {
              formApi2.reset()
              await null
              return 'Stale error'
            },
          },
        })
        formApi2 = form
        return form
      })
      await act(async () => {
        expect(await r2.current.validateField('a')).toBe(false)
      })
      expect(r2.current.errors.a).toBeUndefined()

      // 3. Reentrant newer validateField('a') before await -> newer run wins
      let formApi3!: ReturnType<typeof useForm<{ a: string }>>
      let runCount = 0
      const firstDeferred = deferred<string | null>()
      const secondDeferred = deferred<string | null>()
      const { result: r3 } = renderHook(() => {
        const form = useForm({
          initialValues: { a: 'x' },
          validate: {
            a: () => {
              const id = ++runCount
              if (id === 1) {
                void formApi3.validateField('a')
                return firstDeferred.promise
              }
              return secondDeferred.promise
            },
          },
        })
        formApi3 = form
        return form
      })
      await act(async () => {
        const p1 = r3.current.validateField('a')
        secondDeferred.resolve('Newer error')
        firstDeferred.resolve('Older error')
        expect(await p1).toBe(false)
      })
      expect(r3.current.errors.a).toBe('Newer error')

      // 4. reset() followed by sync throw resolves false instead of rejecting
      let formApi4!: ReturnType<typeof useForm<{ a: string }>>
      const { result: r4 } = renderHook(() => {
        const form = useForm({
          initialValues: { a: 'x' },
          validate: {
            a: () => {
              formApi4.reset()
              throw new Error('Cancelled sync throw')
            },
          },
        })
        formApi4 = form
        return form
      })
      await act(async () => {
        expect(await r4.current.validateField('a')).toBe(false)
      })
    })

    it('exposes own enumerable signal on ValidationContext and does not start orphaned validation if read after settlement', async () => {
      let savedFieldCtx: Record<string, unknown> | undefined
      let savedFormCtx: Record<string, unknown> | undefined
      const { result } = renderHook(() =>
        useForm({
          initialValues: { a: 'x' },
          validate: {
            a: (_v, _vs, ctx) => {
              if (!savedFieldCtx) savedFieldCtx = ctx as unknown as Record<string, unknown>
              else savedFormCtx = ctx as unknown as Record<string, unknown>
              return undefined
            },
          },
        })
      )

      await act(async () => {
        expect(await result.current.validateField('a')).toBe(true)
      })
      expect(Object.hasOwn(savedFieldCtx!, 'signal')).toBe(true)
      expect('signal' in savedFieldCtx!).toBe(true)
      expect('resolve' in savedFieldCtx!).toBe(false)
      expect(savedFieldCtx!.resolve).toBeUndefined()
      expect(Object.getOwnPropertyDescriptor(savedFieldCtx!, 'resolve')).toBeUndefined()
      expect(typeof savedFieldCtx!.toString).toBe('function')
      expect(Object.keys(savedFieldCtx!)).toEqual(['name', 'signal', 'values'])
      expect(({ ...savedFieldCtx! }).signal).toBeInstanceOf(AbortSignal)
      expect(result.current.isValidating).toBe(false)

      await act(async () => {
        expect(await result.current.validate()).toBe(true)
      })
      expect((savedFormCtx as { signal: AbortSignal }).signal).toBeInstanceOf(
        AbortSignal
      )
      expect(result.current.isValidating).toBe(false)
    })

    it('takes over already-validating fields on whole-form validate and detaches signals for stale form runs', async () => {
      const pendingField = deferred<string | null>()
      const pendingFormField = deferred<string | null>()
      let calls = 0
      const states: boolean[] = []
      const { result } = renderHook(() =>
        useForm({
          initialValues: { a: 'x', b: 'y' },
          validate: {
            a: () => (++calls === 1 ? pendingField.promise : pendingFormField.promise),
            b: () => undefined,
          },
        })
      )

      const unsub = result.current.subscribe('a', (s) => states.push(s.isValidating))
      let fieldP!: Promise<boolean>
      let formP!: Promise<boolean>
      act(() => {
        fieldP = result.current.validateField('a')
        formP = result.current.validate()
      })
      await act(async () => {
        pendingField.resolve('Old')
        pendingFormField.resolve(null)
        expect(await fieldP).toBe(false)
        expect(await formP).toBe(true)
      })
      unsub()
      expect(states).toEqual([true, false])

      // Stale form run (manual error + reset before async) returns detached signals that abort on reset without reviving validating state
      let formApi!: ReturnType<typeof useForm<{ a: string; b: string }>>
      let staleSignal: AbortSignal | undefined
      let staleSignalAbortedBeforeReset: boolean | undefined
      let resetSignal: AbortSignal | undefined
      const { result: r2 } = renderHook(() => {
        const form = useForm({
          initialValues: { a: 'x', b: 'y' },
          validate: {
            a: async (_v, _vs, ctx) => {
              formApi.setFieldError('a', 'Manual')
              staleSignal = ctx?.signal
              staleSignalAbortedBeforeReset = staleSignal?.aborted
              await null
              return 'Overwritten'
            },
            b: async (_v, _vs, ctx) => {
              formApi.reset()
              resetSignal = ctx?.signal
              await null
              return 'After reset'
            },
          },
        })
        formApi = form
        return form
      })
      await act(async () => {
        expect(await r2.current.validate()).toBe(false)
      })
      expect(staleSignalAbortedBeforeReset).toBe(false)
      expect(staleSignal?.aborted).toBe(true)
      expect(resetSignal?.aborted).toBe(true)
      expect(r2.current.isValidating).toBe(false)
      expect(r2.current.errors).toEqual({})
    })

    it('marks fields validated when whole-form validation starts even if validateForm throws', async () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'a@b.com' },
          mode: 'onSubmit',
          reValidateMode: 'onChange',
          validate: {
            email: (v) => (v ? undefined : 'Required'),
          },
          validateForm: async () => {
            throw new Error('Network error')
          },
        })
      )

      await expect(result.current.validate()).rejects.toThrow('Network error')
      await act(async () => {
        result.current.setFieldValue('email', '')
      })
      expect(result.current.errors.email).toBe('Required')
    })

    it('does not flicker isValidating false between overlapping async field validations', async () => {
      const first = deferred<string | null>()
      const second = deferred<string | null>()
      let call = 0
      const states: boolean[] = []

      const { result } = renderHook(() =>
        useForm({
          initialValues: { email: 'a@b.com' },
          validate: {
            email: () => (++call === 1 ? first.promise : second.promise),
          },
        })
      )

      const unsubscribe = result.current.subscribe('email', (state) => {
        states.push(state.isValidating)
      })

      let p1!: Promise<boolean>
      let p2!: Promise<boolean>
      act(() => {
        p1 = result.current.validateField('email')
        p2 = result.current.validateField('email')
      })

      await act(async () => {
        first.resolve('Old')
        second.resolve(null)
        expect(await p1).toBe(false)
        expect(await p2).toBe(true)
      })
      unsubscribe()
      expect(states).toEqual([true, false])
    })

    it('skips sparse array holes, preserves mixed async/sync error key order, and does not cancel reentrant sibling validateField', async () => {
      // Sparse array holes skipped
      const sparseItems: Array<{ name: string }> = []
      sparseItems[1] = { name: 'Ada' }
      const { result: sparseForm } = renderHook(() =>
        useForm({
          initialValues: { items: sparseItems },
          validate: {
            items: {
              name: (v: string) => (v ? undefined : 'Required'),
            },
          } as any,
        })
      )
      await act(async () => {
        expect(await sparseForm.current.validate()).toBe(true)
      })
      expect(sparseForm.current.errors).toEqual({})

      // Mixed async + sync error key insertion order matches schema order
      const { result: orderForm } = renderHook(() =>
        useForm({
          initialValues: { a: '', b: '' },
          validate: {
            a: async () => 'Err A',
            b: () => 'Err B',
          },
        })
      )
      await act(async () => {
        expect(await orderForm.current.validate()).toBe(false)
      })
      expect(Object.keys(orderForm.current.errors)).toEqual(['a', 'b'])

      // Earlier sync validator starting validateField('b') marks form run stale without cancelling b
      let formApi!: ReturnType<typeof useForm<{ a: string; b: string }>>
      const bDeferred = deferred<string | null>()
      let bCalls = 0
      const { result: reentrantForm } = renderHook(() => {
        const form = useForm({
          initialValues: { a: '', b: '' },
          validate: {
            a: () => {
              void formApi.validateField('b')
              return undefined
            },
            b: () => {
              bCalls++
              return bCalls === 1 ? bDeferred.promise : undefined
            },
          },
        })
        formApi = form
        return form
      })
      await act(async () => {
        expect(await reentrantForm.current.validate()).toBe(false)
        bDeferred.resolve('B error from validateField')
      })
      expect(reentrantForm.current.errors.b).toBe('B error from validateField')
    })

    it('supersedes pending synchronous field validation when submitting or validating in the same tick', async () => {
      // 1. setFieldValue (onChange) + handleSubmit in same tick
      const onSubmit1 = vi.fn()
      const { result: r1 } = renderHook(() =>
        useForm({
          initialValues: { a: '' },
          mode: 'onChange',
          validate: { a: (v) => (v ? undefined : 'Required') },
          onSubmit: onSubmit1,
        })
      )
      await act(async () => {
        r1.current.setFieldValue('a', 'v')
        await r1.current.handleSubmit()
      })
      expect(onSubmit1).toHaveBeenCalledTimes(1)
      expect(onSubmit1).toHaveBeenCalledWith({ a: 'v' })

      // 2. setFieldTouched (onBlur) + handleSubmit in same tick
      const onSubmit2 = vi.fn()
      const { result: r2 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok' },
          validate: { a: () => undefined },
          onSubmit: onSubmit2,
        })
      )
      await act(async () => {
        r2.current.setFieldTouched('a', true)
        await r2.current.handleSubmit()
      })
      expect(onSubmit2).toHaveBeenCalledTimes(1)

      // 3. validateField + validate in same tick
      const { result: r3 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok' },
          validate: { a: () => undefined },
        })
      )
      let results: [boolean, boolean] = [false, false]
      await act(async () => {
        const pField = r3.current.validateField('a')
        const pForm = r3.current.validate()
        results = await Promise.all([pField, pForm])
      })
      expect(results).toEqual([false, true])
    })

    it('suppresses submission when reset, setFieldError, setFieldValue, or validateField runs after one microtask', async () => {
      for (const mutate of [
        (form: ReturnType<typeof useForm<{ a: string }>>) => form.reset(),
        (form: ReturnType<typeof useForm<{ a: string }>>) =>
          form.setFieldError('a', 'manual'),
        (form: ReturnType<typeof useForm<{ a: string }>>) =>
          form.setFieldValue('a', 'changed'),
        (form: ReturnType<typeof useForm<{ a: string }>>) => {
          void form.validateField('a')
        },
      ]) {
        const onSubmit = vi.fn()
        const { result } = renderHook(() =>
          useForm({
            initialValues: { a: 'ok' },
            validate: { a: () => undefined },
            onSubmit,
          })
        )
        await act(async () => {
          const pending = result.current.handleSubmit()
          await Promise.resolve()
          mutate(result.current)
          await pending
        })
        expect(onSubmit).not.toHaveBeenCalled()
      }
    })

    it('aborts detached signals on subsequent reset, reports isValidating during async validateForm, and handles sync throw cancellation', async () => {
      // 1. Detached signal after manual setFieldError still aborts on reset (field & form)
      let formApi1!: ReturnType<typeof useForm<{ a: string }>>
      const { result: r1 } = renderHook(() => {
        const form = useForm({
          initialValues: { a: 'x' },
          validate: {
            a: (_v, _vs, ctx) => {
              formApi1.setFieldError('a', 'Manual')
              const signal = ctx!.signal
              return new Promise<string | null>((resolve) => {
                if (signal.aborted) {
                  resolve(null)
                  return
                }
                signal.addEventListener('abort', () => resolve(null), { once: true })
              })
            },
          },
        })
        formApi1 = form
        return form
      })

      await act(async () => {
        const fieldPending = r1.current.validateField('a')
        r1.current.reset()
        expect(await fieldPending).toBe(false)
      })
      await act(async () => {
        const formPending = r1.current.validate()
        r1.current.reset()
        expect(await formPending).toBe(false)
      })

      // 2. isValidating is true while async validateForm is pending even with sync field validators
      const serverCheck = deferred<Record<string, string> | undefined>()
      const { result: r2 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok' },
          validate: { a: () => undefined },
          validateForm: () => serverCheck.promise,
        })
      )
      let formCheck!: Promise<boolean>
      await act(async () => {
        formCheck = r2.current.validate()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(r2.current.isValidating).toBe(true)
      await act(async () => {
        serverCheck.resolve(undefined)
        expect(await formCheck).toBe(true)
      })
      expect(r2.current.isValidating).toBe(false)

      // 3. Immediate reset after a synchronous throw resolves false instead of rejecting
      const { result: r3 } = renderHook(() =>
        useForm({
          initialValues: { a: 'x' },
          validate: {
            a: () => {
              throw new Error('Sync failure')
            },
          },
        })
      )
      await act(async () => {
        const p1 = r3.current.validateField('a')
        r3.current.reset()
        expect(await p1).toBe(false)
      })
      await act(async () => {
        const p2 = r3.current.validate()
        r3.current.reset()
        expect(await p2).toBe(false)
      })
    })

    it('keeps saved signal un-aborted after manual error and supports Object.freeze and custom properties on ValidationContext', async () => {
      let savedCtx: (Record<string, unknown> & { signal: AbortSignal }) | undefined
      let seenCustom: unknown
      let formApi!: ReturnType<typeof useForm<{ a: string }>>
      const { result } = renderHook(() => {
        const form = useForm({
          initialValues: { a: 'x' },
          validate: {
            a: [
              (_v, _vs, ctx) => {
                ;(ctx as unknown as Record<string, unknown>).customTag = 'kept'
                return undefined
              },
              (_v, _vs, ctx) => {
                seenCustom = (ctx as unknown as Record<string, unknown>).customTag
                savedCtx = ctx as unknown as Record<string, unknown> & {
                  signal: AbortSignal
                }
                formApi.setFieldError('a', 'Manual')
                return undefined
              },
            ],
          },
        })
        formApi = form
        return form
      })

      await act(async () => {
        expect(await result.current.validateField('a')).toBe(false)
      })
      expect(seenCustom).toBe('kept')
      expect(savedCtx!.signal.aborted).toBe(false)

      // Object.freeze(ctx) works without throwing Proxy invariant errors
      let frozenOk = false
      const { result: r2 } = renderHook(() =>
        useForm({
          initialValues: { a: 'x' },
          validate: {
            a: (_v, _vs, ctx) => {
              Object.freeze(ctx)
              frozenOk = Object.isFrozen(ctx) && ctx?.signal instanceof AbortSignal
              return undefined
            },
          },
        })
      )
      await act(async () => {
        expect(await r2.current.validate()).toBe(true)
      })
      expect(frozenOk).toBe(true)

      // Object.defineProperty(ctx, 'signal', { writable: false }) before first read preserves AbortSignal
      let redefinedSignal: unknown
      const { result: r3 } = renderHook(() =>
        useForm({
          initialValues: { a: 'x' },
          validate: {
            a: (_v, _vs, ctx) => {
              Object.defineProperty(ctx!, 'signal', { writable: false })
              redefinedSignal = ctx?.signal
              return undefined
            },
          },
        })
      )
      await act(async () => {
        expect(await r3.current.validate()).toBe(true)
      })
      expect(redefinedSignal).toBeInstanceOf(AbortSignal)
    })

    it('matches microtask settlement, sibling throw propagation, and post-completion saved signal parity', async () => {
      // 1. Sync validateForm only: value change after 1 microtask skips submission
      const onSubmit1 = vi.fn()
      const { result: r1 } = renderHook(() =>
        useForm({
          initialValues: { a: 'old' },
          validateForm: () => undefined,
          onSubmit: onSubmit1,
        })
      )
      await act(async () => {
        const pending = r1.current.handleSubmit()
        await Promise.resolve()
        r1.current.setFieldValue('a', 'new')
        await pending
      })
      expect(onSubmit1).not.toHaveBeenCalled()

      // 2. Sync field validator: value change after 3 microtasks skips submission
      const onSubmit2 = vi.fn()
      const { result: r2 } = renderHook(() =>
        useForm({
          initialValues: { a: 'old' },
          validate: { a: () => undefined },
          onSubmit: onSubmit2,
        })
      )
      await act(async () => {
        const pending = r2.current.handleSubmit()
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
        r2.current.setFieldValue('a', 'new')
        await pending
      })
      expect(onSubmit2).not.toHaveBeenCalled()

      // 3. validateField('a') + 1 microtask + manual error resolves false; async reject + 1 microtask + reset resolves false
      const { result: r3 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok', b: 'ok' },
          validate: {
            a: () => undefined,
            b: () => Promise.reject(new Error('async boom')),
          },
        })
      )
      await act(async () => {
        const p = r3.current.validateField('a')
        await Promise.resolve()
        r3.current.setFieldError('a', 'Manual')
        expect(await p).toBe(false)
      })
      expect(r3.current.errors.a).toBe('Manual')
      await act(async () => {
        const p = r3.current.validateField('b')
        await Promise.resolve()
        r3.current.reset()
        expect(await p).toBe(false)
      })

      // 4. Both a and b throw synchronously; retrying only a still propagates b's error
      let aCalls = 0
      const { result: r4 } = renderHook(() =>
        useForm({
          initialValues: { a: 'x', b: 'y' },
          validate: {
            a: () => {
              if (++aCalls === 1) throw new Error('Error A')
              return undefined
            },
            b: () => {
              throw new Error('Error B')
            },
          },
        })
      )
      await act(async () => {
        const p = r4.current.validate()
        const retryA = r4.current.validateField('a')
        await expect(p).rejects.toThrow('Error B')
        expect(await retryA).toBe(true)
      })

      // 5. Unread saved context from completed whole-form run reports aborted === false even after later reset
      let savedUnreadCtx: { signal: AbortSignal } | undefined
      const { result: r5 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok' },
          validate: {
            a: (_v, _vs, ctx) => {
              savedUnreadCtx = ctx as { signal: AbortSignal }
              return undefined
            },
          },
        })
      )
      await act(async () => {
        expect(await r5.current.validate()).toBe(true)
      })
      act(() => {
        r5.current.reset()
      })
      expect(savedUnreadCtx!.signal.aborted).toBe(false)

      // 6. Extended microtask parity: 4 ticks sync, 3 ticks async, 5 ticks 2-element sync array
      for (const [ticks, validateConfig] of [
        [4, { a: () => undefined }],
        [3, { a: () => Promise.resolve(undefined) }],
        [5, { a: [() => undefined, () => undefined] }],
      ] as const) {
        const onSubmit = vi.fn()
        const { result } = renderHook(() =>
          useForm({
            initialValues: { a: 'old' },
            validate: validateConfig as any,
            onSubmit,
          })
        )
        await act(async () => {
          const pending = result.current.handleSubmit()
          for (let t = 0; t < ticks; t++) await Promise.resolve()
          result.current.setFieldValue('a', 'new')
          await pending
        })
        expect(onSubmit).not.toHaveBeenCalled()
      }

      // 7. validateField manual error with async validator & 2-element sync array
      const { result: r7 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok', b: 'ok' },
          validate: {
            a: () => Promise.resolve(undefined),
            b: [() => undefined, () => undefined],
          },
        })
      )
      await act(async () => {
        const pa = r7.current.validateField('a')
        await Promise.resolve()
        r7.current.setFieldError('a', 'Manual A')
        expect(await pa).toBe(false)

        const pb = r7.current.validateField('b')
        await Promise.resolve()
        await Promise.resolve()
        r7.current.setFieldError('b', 'Manual B')
        expect(await pb).toBe(false)
      })

      // 8. Whole-form async rejection + reset after 1 microtask resolves false
      const { result: r8 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok' },
          validate: { a: () => Promise.reject(new Error('form async boom')) },
        })
      )
      await act(async () => {
        const p = r8.current.validate()
        await Promise.resolve()
        r8.current.reset()
        expect(await p).toBe(false)
      })

      // 9. Retrying synchronously throwing a still propagates async sibling b rejection
      let aTry = 0
      const { result: r9 } = renderHook(() =>
        useForm({
          initialValues: { a: 'x', b: 'y' },
          validate: {
            a: () => {
              if (++aTry === 1) throw new Error('Sync A')
              return undefined
            },
            b: () => Promise.reject(new Error('Async B')),
          },
        })
      )
      await act(async () => {
        const p = r9.current.validate()
        const retryA = r9.current.validateField('a')
        await expect(p).rejects.toThrow('Async B')
        expect(await retryA).toBe(true)
      })

      // 10. Superseding b during whole-form validation does not mark a's unread saved signal as aborted
      let savedACtx: { signal: AbortSignal } | undefined
      let savedBCtx: { signal: AbortSignal } | undefined
      const { result: r10 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok', b: 'ok' },
          validate: {
            a: (_v, _vs, ctx) => {
              savedACtx = ctx as { signal: AbortSignal }
              return undefined
            },
            b: (_v, _vs, ctx) => {
              if (!savedBCtx) savedBCtx = ctx as { signal: AbortSignal }
              return undefined
            },
          },
        })
      )
      await act(async () => {
        const pForm = r10.current.validate()
        const pB = r10.current.validateField('b')
        expect(await pForm).toBe(false)
        expect(await pB).toBe(true)
      })
      expect(savedACtx!.signal.aborted).toBe(false)
      expect(savedBCtx!.signal.aborted).toBe(true)

      // 11. Custom signal getter on ValidationContext executes only once per read
      const getterSpy = vi.fn(() => new AbortController().signal)
      const { result: r11 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok' },
          validate: {
            a: (_v, _vs, ctx) => {
              Object.defineProperty(ctx!, 'signal', {
                configurable: true,
                enumerable: true,
                get: getterSpy,
              })
              void ctx!.signal
              return undefined
            },
          },
        })
      )
      await act(async () => {
        expect(await r11.current.validate()).toBe(true)
      })
      expect(getterSpy).toHaveBeenCalledTimes(1)

      // 12. Mixed 2-sync + resolved-async suppresses submission after 5 microtasks
      const onSubmit12 = vi.fn()
      const { result: r12 } = renderHook(() =>
        useForm({
          initialValues: { a: 'old', b: 'old' },
          validate: {
            a: [() => undefined, () => undefined],
            b: () => Promise.resolve(undefined),
          },
          onSubmit: onSubmit12,
        })
      )
      await act(async () => {
        const pending = r12.current.handleSubmit()
        for (let t = 0; t < 5; t++) await Promise.resolve()
        r12.current.setFieldValue('a', 'new')
        await pending
      })
      expect(onSubmit12).not.toHaveBeenCalled()

      // 13. Delayed sync throw [pass, throw] + reset after 1 microtask resolves false
      const { result: r13 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok' },
          validate: {
            a: [
              () => undefined,
              () => {
                throw new Error('Delayed boom')
              },
            ],
          },
        })
      )
      await act(async () => {
        const p = r13.current.validate()
        await Promise.resolve()
        r13.current.reset()
        expect(await p).toBe(false)
      })

      // 14. Sibling rejection ordering: [pass, pass, throwA] + immediate reject B rejects B
      const { result: r14 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok', b: 'ok' },
          validate: {
            a: [
              () => undefined,
              () => undefined,
              () => {
                throw new Error('Throw A')
              },
            ],
            b: () => Promise.reject(new Error('Reject B')),
          },
        })
      )
      await act(async () => {
        await expect(r14.current.validate()).rejects.toThrow('Reject B')
      })

      // 15. Empty validator array settles in 4 microtasks (manual error after 4 resolves true)
      const { result: r15 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok' },
          validate: { a: [] },
        })
      )
      await act(async () => {
        const p = r15.current.validate()
        for (let t = 0; t < 4; t++) await Promise.resolve()
        r15.current.setFieldError('a', 'Late manual')
        expect(await p).toBe(true)
      })

      // 16. Already-running promise after sync prefix rejects in HEAD order & rejects before tick-3 reset
      const pending16a = Promise.resolve().then(() => {
        throw new Error('Reject B')
      })
      const { result: r16a } = renderHook(() =>
        useForm({
          initialValues: { b: 'ok', a: 'ok' },
          validate: {
            b: [() => undefined, () => pending16a],
            a: [
              () => undefined,
              () => undefined,
              () => {
                throw new Error('Throw A')
              },
            ],
          },
        })
      )
      await act(async () => {
        await expect(r16a.current.validate()).rejects.toThrow('Reject B')
      })

      const pending16b = Promise.resolve().then(() => {
        throw new Error('Reject B')
      })
      const { result: r16b } = renderHook(() =>
        useForm({
          initialValues: { b: 'ok' },
          validate: { b: [() => undefined, () => pending16b] },
        })
      )
      await act(async () => {
        const p = r16b.current.validate()
        for (let t = 0; t < 3; t++) await Promise.resolve()
        r16b.current.reset()
        await expect(p).rejects.toThrow('Reject B')
      })

      // 17. [pass, throwA] + pending sibling b aborts sibling on tick 5 (not tick 4)
      let siblingSig17: AbortSignal | undefined
      const never17 = deferred<string | null>()
      const { result: r17 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok', b: 'ok' },
          validate: {
            a: [
              () => undefined,
              () => {
                throw new Error('Throw A')
              },
            ],
            b: (_v, _vs, ctx) => {
              siblingSig17 = ctx?.signal
              return never17.promise
            },
          },
        })
      )
      await act(async () => {
        const p = r17.current.validate().catch(() => false)
        for (let t = 0; t < 4; t++) await Promise.resolve()
        expect(siblingSig17?.aborted).toBe(false)
        await Promise.resolve()
        expect(siblingSig17?.aborted).toBe(true)
        await p
      })
      never17.resolve(null)

      // 18. Single-field validateField with [pass, () => pending] + reset after 3 ticks rejects with B
      const pending18 = Promise.resolve().then(() => {
        throw new Error('Reject B')
      })
      const { result: r18 } = renderHook(() =>
        useForm({
          initialValues: { b: 'ok' },
          validate: { b: [() => undefined, () => pending18] },
        })
      )
      await act(async () => {
        const p = r18.current.validateField('b')
        for (let t = 0; t < 3; t++) await Promise.resolve()
        r18.current.reset()
        await expect(p).rejects.toThrow('Reject B')
      })

      // 19. Whole-form preserves await boundary between array validators:
      // b: [pass, async () => throw B] + a: async () => throw A rejects with A,
      // and b alone + reset after 2 ticks suppresses rejection and resolves false.
      const { result: r19a } = renderHook(() =>
        useForm({
          initialValues: { b: 'ok', a: 'ok' },
          validate: {
            b: [
              () => undefined,
              async () => {
                throw new Error('Reject B')
              },
            ],
            a: async () => {
              throw new Error('Reject A')
            },
          },
        })
      )
      await act(async () => {
        await expect(r19a.current.validate()).rejects.toThrow('Reject A')
      })

      const { result: r19b } = renderHook(() =>
        useForm({
          initialValues: { b: 'ok' },
          validate: {
            b: [
              () => undefined,
              async () => {
                throw new Error('Reject B')
              },
            ],
          },
        })
      )
      await act(async () => {
        const p = r19b.current.validate()
        for (let t = 0; t < 2; t++) await Promise.resolve()
        r19b.current.reset()
        expect(await p).toBe(false)
      })

      // 20. Already-running successful promise after sync prefix settles on HEAD's tick
      // and is not suppressed late by a post-settlement value change on tick 6.
      const pending20 = Promise.resolve().then(() => undefined)
      const onSubmit20 = vi.fn()
      const { result: r20 } = renderHook(() =>
        useForm({
          initialValues: { b: 'ok' },
          validate: { b: [() => undefined, () => pending20] },
          onSubmit: onSubmit20,
        })
      )
      await act(async () => {
        const p = r20.current.handleSubmit()
        for (let t = 0; t < 6; t++) await Promise.resolve()
        r20.current.setFieldValue('b', 'later')
        await p
      })
      expect(onSubmit20).toHaveBeenCalledTimes(1)
      expect(onSubmit20).toHaveBeenCalledWith({ b: 'ok' })

      // 21. Superseded synchronous field in mixed sync+async validation skips validateForm
      let aCalls21 = 0
      const pendingA21 = deferred<string | null>()
      const validateForm21 = vi.fn(() => {
        throw new Error('Should not run validateForm')
      })
      const { result: r21 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok', b: 'ok' },
          validate: {
            a: () => (++aCalls21 === 1 ? undefined : pendingA21.promise),
            b: async () => undefined,
          },
          validateForm: validateForm21,
        })
      )
      await act(async () => {
        const formPromise = r21.current.validate()
        const fieldPromise = r21.current.validateField('a')
        expect(await formPromise).toBe(false)
        pendingA21.resolve(null)
        expect(await fieldPromise).toBe(true)
      })
      expect(validateForm21).not.toHaveBeenCalled()

      // 22. Array validators are invoked unbound (this === undefined) in single-field and whole-form runs
      const observedThis: unknown[] = []
      const captureThis = function (this: unknown) {
        observedThis.push(this)
        return undefined
      }
      const { result: r22 } = renderHook(() =>
        useForm({
          initialValues: { a: 'ok' },
          validate: { a: [captureThis, captureThis] },
        })
      )
      await act(async () => {
        expect(await r22.current.validateField('a')).toBe(true)
        expect(await r22.current.validate()).toBe(true)
      })
      expect(observedThis).toEqual([undefined, undefined, undefined, undefined])

      // 23. Preserves field-declaration microtask ordering between sync fields and sibling array validators
      let aCalls23a = 0
      const pendingA23a = deferred<string | null>()
      let formApi23a!: ReturnType<typeof useForm<{ a: string; b: string }>>
      const { result: r23a } = renderHook(() => {
        const form = useForm({
          initialValues: { a: 'ok', b: 'ok' },
          validate: {
            a: () => (++aCalls23a === 1 ? undefined : pendingA23a.promise),
            b: [
              () => undefined,
              () => undefined,
              () => {
                void formApi23a.validateField('a')
                return undefined
              },
            ],
          },
          validateForm: () => {
            throw new Error('Form boom')
          },
        })
        formApi23a = form
        return form
      })
      await act(async () => {
        await expect(r23a.current.validate()).rejects.toThrow('Form boom')
        pendingA23a.resolve(null)
      })

      let aCalls23b = 0
      const pendingA23b = deferred<string | null>()
      let formApi23b!: ReturnType<typeof useForm<{ b: string; a: string }>>
      const vf23b = vi.fn(() => {
        throw new Error('Should not run')
      })
      const { result: r23b } = renderHook(() => {
        const form = useForm({
          initialValues: { b: 'ok', a: 'ok' },
          validate: {
            b: [
              () => undefined,
              () => undefined,
              () => {
                void formApi23b.validateField('a')
                return undefined
              },
            ],
            a: () => (++aCalls23b === 1 ? undefined : pendingA23b.promise),
          },
          validateForm: vf23b,
        })
        formApi23b = form
        return form
      })
      await act(async () => {
        expect(await r23b.current.validate()).toBe(false)
        pendingA23b.resolve(null)
      })
      expect(vf23b).not.toHaveBeenCalled()

      // 24. Regular function returning a chained Promise preserves declaration ordering
      let aCalls24 = 0
      const pendingA24 = deferred<string | null>()
      let formApi24!: ReturnType<typeof useForm<{ a: string; b: string }>>
      const { result: r24 } = renderHook(() => {
        const form = useForm({
          initialValues: { a: 'ok', b: 'ok' },
          validate: {
            a: () => (++aCalls24 === 1 ? undefined : pendingA24.promise),
            b: () =>
              Promise.resolve()
                .then(() => undefined)
                .then(() => {
                  void formApi24.validateField('a')
                  return undefined
                }),
          },
          validateForm: () => {
            throw new Error('Form boom')
          },
        })
        formApi24 = form
        return form
      })
      await act(async () => {
        await expect(r24.current.validate()).rejects.toThrow('Form boom')
        pendingA24.resolve(null)
      })
    })
  })

  describe('TypeScript inference', () => {
    it('should infer types from initialValues', () => {
      const { result } = renderHook(() =>
        useForm({
          initialValues: {
            email: '',
            age: 0,
            profile: {
              firstName: '',
              lastName: '',
            },
          },
        })
      )

      // These should be type-safe at compile time
      // TypeScript will error if we try to set wrong types

      act(() => {
        result.current.setFieldValue('email', 'test@example.com') // string ✓
        result.current.setFieldValue('age', 25) // number ✓
        result.current.setFieldValue('profile.firstName', 'John') // string ✓

        // These would cause TypeScript errors:
        // result.current.setFieldValue('email', 123) // ✗ wrong type
        // result.current.setFieldValue('invalid', 'value') // ✗ invalid path
      })

      // Runtime verification
      expect(result.current.values.email).toBe('test@example.com')
      expect(result.current.values.age).toBe(25)
      expect(result.current.values.profile.firstName).toBe('John')
    })
  })
})
