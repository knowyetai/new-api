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
import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { useAuthStore } from '@/stores/auth-store'

import { useBillingHistory } from '../use-billing-history'

it.each([1, 10])(
  'fetches post-settlement history while role %i has a pending history read',
  async (role) => {
    useAuthStore.getState().auth.setUser({ id: 17, username: 'payer', role })
    const original = api.defaults.adapter
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    let started!: () => void
    const requested = new Promise<void>((resolve) => {
      started = resolve
    })
    let settled = false
    api.defaults.adapter = vi.fn(async (config) => {
      const status = settled ? 'success' : 'pending'
      if (!settled) {
        started()
        await pending
      }
      return {
        config,
        headers: {},
        status: 200,
        statusText: 'OK',
        data: {
          success: true,
          data: { items: [{ trade_no: 'USR17', status }], total: 1 },
        },
      }
    })
    try {
      const { result, rerender, unmount } = renderHook(
        ({ version }) => useBillingHistory({ refreshVersion: version }),
        { initialProps: { version: 0 } }
      )
      await requested
      settled = true
      await act(async () => rerender({ version: 1 }))
      expect(result.current.records[0]?.status).toBe('success')
      // A foreground refresh can still race with the original shared GET.
      await act(async () => {
        void result.current.refresh()
      })
      await act(async () => finish())
      expect(result.current.records[0]?.status).toBe('success')
      unmount()
    } finally {
      finish()
      api.defaults.adapter = original
      useAuthStore.getState().auth.reset()
    }
  }
)
