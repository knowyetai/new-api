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
import { z } from 'zod'

import {
  cancelLianlianOrder,
  createLianlianPayment,
  getLianlianOrder,
  LianlianPaymentError,
} from '../lianlian-api'
import type { LianlianOrder, LianlianPaymentRequest } from '../types'

// Preserve the portal's custom-amount limit. The server still validates the
// payable amount after applying group ratios and discounts.
export const maxLianlianAmountCents = 10_000_000

export function parseCnyCents(value: string): number | null {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim())
  if (!match) return null
  const cents = Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'))
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null
}

export const lianlianAmountSchema = z.object({
  amount: z.string().refine((value) => {
    const cents = parseCnyCents(value)
    return cents !== null && cents <= maxLianlianAmountCents
  }),
})

interface PaymentIntent extends LianlianPaymentRequest {
  trade_no?: string
  abandoned?: boolean
}

export interface LianlianPaymentState {
  hasIntent: boolean
  busy: boolean
  open: boolean
  order: LianlianOrder | null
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
}

// Payment operations outlive the dialog. In particular, closing during create
// must cancel that SAME order when its response arrives, even after unmount.
export class LianlianPayment {
  private intent: PaymentIntent | null = null
  private active = false
  private epoch = 0
  private failures = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  private listeners = new Set<() => void>()
  private state: LianlianPaymentState = {
    hasIntent: false,
    busy: false,
    open: false,
    order: null,
    message: 'idle',
  }

  constructor(
    private readonly userId: number,
    private readonly onRefresh: () => Promise<void>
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
    this.active = true
    this.epoch++
    if (this.intent || this.state.busy) return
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
      this.intent = { ...saved, abandoned: true }
      this.save()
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
    void this.cancel()
  }

  private stop() {
    clearTimeout(this.timer)
  }

  private finish(status: 'success' | 'cancelled' | 'expired' | 'failed') {
    this.stop()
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
    if (this.active) void this.onRefresh().catch(() => {})
  }

  start = async (amountCents: number) => {
    if (!this.active || this.intent || this.state.busy) return
    this.intent = {
      amount_cents: amountCents,
      payment_method: 'alipay',
      request_id: crypto.randomUUID(),
    }
    if (!this.save()) {
      this.intent = null
      this.update({ message: 'storage_error' })
      return
    }
    this.update({ open: true, order: null })
    await this.create()
  }

  private async create() {
    const target = this.intent
    if (!target || this.state.busy) return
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
      else if (target.abandoned || !this.active) await this.cancelOrder(target)
      else this.acceptOrder(order)
    } catch (error) {
      if (this.intent !== target) return
      if (error instanceof LianlianPaymentError && error.definitive) {
        this.finish('failed')
      } else {
        this.update({ message: target.abandoned ? 'cancel_retry' : 'retry' })
      }
    } finally {
      if (this.intent === target) this.update({ busy: false })
    }
  }

  private acceptOrder(order: LianlianOrder) {
    if (['success', 'cancelled', 'expired', 'failed'].includes(order.status)) {
      this.finish(
        order.status as 'success' | 'cancelled' | 'expired' | 'failed'
      )
      return
    }
    // The existing GET response omits expires_at; its fixed TTL is 15 minutes.
    const expiresAt =
      order.expires_at ||
      (order.create_time ? order.create_time + 900 : undefined)
    this.update({
      order: { ...order, expires_at: expiresAt },
      message: 'confirming',
    })
    this.stop()
    if (this.active && !this.intent?.abandoned) {
      this.timer = setTimeout(() => void this.poll(), 2500)
    }
  }

  private async poll() {
    const target = this.intent
    if (!this.active || !target?.trade_no || target.abandoned) return
    try {
      const order = await getLianlianOrder(target.trade_no)
      if (this.intent !== target || target.abandoned || !this.active) return
      this.failures = 0
      this.acceptOrder(order)
    } catch {
      if (this.intent !== target || target.abandoned || !this.active) return
      this.update({ message: 'retry' })
      this.timer = setTimeout(
        () => void this.poll(),
        Math.min(30000, 2500 * 2 ** Math.min(++this.failures, 4))
      )
    }
  }

  cancel = async () => {
    this.stop()
    const target = this.intent
    if (!target) return
    target.abandoned = true
    this.save()
    this.update({ open: false, message: 'cancelling' })
    // The in-flight creation will cancel its result. Never start a second one.
    if (this.state.busy) return
    if (!target.trade_no) {
      await this.create()
      return
    }
    this.update({ busy: true })
    await this.cancelOrder(target)
    if (this.intent === target) this.update({ busy: false })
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
      if (this.intent === target) this.update({ message: 'cancel_retry' })
    }
  }

  retry = async () => {
    if (this.state.busy || !this.intent) return
    if (this.intent.abandoned) {
      await this.cancel()
      return
    }
    if (!this.intent.trade_no) {
      await this.create()
      return
    }
    this.stop()
    this.update({ busy: true })
    await this.poll()
    this.update({ busy: false })
    if (this.intent?.abandoned) await this.cancel()
  }
}
