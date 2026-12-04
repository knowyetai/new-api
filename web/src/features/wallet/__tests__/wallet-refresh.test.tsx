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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import { toast } from 'sonner'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { formatQuota } from '@/lib/format'

import { Wallet } from '..'

let queryClient: QueryClient

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  sessionStorage.clear()
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
})

afterEach(async () => {
  cleanup()
  await act(() => vi.advanceTimersByTimeAsync(0))
  queryClient.clear()
  vi.useRealTimers()
  localStorage.clear()
  sessionStorage.clear()
})

it.each([
  'network error',
  'business failure',
  'missing wallet data',
  'an older balance read in flight',
])(
  'retains settlement recovery after %s and clears it only after the displayed balance refreshes',
  async (failure) => {
    const storageKey = 'new-api-lianlian-observations:v1:17'
    sessionStorage.setItem(
      storageKey,
      JSON.stringify([
        { trade_no: 'USR17SETTLED', until: Date.now() + 60 * 60 * 1000 },
      ])
    )
    let walletRequests = 0
    let refreshFails = true
    const overlapping = failure === 'an older balance read in flight'
    let settled = !overlapping
    let releaseStaleRead!: () => void
    const staleRead = new Promise<void>((resolve) => {
      releaseStaleRead = resolve
    })
    const notify = vi.spyOn(toast, 'error')
    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url === '/api/user/self') {
        walletRequests++
        const initial = walletRequests === 1
        const stale =
          overlapping &&
          !initial &&
          (walletRequests === 2 || !config?.disableDuplicate)
        if (stale) await staleRead
        if (!overlapping && walletRequests > 1 && refreshFails) {
          if (failure === 'network error') throw new Error('wallet unavailable')
          return {
            data: {
              success: failure === 'missing wallet data',
              message: 'Wallet data is temporarily unavailable.',
            },
          }
        }
        return {
          data: {
            success: true,
            data: {
              id: 17,
              quota: initial || stale ? 500000 : 1000000,
              used_quota: 0,
              request_count: 0,
              aff_quota: 0,
            },
          },
        }
      }
      if (url === '/api/user/lianlian/order/USR17SETTLED') {
        return {
          data: {
            message: 'success',
            data: {
              trade_no: 'USR17SETTLED',
              status: settled ? 'success' : 'pending',
            },
          },
        }
      }
      if (url === '/api/user/topup/info') {
        return {
          data: {
            success: true,
            data: {
              enable_lianlian_topup: true,
              lianlian_amount_unit: 'CNY_CENT',
              lianlian_pay_methods: [{ name: 'Alipay', type: 'alipay' }],
              min_topup: 1,
              amount_options: [],
              pay_methods: [],
            },
          },
        }
      }
      if (url === '/api/status' || url === '/api/subscription/self') {
        return { data: { success: true, data: {} } }
      }
      if (url === '/api/subscription/plans') {
        return { data: { success: true, data: [] } }
      }
      if (url === '/api/user/aff') {
        return { data: { success: true, data: 'affiliate-code' } }
      }
      if (url.startsWith('/api/user/topup/self?')) {
        return { data: { success: true, data: { items: [], total: 0 } } }
      }
      throw new Error(`Unexpected GET ${url}`)
    })
    vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        message: 'success',
        data: { amount_cents: 1000, amount_unit: 'CNY_CENT' },
      },
    })

    await act(async () => {
      render(
        <QueryClientProvider client={queryClient}>
          <Wallet />
        </QueryClientProvider>
      )
    })
    await act(() => vi.advanceTimersByTimeAsync(0))

    expect(screen.getByText(formatQuota(500000))).toBeVisible()
    expect(sessionStorage.getItem(storageKey)).toContain('USR17SETTLED')
    expect(screen.queryByText('Payment received')).not.toBeInTheDocument()
    expect(notify).not.toHaveBeenCalled()

    if (overlapping) {
      settled = true
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      await act(async () => releaseStaleRead())
    } else {
      refreshFails = false
      await act(() => vi.advanceTimersByTimeAsync(30000))
    }
    expect(screen.getByText(formatQuota(1000000))).toBeVisible()
    expect(screen.getByText('Payment received')).toBeVisible()
    expect(sessionStorage.getItem(storageKey)).toBeNull()
  }
)
