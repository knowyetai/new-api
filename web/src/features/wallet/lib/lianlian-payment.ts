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
import { createServerError } from '@/lib/server-error-message'

import {
  cancelLianlianOrder,
  createLianlianPayment,
  getLianlianOrder,
  getLianlianRateLimit,
  LianlianPaymentError,
} from '../lianlian-api'
import type { LianlianOrder } from '../types'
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

const intentSchema = z.object({
  request_id: z.string().regex(/^[!-~]{1,64}$/),
  amount_cents: z.number().int().positive(),
  payment_method: z.literal('alipay'),
  trade_no: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,128}$/)
    .optional(),
  abandoned: z.boolean().optional().catch(undefined),
  retryAt: z.number().int().optional().catch(undefined),
  cancelRetryAt: z.number().int().optional().catch(undefined),
})

type PaymentIntent = z.infer<typeof intentSchema>

function readPaymentIntent(
  storage: Storage,
  key: string
): PaymentIntent | null {
  const raw = storage.getItem(key)
  if (!raw) return null
  try {
    return intentSchema.parse(JSON.parse(raw))
  } catch {
    storage.removeItem(key)
    return null
  }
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
  previousSettlement: string | null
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
  private latestTradeNo: string | undefined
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
    previousSettlement: null,
    message: 'idle',
  }

  constructor(
    private readonly userId: number,
    private readonly onRefresh: LianlianRefresh
  ) {
    this.settlements = new LianlianSettlementObserver(
      userId,
      async (tradeNo) => {
        await this.onRefresh('settlement')
        if (!this.active) return
        if (tradeNo === this.latestTradeNo) {
          this.update({ message: 'success', error: null })
        } else {
          this.update({ previousSettlement: tradeNo })
        }
      }
    )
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

  private get abandonedPrefix() {
    return `new-api-lianlian-abandoned:v1:${this.userId}:`
  }

  private save(): boolean {
    try {
      const intent = this.intent
      if (!intent) return true
      const key = this.abandonedPrefix + intent.request_id
      const other = readPaymentIntent(localStorage, key)
      if (intent.abandoned) {
        // A previous page can finish its create or receive a 429 after a new
        // one has mounted. Preserve that knowledge across cancellation retries.
        intent.trade_no ??= other?.trade_no
        if (other?.cancelRetryAt) {
          intent.cancelRetryAt = Math.max(
            intent.cancelRetryAt ?? 0,
            other.cancelRetryAt
          )
        }
        localStorage.setItem(key, JSON.stringify(intent))
      }
      const saved = readPaymentIntent(sessionStorage, this.storageKey)
      if (saved && saved.request_id !== intent.request_id) return false
      sessionStorage.setItem(this.storageKey, JSON.stringify(intent))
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
    this.restore()
  }

  private restore(completedRequestId?: string) {
    if (!this.active || this.intent) return
    try {
      let saved = completedRequestId
        ? null
        : readPaymentIntent(sessionStorage, this.storageKey)
      if (saved) {
        // A duplicate tab may hold a session snapshot from before abandonment.
        const abandoned = readPaymentIntent(
          localStorage,
          this.abandonedPrefix + saved.request_id
        )
        if (abandoned?.abandoned && abandoned.request_id === saved.request_id)
          saved = abandoned
      } else {
        for (const key of Object.keys(localStorage)) {
          if (!key.startsWith(this.abandonedPrefix)) continue
          const record = readPaymentIntent(localStorage, key)
          if (
            record?.abandoned &&
            key === this.abandonedPrefix + record.request_id &&
            record.request_id !== completedRequestId
          ) {
            saved = record
            break
          }
        }
      }
      if (!saved) return
      // A duplicate tab gets a copy of sessionStorage, not ownership.
      this.ownsIntent = false
      this.intent = saved
      this.latestTradeNo = saved.trade_no
      this.update({ open: !saved.abandoned, order: null, error: null })
      void this.retry()
    } catch {
      /* An unavailable store is reported before attempting payment. */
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
    const wait = (this.intent.retryAt ?? 0) - Date.now()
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
    if (this.intent?.abandoned) {
      try {
        localStorage.removeItem(this.abandonedPrefix + this.intent.request_id)
      } catch {
        /* A later visit can confirm the terminal order again. */
      }
    }
    const completed = this.intent?.request_id
    this.intent = null
    this.update({ busy: false, open: false, order: null, message: status })
    if (this.active && status !== 'success' && status !== 'confirming') {
      void this.onRefresh('revalidate').catch(() => {})
    }
    if (this.active && completed) queueMicrotask(() => this.restore(completed))
  }

  start = async (amountCents: number) => {
    if (!this.active || this.intent || this.state.busy) return
    this.latestTradeNo = undefined
    this.update({ error: null, previousSettlement: null })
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
    if (target.retryAt && target.retryAt > Date.now()) {
      this.update({ message: target.abandoned ? 'cancel_retry' : 'retry' })
      this.schedule()
      return
    }
    this.update({
      busy: true,
      message: target.abandoned ? 'cancelling' : 'creating',
    })
    try {
      const order = await createLianlianPayment(
        {
          amount_cents: target.amount_cents,
          payment_method: target.payment_method,
          request_id: target.request_id,
        },
        this.userId
      )
      if (this.intent !== target) return
      this.latestTradeNo = order.trade_no
      target.trade_no = order.trade_no
      this.save()
      if (order.status === 'success') this.finish('success')
      else if (target.abandoned) await this.cancelOrder(target)
      else this.acceptOrder(order)
    } catch (error) {
      if (this.intent !== target) return
      const limit = getLianlianRateLimit(error)
      if (
        (limit && firstAttempt) ||
        (error instanceof LianlianPaymentError && error.definitive)
      ) {
        this.finish('failed')
        if (this.active) {
          const reason = limit
            ? createServerError({
                message_key: 'Too many requests',
                cause: error,
              })
            : error
          this.update({ error: reason })
          handleServerError(reason)
        }
      } else {
        // A rate-limited replay says nothing about the previous attempt.
        if (limit?.retryAt) {
          target.retryAt = limit.retryAt
          this.save()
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
    const previous = this.state.order
    let qrDeadline = order.qrDeadline
    if (
      previous?.trade_no === order.trade_no &&
      previous.qrDeadline !== undefined
    ) {
      qrDeadline = Math.min(
        previous.qrDeadline,
        qrDeadline ?? previous.qrDeadline
      )
    }
    this.update({
      order: { ...order, qrDeadline },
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
      const order = await getLianlianOrder(target.trade_no, this.userId)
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
    if (!target.cancelRetryAt || Date.now() >= target.cancelRetryAt) {
      try {
        await cancelLianlianOrder(target.trade_no, this.userId)
        if (this.intent === target) this.finish('cancelled')
        return
      } catch (error) {
        if (this.intent !== target) return
        const limit = getLianlianRateLimit(error)
        if (limit?.retryAt) {
          target.cancelRetryAt = limit.retryAt
          this.save()
        }
      }
    }
    // Status is independently available during the cancellation cooldown.
    try {
      const order = await getLianlianOrder(target.trade_no, this.userId)
      if (this.intent !== target) return
      if (order.status !== 'pending' && order.status !== 'create_unknown') {
        this.finish(order.status)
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
