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
import { useEffect, useMemo, useSyncExternalStore } from 'react'

import { LianlianPayment, type LianlianRefresh } from '../lib/lianlian-payment'

export function useLianlianPayment(userId: number, onRefresh: LianlianRefresh) {
  const payment = useMemo(
    () => new LianlianPayment(userId, onRefresh),
    [userId, onRefresh]
  )
  const state = useSyncExternalStore(payment.subscribe, payment.getSnapshot)

  useEffect(() => {
    const resume = () => {
      payment.connect()
      payment.revalidate()
    }
    payment.connect()
    window.addEventListener('pagehide', payment.leave)
    window.addEventListener('pageshow', resume)
    window.addEventListener('online', payment.revalidate)
    window.addEventListener('focus', payment.revalidate)
    document.addEventListener('visibilitychange', payment.revalidate)
    return () => {
      window.removeEventListener('pagehide', payment.leave)
      window.removeEventListener('pageshow', resume)
      window.removeEventListener('online', payment.revalidate)
      window.removeEventListener('focus', payment.revalidate)
      document.removeEventListener('visibilitychange', payment.revalidate)
      payment.disconnect()
    }
  }, [payment])

  return { state, payment }
}
