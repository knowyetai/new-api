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
import { isAxiosError } from 'axios'
import { nanoid } from 'nanoid'
import { z } from 'zod'

import { handleServerError } from '@/lib/handle-server-error'
import { createServerError } from '@/lib/server-error-message'

import {
  cancelLianlianOrder,
  createLianlianPayment,
  getLianlianOrder,
  LianlianPaymentError,
} from '../lianlian-api'
import type { LianlianOrder, LianlianPaymentRequest } from '../types'
import { LianlianSettlementObserver } from './lianlian-settlement'

// Preserve the portal's custom-amount limit. The server still validates the
// payable amount after applying group ratios and discounts.
export const maxLianlianAmountCents = 10_000_000

export function parseCnyCents(
  value: string,
  decimalSeparator = '.'
): number | null {
  const normalized = value.trim().replace(decimalSeparator, '.')
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(normalized)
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

interface PaymentIntent extends LianlianPaymentRequest {
  trade_no?: string
  abandoned?: boolean
  retryAfter?: number
}

export type LianlianRefresh = (
  reason: 'settlement' | 'revalidate'
) => Promise<void>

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
    | 'cancelling'
    | 'cancel_retry'
    | 'success'
    | 'cancelled'
    | 'expired'
    | 'failed'
    | 'storage_error'
    | 'id_error'
}

// Payment operations outlive the dialog. In particular, closing during create
// must cancel that SAME order when its response arrives, even after unmount.
export class LianlianPayment {
  private intent: PaymentIntent | null = null
  private active = false
  private ownsIntent = false
  private epoch = 0
  private failures = 0
  private lastForegroundRefresh = -Infinity
  private statusRead: symbol | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly settlements: LianlianSettlementObserver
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
  ) {
    this.settlements = new LianlianSettlementObserver(userId, async () => {
      await this.onRefresh('settlement')
      if (this.active && !this.intent) {
        this.update({ message: 'success', error: null })
      }
    })
  }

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
    return `new-api-lianlian:${this.userId}`
  }

  private save(): boolean {
    try {
      if (this.intent) {
        const stored = JSON.parse(
          sessionStorage.getItem(this.storageKey) || 'null'
        ) as PaymentIntent | null
        if (stored && stored.request_id !== this.intent.request_id) return false
        sessionStorage.setItem(this.storageKey, JSON.stringify(this.intent))
      }
      return true
    } catch {
      return false
    }
  }

  connect = () => {
    this.epoch++
    if (this.active) return
    this.active = true
    this.settlements.connect()
    if (this.intent || this.state.busy) {
      this.revalidate()
      return
    }
    try {
      const saved = JSON.parse(
        sessionStorage.getItem(this.storageKey) || 'null'
      ) as PaymentIntent | null
      if (!saved) return
      if (
        typeof saved.request_id !== 'string' ||
        !/^[!-~]{1,64}$/.test(saved.request_id) ||
        !Number.isSafeInteger(saved.amount_cents) ||
        saved.amount_cents < 1 ||
        saved.payment_method !== 'alipay' ||
        (saved.trade_no !== undefined &&
          (typeof saved.trade_no !== 'string' ||
            !/^[a-zA-Z0-9_-]{1,128}$/.test(saved.trade_no)))
      ) {
        sessionStorage.removeItem(this.storageKey)
        return
      }
      // Duplicating a tab copies sessionStorage. Only the creating tab may
      // automatically cancel a live order when leaving the page.
      this.ownsIntent = false
      this.intent = {
        ...saved,
        abandoned: saved.abandoned === true,
        retryAfter: Number.isSafeInteger(saved.retryAfter)
          ? saved.retryAfter
          : undefined,
      }
      this.update({ open: !this.intent.abandoned })
      void this.retry()
    } catch {
      // Corrupted recovery data must not permanently prevent a new payment.
      try {
        sessionStorage.removeItem(this.storageKey)
      } catch {
        /* An unavailable store is reported before attempting payment. */
      }
    }
  }

  disconnect = () => {
    const epoch = this.epoch
    // React's effect replay is not a page departure.
    queueMicrotask(() => {
      if (epoch === this.epoch) this.leave()
    })
  }

  leave = () => {
    this.active = false
    this.settlements.disconnect()
    this.stop()
    if (this.ownsIntent || this.intent?.abandoned) void this.cancel()
  }

  revalidate = () => {
    if (!this.active || document.visibilityState === 'hidden') return
    this.settlements.connect()
    void this.retry()
    const now = performance.now()
    // Browsers often dispatch visibilitychange and focus for the same return.
    if (now - this.lastForegroundRefresh < 300) return
    this.lastForegroundRefresh = now
    void this.onRefresh('revalidate').catch(() => {})
  }

  private stop() {
    clearTimeout(this.timer)
    this.timer = undefined
  }

  private schedule() {
    this.stop()
    if (!this.active || !this.intent) return
    const backoff = Math.min(
      30000,
      2500 * 2 ** Math.min(Math.max(this.failures - 1, 0), 4)
    )
    const wait = (this.intent.retryAfter ?? 0) - Date.now()
    this.timer = setTimeout(
      () => void this.retry(),
      Math.min(2_147_483_647, Math.max(wait, backoff))
    )
  }

  private finish(
    status: 'success' | 'cancelled' | 'expired' | 'failed' | 'confirming'
  ) {
    this.stop()
    if (this.intent?.trade_no) {
      if (!this.settlements.watch(this.intent.trade_no, status === 'success')) {
        // Do not discard the recoverable intent if its observation cannot be saved.
        this.intent.abandoned = false
        this.ownsIntent = false
        this.update({ busy: false, open: false, message: 'storage_error' })
        this.failures++
        this.schedule()
        return
      }
    }
    try {
      const stored = JSON.parse(
        sessionStorage.getItem(this.storageKey) || 'null'
      ) as PaymentIntent | null
      if (stored?.request_id === this.intent?.request_id) {
        sessionStorage.removeItem(this.storageKey)
      }
    } catch {
      /* A later visit can confirm the already completed order again. */
    }
    this.intent = null
    this.update({ busy: false, open: false, order: null, message: status })
    if (this.active && status !== 'success' && status !== 'confirming') {
      void this.onRefresh('revalidate').catch(() => {})
    }
  }

  start = async (amountCents: number) => {
    if (!this.active || this.intent || this.state.busy) return
    this.update({ error: null })
    try {
      if (typeof globalThis.crypto?.getRandomValues !== 'function') {
        this.update({ message: 'id_error' })
        return
      }
      this.intent = {
        amount_cents: amountCents,
        payment_method: 'alipay',
        request_id: nanoid(),
      }
    } catch {
      this.update({ message: 'id_error' })
      return
    }
    if (!this.save()) {
      this.intent = null
      this.update({ message: 'storage_error' })
      return
    }
    this.ownsIntent = true
    this.failures = 0
    this.update({ open: true, order: null })
    await this.create(true)
  }

  private async create(firstAttempt = false) {
    const target = this.intent
    if (!target || this.state.busy) return
    if (target.retryAfter && target.retryAfter > Date.now()) {
      this.update({ message: target.abandoned ? 'cancel_retry' : 'retry' })
      this.schedule()
      return
    }
    this.update({
      busy: true,
      message: target.abandoned ? 'cancelling' : 'creating',
    })
    try {
      const order = await createLianlianPayment({
        amount_cents: target.amount_cents,
        payment_method: target.payment_method,
        request_id: target.request_id,
      })
      if (this.intent !== target) return
      target.trade_no = order.trade_no
      this.save()
      if (order.status === 'success') this.finish('success')
      else if (target.abandoned) await this.cancelOrder(target)
      else this.acceptOrder(order)
    } catch (error) {
      if (this.intent !== target) return
      const limited = isAxiosError(error) && error.response?.status === 429
      if (
        (limited && firstAttempt) ||
        (error instanceof LianlianPaymentError && error.definitive)
      ) {
        this.finish('failed')
        if (this.active) {
          const reason = limited
            ? createServerError({
                message_key: 'Too many requests',
                cause: error,
              })
            : error
          this.update({ error: reason })
          handleServerError(reason)
        }
      } else {
        if (limited) {
          // A rejected replay says nothing about the previous attempt.
          const header = String(
            error.response?.headers?.['retry-after'] ?? ''
          ).trim()
          const retryAfter = /^\d+$/.test(header)
            ? Date.now() + Number(header) * 1000
            : Date.parse(header)
          if (Number.isSafeInteger(retryAfter) && retryAfter > Date.now()) {
            target.retryAfter = retryAfter
            this.save()
          }
        }
        this.failures++
        this.update({ message: target.abandoned ? 'cancel_retry' : 'retry' })
      }
    } finally {
      if (this.intent === target) {
        this.update({ busy: false })
        this.schedule()
      }
    }
  }

  private acceptOrder(order: LianlianOrder) {
    this.failures = 0
    if (['success', 'cancelled', 'expired', 'failed'].includes(order.status)) {
      this.finish(
        order.status as 'success' | 'cancelled' | 'expired' | 'failed'
      )
      return
    }
    if (!this.ownsIntent && !this.state.open) {
      this.finish('confirming')
      return
    }
    this.update({
      order: {
        ...order,
        qrDeadline: order.qrDeadline ?? this.state.order?.qrDeadline,
      },
      message: 'confirming',
    })
  }

  private async poll() {
    const target = this.intent
    if (!this.active || !target?.trade_no || this.state.busy) return
    const read = Symbol()
    this.statusRead = read
    this.update({ busy: true })
    try {
      const order = await getLianlianOrder(target.trade_no)
      if (this.intent !== target || this.statusRead !== read) return
      if (order.status === 'success') this.finish('success')
      else if (target.abandoned) await this.cancelOrder(target)
      else this.acceptOrder(order)
    } catch {
      if (this.intent !== target || this.statusRead !== read) return
      this.failures++
      this.update({ message: target.abandoned ? 'cancel_retry' : 'retry' })
    } finally {
      if (this.statusRead === read) {
        this.statusRead = null
        if (this.intent === target) {
          this.update({ busy: false })
          this.schedule()
        }
      }
    }
  }

  cancel = async () => {
    this.stop()
    const target = this.intent
    if (!target) return
    if (!this.ownsIntent && !target.abandoned) {
      // Closing a copied dialog drops this tab's view. The owner can still pay.
      this.update({ open: false, message: 'confirming' })
      if (target.trade_no) this.finish('confirming')
      else await this.retry()
      return
    }
    if (!target.abandoned) this.failures = 0
    target.abandoned = true
    this.save()
    this.update({ open: false, message: 'cancelling' })
    // Do not duplicate a mutation, but do not wait for a status read on leave.
    // Its eventual response must not overwrite the cancellation's result.
    if (this.state.busy && !this.statusRead) return
    this.statusRead = null
    if (!target.trade_no) {
      await this.create()
      return
    }
    this.update({ busy: true })
    await this.cancelOrder(target)
    if (this.intent === target) {
      this.update({ busy: false })
      this.schedule()
    }
  }

  private async cancelOrder(target: PaymentIntent) {
    if (!target.trade_no) return
    try {
      await cancelLianlianOrder(target.trade_no)
      if (this.intent === target) this.finish('cancelled')
    } catch {
      // Payment may have won the race with cancellation.
      try {
        const order = await getLianlianOrder(target.trade_no)
        if (this.intent !== target) return
        if (
          ['success', 'cancelled', 'expired', 'failed'].includes(order.status)
        ) {
          this.finish(
            order.status as 'success' | 'cancelled' | 'expired' | 'failed'
          )
          return
        }
      } catch {
        /* Keep the intent until the outcome can be confirmed. */
      }
      if (this.intent === target) {
        this.failures++
        this.update({ message: 'cancel_retry' })
      }
    }
  }

  retry = async () => {
    if (!this.active || this.state.busy || !this.intent) return
    this.stop()
    if (this.intent.abandoned) {
      await this.cancel()
      return
    }
    if (!this.intent.trade_no) {
      await this.create()
      return
    }
    await this.poll()
  }
}
