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
import { useAuthStore } from '@/stores/auth-store'

import { Wallet } from '..'

let queryClient: QueryClient

function walletResponse(url: string) {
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
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(api, 'post').mockResolvedValue({
    data: {
      message: 'success',
      data: { amount_cents: 1000, amount_unit: 'CNY_CENT' },
    },
  })
  useAuthStore.getState().auth.setUser({ id: 17, username: 'payer', role: 1 })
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
  useAuthStore.getState().auth.reset()
  vi.useRealTimers()
  localStorage.clear()
  sessionStorage.clear()
})

it.each([
  'network error',
  'business failure',
  'missing wallet data',
  'missing balance',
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
              success: failure.startsWith('missing'),
              data: failure === 'missing balance' ? { id: 17 } : undefined,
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
      return walletResponse(url)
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
    expect(localStorage.getItem(`${storageKey}:USR17SETTLED`)).toContain(
      'USR17SETTLED'
    )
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
    expect(useAuthStore.getState().auth.user?.quota).toBe(1000000)
    expect(
      screen.getByText('Payment received for order USR17SETTLED.')
    ).toBeVisible()
    expect(localStorage.getItem(`${storageKey}:USR17SETTLED`)).toBeNull()
  }
)

it.each([true, false])(
  'recovers the authenticated user’s saved order when the balance request fails (new top-ups enabled: %s)',
  async (enabled) => {
    sessionStorage.setItem(
      'new-api-lianlian:17',
      JSON.stringify({
        request_id: 'saved',
        payment_method: 'alipay',
        amount_cents: 1000,
        trade_no: 'USR17SAVED',
      })
    )
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url === '/api/user/self') throw new Error('wallet offline')
      if (url === '/api/user/topup/info' && !enabled) {
        return {
          data: {
            success: true,
            data: { enable_lianlian_topup: false, pay_methods: [] },
          },
        }
      }
      if (url.endsWith('/order/USR17SAVED')) {
        return {
          data: {
            message: 'success',
            data: { trade_no: 'USR17SAVED', status: 'pending' },
          },
        }
      }
      return walletResponse(url)
    })
    await act(async () => {
      render(
        <QueryClientProvider client={queryClient}>
          <Wallet />
        </QueryClientProvider>
      )
    })
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(
      screen.getByRole('dialog', { name: 'Scan with Alipay' })
    ).toBeVisible()
    if (!enabled) {
      expect(
        screen.queryByRole('button', { name: 'Pay now', hidden: true })
      ).not.toBeInTheDocument()
      expect(api.post).not.toHaveBeenCalled()
    }
    expect(api.get).toHaveBeenCalledWith(
      '/api/user/lianlian/order/USR17SAVED',
      expect.anything()
    )
  }
)

it('coalesces foreground reads, preserves the visible balance, and defers closed history', async () => {
  const get = vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/api/user/self') {
      return { data: { success: true, data: { id: 17, quota: 500000 } } }
    }
    return walletResponse(url)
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
  get.mockClear()
  let finish!: () => void
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  get.mockImplementation(async (url) => {
    if (url === '/api/user/self') {
      await pending
      return { data: { success: true, data: { id: 17, quota: 1000000 } } }
    }
    return walletResponse(url)
  })
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
  })
  await act(() => vi.advanceTimersByTimeAsync(300))
  expect(screen.getByText(formatQuota(500000))).toBeVisible()
  expect(
    get.mock.calls.filter(([url]) => url === '/api/user/self')
  ).toHaveLength(1)
  expect(
    get.mock.calls.find(([url]) => url === '/api/user/self')?.[1]
      ?.disableDuplicate
  ).toBeFalsy()
  await act(async () => finish())
  expect(screen.getByText(formatQuota(1000000))).toBeVisible()
  expect(
    get.mock.calls.filter(([url]) => url.includes('/topup/self?'))
  ).toHaveLength(0)
})

it('refreshes open history as soon as settlement is known while the balance endpoint is unavailable', async () => {
  const storageKey = 'new-api-lianlian-observations:v1:17'
  sessionStorage.setItem(
    storageKey,
    JSON.stringify([{ trade_no: 'LATE', until: Date.now() + 60000 }])
  )
  let settled = false
  const get = vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/api/user/self') {
      if (settled) throw new Error('wallet offline')
      return { data: { success: true, data: { id: 17, quota: 500000 } } }
    }
    if (url.endsWith('/order/LATE')) {
      return {
        data: {
          message: 'success',
          data: { trade_no: 'LATE', status: settled ? 'success' : 'pending' },
        },
      }
    }
    return walletResponse(url)
  })
  await act(async () =>
    render(
      <QueryClientProvider client={queryClient}>
        <Wallet initialShowHistory />
      </QueryClientProvider>
    )
  )
  await act(() => vi.advanceTimersByTimeAsync(0))
  get.mockClear()
  settled = true
  await act(() => vi.advanceTimersByTimeAsync(30000))
  expect(
    get.mock.calls.some(
      ([url, config]) =>
        url.includes('/topup/self?') && config?.disableDuplicate
    )
  ).toBe(true)
  expect(localStorage.getItem(`${storageKey}:LATE`)).toContain('LATE')
})

it('keeps the new account balance when a previous account’s settlement read finishes late', async () => {
  sessionStorage.setItem(
    'new-api-lianlian-observations:v1:17',
    JSON.stringify([
      { trade_no: 'PREVIOUS', until: Date.now() + 60000, settled: true },
    ])
  )
  let releaseBalance!: () => void
  const settlementRead = new Promise<void>((resolve) => {
    releaseBalance = resolve
  })
  vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
    if (url !== '/api/user/self') return walletResponse(url)
    const id = useAuthStore.getState().auth.user?.id
    if (id === 17 && config?.disableDuplicate) await settlementRead
    return {
      data: {
        success: true,
        data: { id, quota: id === 17 ? 1000000 : 500000 },
      },
    }
  })
  await act(async () =>
    render(
      <QueryClientProvider client={queryClient}>
        <Wallet />
      </QueryClientProvider>
    )
  )
  await act(() => vi.advanceTimersByTimeAsync(0))
  await act(async () =>
    useAuthStore
      .getState()
      .auth.setUser({ id: 18, username: 'next', role: 1, quota: 500000 })
  )
  await act(async () => releaseBalance())
  expect(useAuthStore.getState().auth.user).toMatchObject({
    id: 18,
    quota: 500000,
  })
  expect(screen.getByText(formatQuota(500000))).toBeVisible()
  expect(
    localStorage.getItem('new-api-lianlian-observations:v1:17:PREVIOUS')
  ).toContain('PREVIOUS')
})
