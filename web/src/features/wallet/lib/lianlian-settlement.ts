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

const observationSchema = z.object({
  trade_no: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  until: z.number().int().positive(),
  settled: z.literal(true).optional(),
})

type Observation = z.infer<typeof observationSchema>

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
    private readonly onSettled: (tradeNo: string) => Promise<void>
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
    const prefix = this.storageKey + ':'
    const observations: Observation[] = []
    // Earlier versions kept all observations for a tab in one session record.
    const legacy = sessionStorage.getItem(this.storageKey)
    if (legacy) {
      let orders: Observation[] = []
      try {
        orders = observationSchema.array().parse(JSON.parse(legacy))
      } catch {
        /* Discard malformed legacy records. */
      }
      for (const order of orders) {
        if (!localStorage.getItem(prefix + order.trade_no)) {
          localStorage.setItem(prefix + order.trade_no, JSON.stringify(order))
        }
      }
      sessionStorage.removeItem(this.storageKey)
    }
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(prefix)) continue
      try {
        const order = observationSchema.parse(
          JSON.parse(localStorage.getItem(key) ?? 'null')
        )
        if (key === prefix + order.trade_no) observations.push(order)
      } catch {
        localStorage.removeItem(key)
      }
    }
    return observations
  }

  private persist(tradeNo: string, observation?: Observation): boolean {
    try {
      const key = this.storageKey + ':' + tradeNo
      if (observation) localStorage.setItem(key, JSON.stringify(observation))
      else localStorage.removeItem(key)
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
              const order = await getLianlianOrder(tradeNo, this.userId)
              if (!this.active) return
              if (order.status === 'success') {
                observation.settled = true
                this.persist(tradeNo, observation)
              } else if (Date.now() < observation.until) {
                return
              }
            }
            if (observation.settled) await this.onSettled(tradeNo)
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
