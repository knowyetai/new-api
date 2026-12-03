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
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react'
import i18next from 'i18next'
import { StrictMode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { toIntlLocale } from '@/i18n/languages'
import { api } from '@/lib/api'
import { formatCNYAmount } from '@/lib/currency'

import { LianlianRecharge } from '../components/lianlian-recharge'
import type { LianlianOrder } from '../types'

let order: LianlianOrder
let refresh: ReturnType<typeof vi.fn<() => Promise<void>>>

beforeEach(async () => {
  vi.useFakeTimers()
  sessionStorage.clear()
  await i18next.changeLanguage('en')
  order = {
    trade_no: 'USR17ORDER',
    status: 'pending',
    can_pay: true,
    qr_code: 'https://example.test/scan/order',
    payable_amount_cents: 900,
    create_time: Math.floor(Date.now() / 1000),
  }
  refresh = vi.fn().mockResolvedValue(undefined)
  vi.spyOn(api, 'post').mockImplementation(async (url, data) => {
    if (url.endsWith('/amount')) {
      const requested = (data as { amount_cents: number }).amount_cents
      return {
        data: {
          message: 'success',
          data: {
            amount_cents: requested === 1000 ? 900 : requested,
            amount_unit: 'CNY_CENT',
          },
        },
      }
    }
    if (url.endsWith('/cancel')) {
      return {
        data: {
          message: 'success',
          data: { trade_no: order.trade_no, status: 'cancelled' },
        },
      }
    }
    return { data: { message: 'success', data: order } }
  })
  vi.spyOn(api, 'get').mockImplementation(async () => ({
    data: { message: 'success', data: order },
  }))
})

afterEach(async () => {
  cleanup()
  await act(() => vi.advanceTimersByTimeAsync(0))
  vi.useRealTimers()
  sessionStorage.clear()
})

async function tick(milliseconds = 300) {
  await act(() => vi.advanceTimersByTimeAsync(milliseconds))
}

function mount() {
  const result = render(
    <StrictMode>
      <LianlianRecharge userId={17} minAmountCents={1} onRefresh={refresh} />
    </StrictMode>
  )
  return result
}

it('aligns the blue Alipay controls with the amount choices and opens a QR order', async () => {
  mount()
  expect(screen.getByRole('region', { name: 'Alipay top-up' })).toHaveClass(
    'w-full',
    'max-w-lg'
  )
  const method = screen.getByRole('button', { name: 'Alipay' })
  expect(method).toHaveClass('w-full', 'h-16')
  expect(method).not.toHaveClass('max-w-60')
  expect(within(method).getByTitle('Alipay').closest('svg')).toHaveStyle({
    color: '#1677FF',
  })
  expect(screen.getByRole('button', { name: 'Pay now' })).toHaveClass(
    'w-full',
    'h-10'
  )
  expect(screen.getByRole('button', { name: 'Pay now' })).not.toHaveClass(
    'sm:w-40'
  )
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeDisabled()
  await tick()
  expect(screen.getByText(/Amount to pay:/).textContent).toContain('¥9')
  expect(screen.queryByText(/Credit/i)).not.toBeInTheDocument()
  expect(api.get).not.toHaveBeenCalled()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  const dialog = screen.getByRole('dialog', { name: 'Scan with Alipay' })
  expect(within(dialog).getByTitle('Alipay').closest('svg')).toHaveStyle({
    color: '#1677FF',
  })
  expect(within(dialog).getByTitle('Alipay').closest('svg')).toHaveClass(
    'bg-white'
  )
  expect(within(dialog).getByText('ALIPAY')).toBeVisible()
  expect(within(dialog).queryByText(order.trade_no)).not.toBeInTheDocument()
  expect(within(dialog).getAllByRole('button')).toHaveLength(1)
  expect(within(dialog).getByRole('button', { name: 'Close' })).toBeVisible()
  expect(within(dialog).getByText('¥9')).toBeVisible()
  expect(within(dialog).getByTitle('Payment QR code')).toBeInTheDocument()
  expect(api.post).toHaveBeenCalledWith('/api/user/lianlian/pay', {
    amount_cents: 1000,
    payment_method: 'alipay',
    request_id: expect.any(String),
  })
  expect(refresh).not.toHaveBeenCalled()
})

it('accepts custom cents and quotes the exact amount without fetching quota configuration', async () => {
  mount()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }))
  })
  const input = screen.getByRole('textbox', { name: 'Custom amount (CNY)' })
  expect(input).toHaveClass('w-full')
  expect(input).not.toHaveClass('max-w-xs')
  expect(input).toHaveFocus()
  await act(async () => {
    fireEvent.change(input, { target: { value: '0.01' } })
  })
  await tick()
  expect(api.post).toHaveBeenCalledWith('/api/user/lianlian/amount', {
    amount_cents: 1,
    payment_method: 'alipay',
  })
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeEnabled()
  expect(api.get).not.toHaveBeenCalled()
})

it.each(['0', '-1', '0.001', '1e2', '100000.01', 'abc'])(
  'rejects custom input %s without submitting a quote or creating an order',
  async (value) => {
    mount()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Custom' }))
    })
    const input = screen.getByRole('textbox', { name: 'Custom amount (CNY)' })
    await act(async () => {
      fireEvent.change(input, { target: { value } })
    })
    await tick()
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('button', { name: 'Pay now' })).toBeDisabled()
    expect(api.post).not.toHaveBeenCalled()
  }
)

it('ignores an older quote after another amount is selected', async () => {
  let resolveOld!: (response: unknown) => void
  vi.mocked(api.post).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveOld = resolve
      })
  )
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '¥20' }))
  })
  await tick()
  await act(async () =>
    resolveOld({
      data: {
        message: 'success',
        data: { amount_cents: 900, amount_unit: 'CNY_CENT' },
      },
    })
  )
  expect(screen.getByText(/Amount to pay:/).textContent).toContain('¥20')
})

it('disables payment on quote failure and allows an explicit retry', async () => {
  vi.mocked(api.post).mockRejectedValueOnce(new Error('offline'))
  mount()
  await tick()
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Unable to calculate payment amount'
  )
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeDisabled()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  })
  await tick()
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeEnabled()
})

it('refreshes balances and records only after the server reports successful settlement', async () => {
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  order = { ...order, status: 'success', can_pay: false, qr_code: '' }
  await tick(2500)
  expect(refresh).toHaveBeenCalledOnce()
  expect(screen.getByText('Payment received')).toBeVisible()
  expect(sessionStorage.getItem('new-api-lianlian:17')).toBeNull()
})

it('cancels a pending payment with the close button without footer actions', async () => {
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  const dialog = screen.getByRole('dialog', { name: 'Scan with Alipay' })
  expect(
    within(dialog).queryByRole('button', { name: 'Cancel Payment' })
  ).not.toBeInTheDocument()
  expect(
    within(dialog).queryByRole('button', { name: 'Check payment status' })
  ).not.toBeInTheDocument()
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
  })
  expect(api.post).toHaveBeenCalledWith(
    '/api/user/lianlian/order/USR17ORDER/cancel',
    {},
    expect.objectContaining({ fetchOptions: { keepalive: true } })
  )
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(screen.getByText('Payment cancelled')).toBeVisible()
  expect(sessionStorage.getItem('new-api-lianlian:17')).toBeNull()
})

it('automatically retries a failed status query and confirms payment without manual action', async () => {
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  vi.mocked(api.get).mockRejectedValueOnce(new Error('offline'))
  await tick(2500)
  expect(refresh).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog')).toBeVisible()
  order = { ...order, status: 'success', can_pay: false, qr_code: '' }
  await tick(5000)
  expect(screen.getByText('Payment received')).toBeVisible()
  expect(refresh).toHaveBeenCalledOnce()
  expect(sessionStorage.getItem('new-api-lianlian:17')).toBeNull()
})

it('cancels the created order when the dialog is closed before creation returns', async () => {
  mount()
  await tick()
  let resolveCreate!: (response: unknown) => void
  vi.mocked(api.post).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveCreate = resolve
      })
  )
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  })
  await act(async () =>
    resolveCreate({ data: { message: 'success', data: order } })
  )
  expect(api.post).toHaveBeenCalledWith(
    '/api/user/lianlian/order/USR17ORDER/cancel',
    {},
    expect.objectContaining({ fetchOptions: { keepalive: true } })
  )
  expect(screen.queryByTitle('Payment QR code')).not.toBeInTheDocument()
  expect(screen.getByText('Payment cancelled')).toBeVisible()
})

it('checks settlement when payment wins the race with cancellation', async () => {
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  vi.mocked(api.post).mockResolvedValueOnce({
    data: { message: 'error', data: '当前订单状态不可取消' },
  })
  order = { ...order, status: 'success' }
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  })
  expect(screen.getByText('Payment received')).toBeVisible()
  expect(refresh).toHaveBeenCalledOnce()
})

it('reuses the original request ID to cancel when closing after creation times out', async () => {
  mount()
  await tick()
  vi.mocked(api.post).mockRejectedValueOnce(new Error('offline'))
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  })
  const creates = vi
    .mocked(api.post)
    .mock.calls.filter(([url]) => url.endsWith('/pay'))
  expect(creates).toHaveLength(2)
  expect(creates[1][1]).toEqual(creates[0][1])
  expect(api.post).toHaveBeenCalledWith(
    '/api/user/lianlian/order/USR17ORDER/cancel',
    {},
    expect.any(Object)
  )
  expect(screen.queryByTitle('Payment QR code')).not.toBeInTheDocument()
  expect(screen.getByText('Payment cancelled')).toBeVisible()
})

it('keeps an uncertain order without showing a QR code or creating another order', async () => {
  mount()
  await tick()
  vi.mocked(api.post).mockResolvedValueOnce({
    data: {
      message: 'error',
      code: 'LIANLIAN_CREATE_UNKNOWN',
      data: {
        trade_no: order.trade_no,
        status: 'create_unknown',
        can_pay: false,
      },
    },
  })
  order = { trade_no: order.trade_no, status: 'create_unknown', can_pay: false }
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  await tick(2500)
  expect(screen.queryByTitle('Payment QR code')).not.toBeInTheDocument()
  expect(
    vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
  ).toHaveLength(1)
  expect(sessionStorage.getItem('new-api-lianlian:17')).toContain(
    order.trade_no
  )
})

it('hides an expired QR code while checking the authoritative order status', async () => {
  mount()
  await tick()
  order.expires_at = Date.now() / 1000 + 1
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  await tick(1000)
  expect(screen.queryByTitle('Payment QR code')).not.toBeInTheDocument()
  expect(refresh).not.toHaveBeenCalled()
  order = { ...order, status: 'success' }
  await tick(1500)
  expect(screen.getByText('Payment received')).toBeVisible()
})

it.each(['pagehide', 'unmount'])(
  'cancels a pending order on %s',
  async (event) => {
    const { unmount } = mount()
    await tick()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
    })
    if (event === 'pagehide') {
      act(() => window.dispatchEvent(new Event('pagehide')))
    } else {
      unmount()
    }
    await tick(0)
    expect(api.post).toHaveBeenCalledWith(
      '/api/user/lianlian/order/USR17ORDER/cancel',
      {},
      expect.any(Object)
    )
  }
)

it('restores an unresolved creation after navigation and cancels it using the same request', async () => {
  sessionStorage.setItem(
    'new-api-lianlian:17',
    JSON.stringify({
      amount_cents: 1000,
      payment_method: 'alipay',
      request_id: 'original-request',
      abandoned: true,
    })
  )
  mount()
  await tick(0)
  expect(api.post).toHaveBeenCalledWith('/api/user/lianlian/pay', {
    amount_cents: 1000,
    payment_method: 'alipay',
    request_id: 'original-request',
  })
  expect(api.post).toHaveBeenCalledWith(
    '/api/user/lianlian/order/USR17ORDER/cancel',
    {},
    expect.any(Object)
  )
  expect(sessionStorage.getItem('new-api-lianlian:17')).toBeNull()
})

it('discards malformed recovery data before creating a new order', async () => {
  sessionStorage.setItem('new-api-lianlian:17', '{broken')
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  expect(screen.getByTitle('Payment QR code')).toBeInTheDocument()
})

it('keeps cancellation pending after a network failure and clears it only after confirmation', async () => {
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  vi.mocked(api.post).mockRejectedValueOnce(new Error('offline'))
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  })
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeDisabled()
  expect(sessionStorage.getItem('new-api-lianlian:17')).toContain('USR17ORDER')
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Retry cancellation' }))
  })
  expect(screen.getByText('Payment cancelled')).toBeVisible()
  expect(sessionStorage.getItem('new-api-lianlian:17')).toBeNull()
})

it('changes presets with the keyboard and keeps the choices wrapped on narrow layouts', async () => {
  mount()
  const first = screen.getByRole('button', { name: '¥10' })
  expect(first.closest('[role="group"]')).toHaveClass('w-full', 'flex-wrap')
  expect(first).toHaveClass('min-w-16', 'flex-auto')
  expect(screen.getByRole('button', { name: 'Custom' })).toHaveClass(
    'min-w-16',
    'flex-auto'
  )
  await act(async () => {
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowRight' })
  })
  const second = screen.getByRole('button', { name: '¥20' })
  expect(second).toHaveFocus()
  await act(async () => {
    fireEvent.click(second)
  })
  await tick()
  expect(second).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByText(/Amount to pay:/)).toHaveTextContent('¥20')
})

it('updates CNY display for all interface languages and falls back for an invalid locale', async () => {
  mount()
  await tick()
  for (const language of [
    'zhCN',
    'zhTW',
    'en',
    'fr',
    'ru',
    'ja',
    'vi',
    'invalid_locale',
  ]) {
    i18next.addResourceBundle(
      language,
      'translation',
      { 'Amount to pay:': 'Amount to pay:' },
      true,
      true
    )
    await act(() => i18next.changeLanguage(language))
    const expected = formatCNYAmount(9, toIntlLocale(language))
    expect(screen.getByText(/Amount to pay:/).textContent).toContain(expected)
  }
})
