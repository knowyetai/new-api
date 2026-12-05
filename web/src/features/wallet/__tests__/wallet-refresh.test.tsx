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
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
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
  localStorage.clear()
  sessionStorage.clear()
  useAuthStore
    .getState()
    .auth.setUser({ id: 17, username: 'payer', role: 1, quota: 500000 })
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  vi.spyOn(api, 'post').mockImplementation(async (url) => ({
    data: {
      message: 'success',
      data: url.endsWith('/amount')
        ? { amount_cents: 1000, amount_unit: 'CNY_CENT' }
        : { trade_no: 'PAID', status: 'success' },
    },
  }))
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

async function mountWallet(reactStrictMode = false) {
  let page!: ReturnType<typeof render>
  await act(async () => {
    page = render(
      <QueryClientProvider client={queryClient}>
        <Wallet />
      </QueryClientProvider>,
      { reactStrictMode }
    )
  })
  await act(() => vi.advanceTimersByTimeAsync(300))
  return page
}

async function pay() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
}

it.each(['network error', 'business failure', 'missing balance'])(
  'retries only the balance after payment succeeds but the refresh returns %s',
  async (failure) => {
    let fails = true
    vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
      if (url !== '/api/user/self') return walletResponse(url)
      if (config?.disableDuplicate && fails) {
        if (failure === 'network error') throw new Error('wallet unavailable')
        return {
          data: {
            success: failure === 'missing balance',
            data: { id: 17 },
            message: 'wallet unavailable',
          },
        }
      }
      return {
        data: {
          success: true,
          data: { id: 17, quota: config?.disableDuplicate ? 1000000 : 500000 },
        },
      }
    })
    await mountWallet()
    await pay()
    expect(useAuthStore.getState().auth.user?.quota).toBe(500000)
    expect(screen.getByText(formatQuota(500000))).toBeVisible()
    fails = false
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    })
    expect(useAuthStore.getState().auth.user?.quota).toBe(1000000)
    expect(screen.getByText(formatQuota(1000000))).toBeVisible()
    expect(
      vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
    ).toHaveLength(1)
  }
)

it('ignores an older initial balance after applying the post-payment balance', async () => {
  let release!: () => void
  const initialRead = new Promise<void>((resolve) => {
    release = resolve
  })
  vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
    if (url !== '/api/user/self') return walletResponse(url)
    if (!config?.disableDuplicate) await initialRead
    return {
      data: {
        success: true,
        data: { id: 17, quota: config?.disableDuplicate ? 1000000 : 500000 },
      },
    }
  })
  await mountWallet()
  await pay()
  expect(screen.getByText(formatQuota(1000000))).toBeVisible()
  await act(async () => release())
  expect(useAuthStore.getState().auth.user?.quota).toBe(1000000)
  expect(screen.getByText(formatQuota(1000000))).toBeVisible()
})

it('opens settled order history only after confirming the payment success dialog', async () => {
  vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/api/user/self') {
      return { data: { success: true, data: { id: 17, quota: 1000000 } } }
    }
    if (url.startsWith('/api/user/topup/self?')) {
      return {
        data: {
          success: true,
          data: {
            items: [
              {
                id: 1,
                trade_no: 'PAID',
                status: 'success',
                amount: 1000,
                amount_unit: 'CNY_CENT',
                money: 10,
                payment_provider: 'lianlian',
                payment_method: 'alipay',
              },
            ],
            total: 1,
          },
        },
      }
    }
    return walletResponse(url)
  })
  await mountWallet()
  await pay()
  expect(
    vi.mocked(api.get).mock.calls.some(([url]) => url.includes('/topup/self?'))
  ).toBe(false)
  const success = screen.getByRole('dialog', { name: 'Alipay payment' })
  expect(success).toBeVisible()
  await act(async () => {
    fireEvent.click(within(success).getByRole('button', { name: 'OK' }))
  })
  expect(
    screen.queryByRole('dialog', { name: 'Alipay payment' })
  ).not.toBeInTheDocument()
  expect(screen.getByRole('dialog', { name: 'Billing History' })).toBeVisible()
  expect(screen.getByText('PAID')).toBeVisible()
  expect(
    vi
      .mocked(api.get)
      .mock.calls.find(([url]) => url.includes('/topup/self?'))?.[1]
  ).toMatchObject({ disableDuplicate: true })
})

it('keeps balance recovery available when success is dismissed before the refresh fails', async () => {
  let rejectRefresh!: (reason: Error) => void
  const balance = new Promise<never>((_, reject) => {
    rejectRefresh = reject
  })
  let reads = 0
  vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
    if (url !== '/api/user/self') return walletResponse(url)
    if (config?.disableDuplicate && ++reads === 1) return balance
    return {
      data: {
        success: true,
        data: { id: 17, quota: config?.disableDuplicate ? 1000000 : 500000 },
      },
    }
  })
  await mountWallet()
  await pay()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(
    vi.mocked(api.get).mock.calls.some(([url]) => url.includes('/topup/self?'))
  ).toBe(false)
  await act(async () => rejectRefresh(new Error('wallet unavailable')))
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  })
  expect(useAuthStore.getState().auth.user?.quota).toBe(1000000)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(
    vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
  ).toHaveLength(1)
})

it('keeps the newer shared balance when an unmounted wallet’s payment read finishes after remount', async () => {
  let release!: () => void
  const oldRead = new Promise<void>((resolve) => {
    release = resolve
  })
  let settlementReads = 0
  const notify = vi.spyOn(toast, 'error')
  vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
    if (url !== '/api/user/self') return walletResponse(url)
    const stale = config?.disableDuplicate && ++settlementReads === 1
    if (stale) await oldRead
    return {
      data: {
        success: true,
        data: { id: 17, quota: stale ? 1000000 : 1500000 },
      },
    }
  })
  const page = await mountWallet()
  await pay()
  expect(settlementReads).toBe(1)
  page.unmount()
  await mountWallet()
  await pay()
  expect(useAuthStore.getState().auth.user?.quota).toBe(1500000)
  await act(async () => release())
  expect(useAuthStore.getState().auth.user?.quota).toBe(1500000)
  expect(screen.getByText(formatQuota(1500000))).toBeVisible()
  expect(notify).not.toHaveBeenCalled()
})

it('keeps the new account balance when a previous account’s payment read finishes late', async () => {
  let release!: () => void
  const oldRead = new Promise<void>((resolve) => {
    release = resolve
  })
  vi.spyOn(api, 'get').mockImplementation(async (url, config) => {
    if (url !== '/api/user/self') return walletResponse(url)
    const id = useAuthStore.getState().auth.user?.id
    if (id === 17 && config?.disableDuplicate) await oldRead
    return {
      data: {
        success: true,
        data: { id, quota: id === 17 ? 1000000 : 1500000 },
      },
    }
  })
  await mountWallet()
  await pay()
  await act(async () => {
    useAuthStore
      .getState()
      .auth.setUser({ id: 18, username: 'next', role: 1, quota: 1500000 })
  })
  await act(async () => release())
  expect(useAuthStore.getState().auth.user).toMatchObject({
    id: 18,
    quota: 1500000,
  })
  expect(screen.getByText(formatQuota(1500000))).toBeVisible()
})

it('loads the current balance during Strict Mode effect replay while the earlier read is pending', async () => {
  let release!: () => void
  const initialRead = new Promise<void>((resolve) => {
    release = resolve
  })
  let reads = 0
  vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url !== '/api/user/self') return walletResponse(url)
    const first = ++reads === 1
    if (first) await initialRead
    return {
      data: {
        success: true,
        data: { id: 17, quota: first ? 500000 : 1000000 },
      },
    }
  })
  await mountWallet(true)
  expect(screen.getByText(formatQuota(1000000))).toBeVisible()
  await act(async () => release())
  expect(screen.getByText(formatQuota(1000000))).toBeVisible()
})
