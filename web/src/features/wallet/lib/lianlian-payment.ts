/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { nanoid } from 'nanoid'
import { z } from 'zod'

import { handleServerError } from '@/lib/handle-server-error'
import { useAuthStore } from '@/stores/auth-store'

import {
  createLianlianPayment,
  getLianlianOrder,
  getLianlianRateLimit,
  LianlianPaymentError,
} from '../lianlian-api'
import type { LianlianOrder } from '../types'

export const maxLianlianAmountCents = 10_000_000

export function parseCnyCents(
  value: string,
  decimalSeparator = '.'
): number | null {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(
    value.trim().replace(decimalSeparator, '.')
  )
  if (!match) return null
  const cents = Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'))
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null
}

export const lianlianAmountSchema = (decimalSeparator: string) =>
  z.object({
    amount: z.string().refine((value) => {
      const cents = parseCnyCents(value, decimalSeparator)
      return cents !== null && cents <= maxLianlianAmountCents
    }),
  })

const intentSchema = z.object({
  request_id: z.string().regex(/^[!-~]{1,64}$/),
  amount_cents: z.number().int().positive().max(maxLianlianAmountCents),
  payment_method: z.literal('alipay'),
  trade_no: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,128}$/)
    .optional(),
})
type PaymentIntent = z.infer<typeof intentSchema>
export type LianlianRefresh = () => Promise<void>

export interface LianlianPaymentState {
  hasIntent: boolean
  busy: boolean
  open: boolean
  order: LianlianOrder | null
  error: unknown
  message:
    | 'idle'
    | 'creating'
    | 'confirming'
    | 'retry'
    | 'success'
    | 'expired'
    | 'failed'
    | 'storage_error'
    | 'id_error'
}

// Only the open checkout is polled. An uncertain creation keeps its request ID
// for an explicit retry; closing or leaving never cancels a server-side order.
export class LianlianPayment {
  private intent: PaymentIntent | null = null
  private active = false
  private retryAt = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private request: AbortController | null = null
  private listeners = new Set<() => void>()
  private state: LianlianPaymentState = {
    hasIntent: false,
    busy: false,
    open: false,
    order: null,
    error: null,
    message: 'idle',
  }

  constructor(
    private readonly userId: number,
    private readonly onRefresh: LianlianRefresh
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  getSnapshot = () => this.state

  private update(patch: Partial<LianlianPaymentState>) {
    this.state = { ...this.state, ...patch, hasIntent: this.intent !== null }
    for (const listener of this.listeners) listener()
  }

  private get storageKey() {
    return `new-api-lianlian-pending:v1:${this.userId}`
  }

  connect = () => {
    this.active = true
    if (this.intent || this.state.message !== 'idle') return
    try {
      const saved = sessionStorage.getItem(this.storageKey)
      if (saved) {
        this.intent = intentSchema.parse(JSON.parse(saved))
        this.update({ message: 'retry' })
      }
    } catch {
      // Invalid or unavailable storage is never a reason to submit a payment.
    }
  }

  disconnect = () => {
    this.active = false
    clearTimeout(this.timer)
    this.request?.abort()
  }

  private clearSavedIntent() {
    try {
      sessionStorage.removeItem(this.storageKey)
    } catch {
      // Replaying a confirmed request ID remains idempotent.
    }
  }

  start = async (amountCents: number) => {
    if (!this.active || this.intent || this.state.busy) return
    if (
      !Number.isSafeInteger(amountCents) ||
      amountCents < 1 ||
      amountCents > maxLianlianAmountCents
    ) {
      return
    }
    let requestId: string
    try {
      if (typeof globalThis.crypto?.getRandomValues !== 'function') {
        this.update({ message: 'id_error' })
        return
      }
      requestId = nanoid()
    } catch {
      this.update({ message: 'id_error' })
      return
    }
    const intent: PaymentIntent = {
      amount_cents: amountCents,
      payment_method: 'alipay',
      request_id: requestId,
    }
    try {
      sessionStorage.setItem(this.storageKey, JSON.stringify(intent))
    } catch {
      this.update({ message: 'storage_error' })
      return
    }
    this.intent = intent
    this.retryAt = 0
    await this.retry()
  }

  close = () => {
    clearTimeout(this.timer)
    if (this.state.message === 'success') {
      // Keep the balance refresh and its retry available after dismissing success.
      this.update({ open: false })
      return
    }
    this.request?.abort()
    if (this.intent?.trade_no) {
      this.intent = null
      this.clearSavedIntent()
    }
    this.update({
      open: false,
      busy: false,
      order: null,
      error: null,
      message: this.intent ? 'retry' : 'idle',
    })
  }

  retry = async () => {
    if (!this.active || this.state.busy || Date.now() < this.retryAt) return
    if (useAuthStore.getState().auth.user?.id !== this.userId) return
    clearTimeout(this.timer)
    const target = this.intent
    if (!target && this.state.message !== 'success') return
    const request = new AbortController()
    this.request = request
    let message: LianlianPaymentState['message'] = 'success'
    if (target) message = target.trade_no ? 'confirming' : 'creating'
    this.update({
      busy: true,
      error: null,
      open: target !== null || this.state.open,
      message,
    })
    try {
      if (!target) {
        await this.onRefresh()
        return
      }
      const order = target.trade_no
        ? await getLianlianOrder(target.trade_no, this.userId, request.signal)
        : await createLianlianPayment(
            {
              amount_cents: target.amount_cents,
              payment_method: target.payment_method,
              request_id: target.request_id,
            },
            this.userId,
            request.signal
          )
      if (
        !this.active ||
        request.signal.aborted ||
        useAuthStore.getState().auth.user?.id !== this.userId
      ) {
        return
      }
      target.trade_no = order.trade_no
      if (order.status === 'pending' || order.status === 'create_unknown') {
        if (order.status === 'pending') this.clearSavedIntent()
        else {
          try {
            sessionStorage.setItem(this.storageKey, JSON.stringify(target))
          } catch {
            // The original request ID was saved before dispatch.
          }
        }
        const previousDeadline = this.state.order?.qrDeadline
        const qrDeadline =
          previousDeadline === undefined
            ? order.qrDeadline
            : Math.min(previousDeadline, order.qrDeadline ?? previousDeadline)
        this.update({ order: { ...order, qrDeadline }, message: 'confirming' })
      } else {
        this.intent = null
        this.clearSavedIntent()
        const message =
          order.status === 'success' || order.status === 'expired'
            ? order.status
            : 'failed'
        this.update({ open: message === 'success', order: null, message })
        if (order.status === 'success') await this.onRefresh()
      }
    } catch (error) {
      if (!this.active || request.signal.aborted) return
      if (this.state.message === 'success') {
        this.update({ error })
        handleServerError(error)
      } else if (error instanceof LianlianPaymentError && error.definitive) {
        this.intent = null
        this.clearSavedIntent()
        this.update({ open: false, order: null, message: 'failed', error })
        handleServerError(error)
      } else {
        this.retryAt = getLianlianRateLimit(error)?.retryAt ?? 0
        this.update({ message: 'retry' })
      }
    } finally {
      if (this.active && !request.signal.aborted) {
        this.update({ busy: false })
        if (this.state.open && this.intent?.trade_no) {
          this.timer = setTimeout(
            () => void this.retry(),
            Math.max(2500, this.retryAt - Date.now())
          )
        }
      }
    }
  }
}
