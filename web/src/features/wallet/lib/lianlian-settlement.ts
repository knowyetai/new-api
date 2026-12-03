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

import { getLianlianOrder } from '../lianlian-api'

const observationSchema = z.array(
  z.object({
    trade_no: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
    until: z.number().int().positive(),
  })
)

// Allow the full payment lifetime plus the server's callback retry window,
// including orders whose creation response (and create_time) was lost.
const observationWindow = (15 + 60) * 60 * 1000

// Local cancellation/expiry is not proof that the provider never took payment.
// These records must outlive the active intent without blocking another top-up.
export class LianlianSettlementObserver {
  private orders = new Map<string, number>()
  private active = false
  private checking = false
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly userId: number,
    private readonly onSettled: () => Promise<void>
  ) {}

  private get storageKey() {
    return `new-api-lianlian-observations:v1:${this.userId}`
  }

  connect() {
    this.active = true
    try {
      for (const order of this.readObservations()) {
        if (!this.orders.has(order.trade_no)) {
          this.orders.set(
            order.trade_no,
            Math.min(order.until, Date.now() + observationWindow)
          )
        }
      }
    } catch {
      // Keep in-memory observations when storage is temporarily unavailable.
    }
    void this.check()
  }

  disconnect() {
    this.active = false
    clearTimeout(this.timer)
    this.timer = undefined
  }

  watch(tradeNo: string): boolean {
    if (!this.orders.has(tradeNo)) {
      this.orders.set(tradeNo, Date.now() + observationWindow)
    }
    const saved = this.persist(tradeNo, this.orders.get(tradeNo))
    this.schedule()
    return saved
  }

  private readObservations() {
    const stored = sessionStorage.getItem(this.storageKey)
    try {
      const saved = observationSchema.safeParse(JSON.parse(stored || '[]'))
      return saved.success ? saved.data : []
    } catch {
      // Malformed recovery data must not prevent future cancellations.
      return []
    }
  }

  private persist(tradeNo: string, until?: number): boolean {
    try {
      // An old page's keepalive cancellation may finish after a new observer
      // connects. Update just this order without overwriting its other records.
      const orders = new Map(
        this.readObservations().map((order) => [order.trade_no, order.until])
      )
      if (until !== undefined) orders.set(tradeNo, until)
      else orders.delete(tradeNo)
      if (orders.size) {
        sessionStorage.setItem(
          this.storageKey,
          JSON.stringify(
            [...orders].map(([trade_no, until]) => ({ trade_no, until }))
          )
        )
      } else {
        sessionStorage.removeItem(this.storageKey)
      }
      return true
    } catch {
      return false
    }
  }

  private schedule() {
    if (!this.active || this.checking || this.timer || !this.orders.size) return
    this.timer = setTimeout(() => void this.check(), 30000)
  }

  private async check() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (!this.active || this.checking || !this.orders.size) return
    this.checking = true
    try {
      await Promise.all(
        [...this.orders].map(async ([tradeNo, until]) => {
          try {
            const order = await getLianlianOrder(tradeNo)
            if (!this.active) return
            if (order.status === 'success') {
              // Keep the record if refreshing the wallet fails.
              await this.onSettled()
            } else if (Date.now() < until) {
              return
            }
            if (this.active && this.persist(tradeNo)) {
              this.orders.delete(tradeNo)
            }
          } catch {
            // Even after the window, require a successful final revalidation.
          }
        })
      )
    } finally {
      this.checking = false
      this.schedule()
    }
  }
}
