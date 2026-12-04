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
    settled: z.literal(true).optional(),
  })
)

type Observation = z.infer<typeof observationSchema>[number]

// Allow the full payment lifetime plus the server's callback retry window,
// including orders whose creation response (and create_time) was lost.
const observationWindow = (15 + 60) * 60 * 1000

// Local cancellation/expiry is not proof that the provider never took payment.
// These records must outlive the active intent without blocking another top-up.
export class LianlianSettlementObserver {
  private orders = new Map<string, Observation>()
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
          this.orders.set(order.trade_no, {
            ...order,
            until: Math.min(order.until, Date.now() + observationWindow),
          })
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

  watch(tradeNo: string, settled = false): boolean {
    const observation = this.orders.get(tradeNo) ?? {
      trade_no: tradeNo,
      until: Date.now() + observationWindow,
    }
    if (settled) observation.settled = true
    this.orders.set(tradeNo, observation)
    const saved = this.persist(tradeNo, observation)
    if (settled) void this.check()
    else this.schedule()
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

  private persist(tradeNo: string, observation?: Observation): boolean {
    try {
      // An old page's keepalive cancellation may finish after a new observer
      // connects. Update just this order without overwriting its other records.
      const orders = new Map(
        this.readObservations().map((order) => [order.trade_no, order])
      )
      if (observation) orders.set(tradeNo, observation)
      else orders.delete(tradeNo)
      if (orders.size) {
        sessionStorage.setItem(
          this.storageKey,
          JSON.stringify([...orders.values()])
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
        [...this.orders].map(async ([tradeNo, observation]) => {
          try {
            if (!observation.settled) {
              const order = await getLianlianOrder(tradeNo)
              if (!this.active) return
              if (order.status === 'success') {
                observation.settled = true
                this.persist(tradeNo, observation)
              } else if (Date.now() < observation.until) {
                return
              }
            }
            if (observation.settled) await this.onSettled()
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
