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
import type { AxiosAdapter } from 'axios'
import i18next from 'i18next'
import { StrictMode } from 'react'
import { toast } from 'sonner'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { toIntlLocale } from '@/i18n/languages'
import { api } from '@/lib/api'
import { formatCNYAmount } from '@/lib/currency'
import { handleServerError } from '@/lib/handle-server-error'
import { useAuthStore } from '@/stores/auth-store'

import { LianlianRecharge } from '../components/lianlian-recharge'
import type { LianlianOrder } from '../types'

let serverNow: () => number
let order: LianlianOrder
let refresh: ReturnType<typeof vi.fn<() => Promise<void>>>

beforeEach(async () => {
  vi.useFakeTimers()
  localStorage.clear()
  sessionStorage.clear()
  serverNow = () => Date.now()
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
    return {
      headers: { date: new Date(serverNow()).toUTCString() },
      data: { message: 'success', data: order },
    }
  })
  vi.spyOn(api, 'get').mockImplementation(async () => ({
    headers: { date: new Date(serverNow()).toUTCString() },
    data: { message: 'success', data: order },
  }))
})

afterEach(async () => {
  cleanup()
  await act(() => vi.advanceTimersByTimeAsync(0))
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.clear()
  sessionStorage.clear()
  for (const locale of ['en', 'zh', 'zh-TW', 'fr', 'ja', 'ru', 'vi']) {
    i18next.removeResourceBundle(locale, 'translation')
  }
})

async function tick(milliseconds = 300) {
  await act(() => vi.advanceTimersByTimeAsync(milliseconds))
}

function mount(userId = 17) {
  const result = render(
    <StrictMode>
      <LianlianRecharge
        enabled
        userId={userId}
        minAmountCents={1}
        onRefresh={refresh}
      />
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
  expect(api.post).toHaveBeenCalledWith(
    '/api/user/lianlian/pay',
    {
      expected_user_id: 17,
      amount_cents: 1000,
      payment_method: 'alipay',
      request_id: expect.any(String),
    },
    expect.objectContaining({ expectedUserId: 17, timeout: expect.any(Number) })
  )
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
  expect(api.post).toHaveBeenCalledWith(
    '/api/user/lianlian/amount',
    {
      amount_cents: 1,
      payment_method: 'alipay',
    },
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  )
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
  expect(vi.mocked(api.post).mock.calls[0][2]?.signal?.aborted).toBe(true)
})

it('disables payment on quote failure and allows an explicit retry', async () => {
  vi.mocked(api.post).mockRejectedValueOnce(new Error('offline'))
  mount()
  await tick()
  expect(screen.getByRole('alert')).toHaveTextContent('offline')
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
  expect(
    screen.getByText(
      'Payment closed. Any completed payment will still be credited.'
    )
  ).toBeVisible()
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

it('observes settlement after local cancellation and QR expiry without blocking another payment', async () => {
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  })
  await tick()
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeEnabled()
  expect(screen.getByRole('status')).toHaveTextContent(
    'Payment closed. Any completed payment will still be credited.'
  )

  order = { ...order, status: 'expired', can_pay: false, qr_code: '' }
  vi.setSystemTime(Date.now() + 16 * 60 * 1000)
  await tick(30000)
  refresh.mockClear()
  order = { ...order, status: 'success' }
  await tick(30000)
  expect(refresh).toHaveBeenCalledOnce()
  expect(screen.getByText('Payment received')).toBeVisible()
})

it('refreshes a late settlement without closing a newer payment dialog', async () => {
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  const previousOrder = { ...order, status: 'success' as const }
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  })
  await tick()
  order = {
    ...order,
    trade_no: 'USR17NEXT',
    qr_code: 'https://example.test/next',
  }
  vi.mocked(api.get).mockImplementation(async (url) => ({
    data: {
      message: 'success',
      data: url.endsWith(previousOrder.trade_no) ? previousOrder : order,
    },
  }))
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  refresh.mockClear()
  await tick(30000)
  expect(refresh).toHaveBeenCalledOnce()
  expect(screen.getByRole('dialog')).toBeVisible()
  expect(screen.getByTitle('Payment QR code')).toBeInTheDocument()
  expect(sessionStorage.getItem('new-api-lianlian:17')).toContain('USR17NEXT')
})

it('restores cancelled-order observation after navigation only for its owner', async () => {
  const first = mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  })
  first.unmount()
  await tick(0)
  vi.mocked(api.get).mockClear()
  const otherUser = mount(18)
  await tick(30000)
  expect(api.get).not.toHaveBeenCalled()
  otherUser.unmount()
  await tick(0)
  order = { ...order, status: 'success' }
  refresh.mockClear()
  mount()
  await tick(0)
  expect(refresh).toHaveBeenCalledOnce()
  expect(
    screen.getByText('Payment received for order USR17ORDER.')
  ).toBeVisible()
})

it('keeps newer cancelled orders recoverable when an old page cancellation completes late', async () => {
  const first = mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  const previousOrder = { ...order, status: 'cancelled' as const }
  let resolveCancellation!: (value: unknown) => void
  vi.mocked(api.post).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveCancellation = resolve
      })
  )
  first.unmount()
  await tick(0)
  const second = mount()
  await tick()
  order = { ...order, trade_no: 'USR17NEXT' }
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  })
  await act(async () =>
    resolveCancellation({ data: { message: 'success', data: previousOrder } })
  )
  second.unmount()
  await tick(0)
  order = { ...order, status: 'success' }
  vi.mocked(api.get).mockImplementation(async (url) => ({
    data: {
      message: 'success',
      data: url.endsWith(previousOrder.trade_no) ? previousOrder : order,
    },
  }))
  refresh.mockClear()
  mount()
  await tick(0)
  expect(refresh).toHaveBeenCalledOnce()
  expect(
    screen.getByText('Payment received for order USR17NEXT.')
  ).toBeVisible()
})

it.each(['online', 'focus', 'pageshow', 'visibilitychange'])(
  'revalidates a cancelled payment on %s without waiting for the next poll',
  async (event) => {
    mount()
    await tick()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    })
    if (event === 'pageshow') {
      await act(async () => window.dispatchEvent(new Event('pagehide')))
    }
    order = { ...order, status: 'success' }
    refresh.mockClear()
    await act(async () => {
      const target = event === 'visibilitychange' ? document : window
      target.dispatchEvent(new Event(event))
    })
    expect(refresh).toHaveBeenCalled()
    expect(screen.getByText('Payment received')).toBeVisible()
  }
)

it('keeps observing after the callback window when the final status check fails', async () => {
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  })
  refresh.mockClear()
  vi.setSystemTime(Date.now() + 75 * 60 * 1000)
  vi.mocked(api.get).mockRejectedValueOnce(new Error('offline'))
  await tick(30000)
  expect(refresh).not.toHaveBeenCalled()
  order = { ...order, status: 'success' }
  await tick(30000)
  expect(refresh).toHaveBeenCalledOnce()
  expect(screen.getByText('Payment received')).toBeVisible()
  vi.mocked(api.get).mockClear()
  await tick(30000)
  expect(api.get).not.toHaveBeenCalled()
})

it('automatically recovers uncertain creation inside the open dialog using the same request', async () => {
  mount()
  await tick()
  vi.mocked(api.post)
    .mockRejectedValueOnce(new Error('offline'))
    .mockRejectedValueOnce(new Error('offline'))
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  await tick(2500)
  expect(screen.queryByTitle('Payment QR code')).not.toBeInTheDocument()
  await tick(5000)
  const requests = vi
    .mocked(api.post)
    .mock.calls.filter(([url]) => url.endsWith('/pay'))
  expect(requests).toHaveLength(3)
  expect(requests[1][1]).toEqual(requests[0][1])
  expect(requests[2][1]).toEqual(requests[0][1])
  expect(screen.getByTitle('Payment QR code')).toBeInTheDocument()
  expect(
    within(screen.getByRole('dialog')).getAllByRole('button')
  ).toHaveLength(1)
})

it('does not duplicate an in-flight recovery when connectivity returns', async () => {
  mount()
  await tick()
  vi.mocked(api.post).mockRejectedValueOnce(new Error('offline'))
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  let resolveRecovery!: (value: unknown) => void
  vi.mocked(api.post).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveRecovery = resolve
      })
  )
  await tick(2500)
  await act(async () => {
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('focus'))
  })
  expect(
    vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
  ).toHaveLength(2)
  await act(async () =>
    resolveRecovery({
      headers: { date: new Date(serverNow()).toUTCString() },
      data: { message: 'success', data: order },
    })
  )
  expect(screen.getByTitle('Payment QR code')).toBeInTheDocument()
})

it('creates a recoverable payment when crypto.randomUUID is unavailable', async () => {
  vi.stubGlobal('crypto', {
    getRandomValues: crypto.getRandomValues.bind(crypto),
  })
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  expect(screen.getByTitle('Payment QR code')).toBeInTheDocument()
  expect(api.post).toHaveBeenCalledWith(
    '/api/user/lianlian/pay',
    {
      expected_user_id: 17,
      amount_cents: 1000,
      payment_method: 'alipay',
      request_id: expect.stringMatching(/^[!-~]{1,64}$/),
    },
    expect.any(Object)
  )
})

it('shows a recoverable error without creating an order when secure random generation is unavailable', async () => {
  vi.stubGlobal('crypto', {})
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  expect(screen.getByRole('status')).toHaveTextContent(
    'Secure payment setup is unavailable in this browser. Please try another browser.'
  )
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeEnabled()
  expect(
    vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
  ).toHaveLength(0)
  expect(sessionStorage.getItem('new-api-lianlian:17')).toBeNull()
})

it('shows the server amount rejection and requires a changed amount instead of retrying the same quote', async () => {
  vi.mocked(api.post).mockResolvedValueOnce({
    data: { message: 'error', data: '支付金额过低' },
  })
  mount()
  await tick()
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Payment amount is too low'
  )
  expect(
    screen.queryByRole('button', { name: 'Retry' })
  ).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeDisabled()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '¥20' }))
  })
  await tick()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeEnabled()
})

it('preserves a definitive creation error without automatically resubmitting it', async () => {
  mount()
  await tick()
  vi.mocked(api.post).mockResolvedValueOnce({
    data: { message: 'error', data: '支付金额过低' },
  })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  await tick(30000)
  expect(screen.getByRole('status')).toHaveTextContent(
    'Payment amount is too low'
  )
  expect(
    vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
  ).toHaveLength(1)
})

it.each([
  {
    code: 'LIANLIAN_IDEMPOTENCY_CONFLICT',
    data: 'request_id 已用于不同的充值订单',
    expected: 'This request ID was already used for a different top-up order.',
  },
  {
    code: 'LIANLIAN_REQUEST_ID_INVALID',
    expected: 'The payment request ID is invalid.',
  },
  {
    code: 'LIANLIAN_IDEMPOTENCY_KEY_MISMATCH',
    expected: 'The idempotency key does not match the payment request ID.',
  },
  { data: 'Top-up quota limit exceeded' },
  {
    message_key: 'Top-up quota limit exceeded',
    data: 'Top-up quota limit exceeded',
  },
  {
    message_key: 'Top-up quota exceeds the range the system can represent',
  },
  { message_key: 'Top-up quota must be greater than 0' },
  {
    message_key: 'Top-up amount cannot exceed {{max}}',
    message_params: { max: 100 },
    data: 'Top-up amount cannot exceed 100',
  },
])(
  'releases amount controls and recovery after a definitive payment rejection: %j',
  async ({ expected, ...response }) => {
    const view = mount()
    await tick()
    vi.mocked(api.post).mockResolvedValueOnce({
      data: { message: 'error', ...response },
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
    })

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '¥20' })).toBeEnabled()
    expect(screen.getByRole('status').textContent).toBe(
      expected ?? response.data ?? response.message_key
    )
    expect(sessionStorage.getItem('new-api-lianlian:17')).toBeNull()

    view.unmount()
    await tick(0)
    mount()
    await tick(30000)
    expect(screen.getByRole('button', { name: 'Pay now' })).toBeEnabled()
    expect(
      vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
    ).toHaveLength(1)
    expect(
      vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/cancel'))
    ).toHaveLength(0)
  }
)

it('translates the provider rejection in the toast and follows language changes in the status', async () => {
  const translations = [
    ['en', 'LianLian rejected the payment order.'],
    ['zh', '连连拒绝创建支付订单。'],
    ['zh-TW', '連連拒絕建立付款訂單。'],
    ['fr', 'LianLian a refusé de créer la commande de paiement.'],
    ['ja', 'LianLianが支払い注文の作成を拒否しました。'],
    ['ru', 'LianLian отклонил создание платёжного заказа.'],
    ['vi', 'LianLian từ chối tạo đơn thanh toán.'],
  ]
  for (const [locale] of translations) {
    const resource = await import(`../../../i18n/locales/${locale}.json`)
    i18next.addResourceBundle(locale, 'translation', resource.translation)
  }
  const notify = vi.spyOn(toast, 'error')
  mount()
  await tick()
  vi.mocked(api.post).mockResolvedValueOnce({
    data: {
      message: 'error',
      code: 'LIANLIAN_ORDER_REJECTED',
      data: '连连拒绝创建订单',
    },
  })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  expect(notify).toHaveBeenCalledExactlyOnceWith(translations[0][1])
  for (const [locale, message] of translations) {
    await act(() => i18next.changeLanguage(locale))
    expect(screen.getByRole('status')).toHaveTextContent(message)
  }
})

it('preserves an unrecognized server reason and reports the same failure only once', async () => {
  const response = {
    message: 'error',
    data: 'The payment provider is undergoing maintenance.',
  }
  const notify = vi.spyOn(toast, 'error')
  vi.mocked(api.post).mockResolvedValueOnce({ data: response })
  mount()
  await tick()
  expect(screen.getByRole('alert')).toHaveTextContent(response.data)
  handleServerError(response)
  expect(notify).toHaveBeenCalledExactlyOnceWith(response.data)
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
  expect(
    screen.getByText(
      'Payment closed. Any completed payment will still be credited.'
    )
  ).toBeVisible()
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
  expect(creates[0][2]?.timeout).toBeGreaterThan(0)
  expect(creates).toHaveLength(2)
  expect(creates[1][1]).toEqual(creates[0][1])
  expect(api.post).toHaveBeenCalledWith(
    '/api/user/lianlian/order/USR17ORDER/cancel',
    {},
    expect.any(Object)
  )
  expect(screen.queryByTitle('Payment QR code')).not.toBeInTheDocument()
  expect(
    screen.getByText(
      'Payment closed. Any completed payment will still be credited.'
    )
  ).toBeVisible()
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
  order.expires_at = Math.floor(Date.now() / 1000) + 1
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

it.each(['pagehide', 'unmount'])(
  'cancels immediately on %s while a status read is unresolved, even if it later fails',
  async (event) => {
    const view = mount()
    await tick()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
    })
    let rejectRead!: (error: Error) => void
    vi.mocked(api.get).mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRead = reject
        })
    )
    await tick(2500)
    expect(vi.mocked(api.get).mock.lastCall?.[1]?.timeout).toBeGreaterThan(0)
    if (event === 'pagehide') {
      act(() => window.dispatchEvent(new Event('pagehide')))
    } else {
      view.unmount()
    }
    await tick(0)

    expect(api.post).toHaveBeenCalledWith(
      '/api/user/lianlian/order/USR17ORDER/cancel',
      {},
      expect.objectContaining({ fetchOptions: { keepalive: true } })
    )
    expect(vi.mocked(api.post).mock.lastCall?.[2]?.timeout).toBeGreaterThan(0)
    await act(async () => rejectRead(new Error('aborted status read')))
    expect(sessionStorage.getItem('new-api-lianlian:17')).toBeNull()
    expect(
      localStorage.getItem('new-api-lianlian-observations:v1:17:USR17ORDER')
    ).toContain('USR17ORDER')
  }
)

it('ignores a superseded status read without duplicating an outstanding cancellation', async () => {
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  let resolveRead!: (response: unknown) => void
  let resolveCancel!: (response: unknown) => void
  vi.mocked(api.get).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveRead = resolve
      })
  )
  await tick(2500)
  vi.mocked(api.post).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveCancel = resolve
      })
  )
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  })
  expect(api.post).toHaveBeenCalledWith(
    '/api/user/lianlian/order/USR17ORDER/cancel',
    {},
    expect.any(Object)
  )
  await act(async () =>
    resolveRead({ data: { message: 'success', data: order } })
  )
  await act(async () => window.dispatchEvent(new Event('pagehide')))
  expect(
    vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/cancel'))
  ).toHaveLength(1)
  await act(async () =>
    resolveCancel({
      data: { message: 'success', data: { ...order, status: 'cancelled' } },
    })
  )
  expect(sessionStorage.getItem('new-api-lianlian:17')).toBeNull()
})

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
  expect(api.post).toHaveBeenCalledWith(
    '/api/user/lianlian/pay',
    {
      expected_user_id: 17,
      amount_cents: 1000,
      payment_method: 'alipay',
      request_id: 'original-request',
    },
    expect.any(Object)
  )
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
  expect(
    screen.getByText(
      'Payment closed. Any completed payment will still be credited.'
    )
  ).toBeVisible()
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

it('keeps checkout enabled after equivalent custom and preset edits', async () => {
  mount()
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }))
  )
  const input = screen.getByRole('textbox')
  await act(async () => fireEvent.change(input, { target: { value: '10.1' } }))
  await tick()
  await act(async () => fireEvent.change(input, { target: { value: '10.10' } }))
  await tick()
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeEnabled()
  await act(async () => fireEvent.change(input, { target: { value: '10' } }))
  await tick()
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: '¥10' }))
  )
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeEnabled()
})

it('accepts the current locale decimal separator but rejects grouping and excess precision', async () => {
  mount()
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }))
  )
  const input = screen.getByRole('textbox')
  for (const language of [
    'fr',
    'ru',
    'vi',
    'en',
    'ja',
    'zhCN',
    'zhTW',
    'invalid_locale',
  ]) {
    i18next.addResourceBundle(language, 'translation', { Custom: 'Custom' })
    await act(() => i18next.changeLanguage(language))
    const formatter = new Intl.NumberFormat(toIntlLocale(language))
    const decimal =
      formatter.formatToParts(0.5).find((part) => part.type === 'decimal')
        ?.value ?? '.'
    for (const value of [formatter.format(1234.5), `0${decimal}001`]) {
      await act(async () => fireEvent.change(input, { target: { value } }))
      expect(input).toHaveAttribute('aria-invalid', 'true')
    }
    await act(async () =>
      fireEvent.change(input, { target: { value: `0${decimal}50` } })
    )
    await tick()
    expect(screen.getByRole('button', { name: 'Pay now' })).toBeEnabled()
    expect(api.post).toHaveBeenCalledWith(
      '/api/user/lianlian/amount',
      {
        amount_cents: 50,
        payment_method: 'alipay',
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    )
  }
})

it.each([true, false])(
  'preserves a live order on tab duplication and departure (trade number known: %s)',
  async (known) => {
    sessionStorage.setItem(
      'new-api-lianlian:17',
      JSON.stringify({
        amount_cents: 1000,
        payment_method: 'alipay',
        request_id: 'original',
        trade_no: known ? order.trade_no : undefined,
      })
    )
    const view = mount()
    await tick(2500)
    if (known) {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Close' }))
      })
    }
    view.unmount()
    await tick(0)
    expect(
      vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/cancel'))
    ).toHaveLength(0)
    if (known) {
      expect(
        vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
      ).toHaveLength(0)
    }
  }
)

it('retries a failed wallet read after confirmed payment across reload without replaying payment', async () => {
  const view = mount()
  await tick()
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  )
  refresh.mockRejectedValueOnce(new Error('wallet unavailable'))
  order = { ...order, status: 'success' }
  await tick(2500)
  await tick()
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeEnabled()
  view.unmount()
  await tick(0)
  mount()
  await tick(30000)
  expect(refresh).toHaveBeenCalledTimes(2)
  expect(
    vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
  ).toHaveLength(1)
  expect(
    localStorage.getItem('new-api-lianlian-observations:v1:17:USR17ORDER')
  ).toBeNull()
})

it('counts down a payable QR using server time on a device with a fast clock', async () => {
  const received = Date.now()
  serverNow = () => received
  order.expires_at = Math.floor(received / 1000) + 2
  vi.setSystemTime(received + 15 * 60_000)
  mount()
  await tick()
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  )
  expect(screen.getByTitle('Payment QR code')).toBeInTheDocument()
  vi.setSystemTime(received - 15 * 60_000)
  await tick(2000)
  expect(screen.queryByTitle('Payment QR code')).not.toBeInTheDocument()
})

it('releases a first attempt rejected by the rate limiter without replaying payment', async () => {
  mount()
  await tick()
  vi.mocked(api.post).mockRejectedValueOnce({
    isAxiosError: true,
    response: { status: 429, headers: { 'retry-after': '60' } },
  })
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  )
  expect(screen.getByRole('status')).toHaveTextContent('Too many requests')
  expect(screen.getByRole('button', { name: '¥20' })).toBeEnabled()
  expect(sessionStorage.getItem('new-api-lianlian:17')).toBeNull()
  await tick(61000)
  expect(
    vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
  ).toHaveLength(1)
})

it.each([
  { 'retry-after': '60' },
  {
    date: 'Mon, 01 Jan 2024 00:00:00 GMT',
    'retry-after': 'Mon, 01 Jan 2024 00:01:00 GMT',
  },
])(
  'honors Retry-After %j when closing and restoring an uncertain payment',
  async (headers) => {
    const view = mount()
    await tick()
    vi.mocked(api.post)
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockRejectedValueOnce({
        isAxiosError: true,
        response: { status: 429, headers },
      })
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
    )
    await tick(2500)
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    )
    view.unmount()
    await tick(0)
    mount()
    await act(async () => window.dispatchEvent(new Event('online')))
    await tick(59999)
    const payments = () =>
      vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
    expect(payments()).toHaveLength(2)
    await tick(1)
    expect(payments()).toHaveLength(3)
    expect(payments()[2][1]).toEqual(payments()[0][1])
    expect(screen.getByRole('status')).toHaveTextContent('Payment closed.')
  }
)

it('offers Retry after a stalled quote reaches its request timeout', async () => {
  vi.mocked(api.post).mockImplementationOnce(
    (_url, _data, config) =>
      new Promise((_resolve, reject) => {
        if (config?.timeout) {
          setTimeout(() => reject(new Error('quote timed out')), config.timeout)
        }
      })
  )
  mount()
  await tick(30300)
  expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  )
  await tick()
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeEnabled()
})

it('translates a group lookup failure and lets the user retry the quote', async () => {
  vi.mocked(api.post).mockResolvedValueOnce({
    data: { message: 'error', data: '获取用户分组失败' },
  })
  mount()
  await tick()
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Failed to get the user group'
  )
  expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
})

it('keeps the order controls available when the provider QR payload exceeds encoding capacity', async () => {
  order.qr_code = 'x'.repeat(4000)
  mount()
  await tick()
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  )
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Unable to display the payment QR code.'
  )
  expect(screen.queryByTitle('Payment QR code')).not.toBeInTheDocument()
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  )
  expect(screen.getByRole('status')).toHaveTextContent('Payment closed.')
})

it('hides the QR when its validity cannot be confirmed without a server clock', async () => {
  mount()
  await tick()
  vi.mocked(api.post).mockResolvedValueOnce({
    data: { message: 'success', data: order },
  })
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  )
  expect(screen.queryByTitle('Payment QR code')).not.toBeInTheDocument()
  await tick(2500)
  expect(screen.getByTitle('Payment QR code').closest('svg')).toBeVisible()
})

it('preserves the confirmed QR deadline across a status response without Date', async () => {
  order.expires_at = Math.floor(serverNow() / 1000) + 4
  mount()
  await tick()
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  )
  vi.mocked(api.get).mockResolvedValue({
    data: { message: 'success', data: order },
  })
  await tick(2500)
  expect(screen.getByTitle('Payment QR code').closest('svg')).toBeVisible()
  await tick(1500)
  expect(screen.queryByTitle('Payment QR code')).not.toBeInTheDocument()
})

it('recovers the abandoned create request in a new tab after its response is lost', async () => {
  const first = mount()
  await tick()
  vi.mocked(api.post).mockImplementationOnce(() => new Promise(() => {}))
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  )
  const original = vi.mocked(api.post).mock.lastCall?.[1]
  act(() => window.dispatchEvent(new Event('pagehide')))
  first.unmount()
  await tick(0)
  sessionStorage.clear()
  vi.mocked(api.post).mockClear()
  const other = mount(18)
  await tick(0)
  expect(api.post).not.toHaveBeenCalled()
  other.unmount()
  await tick(0)
  mount()
  await tick(0)
  expect(api.post).toHaveBeenCalledWith(
    '/api/user/lianlian/pay',
    original,
    expect.anything()
  )
  expect(api.post).toHaveBeenCalledWith(
    '/api/user/lianlian/order/USR17ORDER/cancel',
    {},
    expect.anything()
  )
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it.each(['pending', 'success'])(
  'respects the cancellation deadline across manual retry, focus and remount while status is %s',
  async (status) => {
    const view = mount()
    await tick()
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
    )
    vi.mocked(api.post).mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 429, headers: { 'retry-after': '1200' } },
    })
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    )
    await act(async () =>
      fireEvent.click(
        screen.getByRole('button', { name: 'Retry cancellation' })
      )
    )
    const cancels = () =>
      vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/cancel'))
    expect(cancels()).toHaveLength(1)
    view.unmount()
    await tick(0)
    mount()
    await tick(2500)
    if (status === 'success') order = { ...order, status }
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(cancels()).toHaveLength(1)
    if (status === 'success') {
      expect(screen.getByText('Payment received')).toBeVisible()
    } else {
      vi.setSystemTime(Date.now() + 1200000)
      await act(async () => window.dispatchEvent(new Event('focus')))
      expect(cancels()).toHaveLength(2)
    }
  }
)

it('keeps a newer rejection visible when an older closed order settles', async () => {
  mount()
  await tick()
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  )
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  )
  await tick()
  vi.mocked(api.post).mockResolvedValueOnce({
    data: { message: 'error', data: '支付金额过低' },
  })
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  )
  order = { ...order, status: 'success' }
  await tick(30000)
  expect(screen.getByText('Payment amount is too low')).toBeVisible()
  expect(
    screen.getByText('Payment received for order USR17ORDER.')
  ).toBeVisible()
})

it('keeps the expired QR hidden when a delayed pending response predates expiry', async () => {
  const generated = Date.now()
  serverNow = () => generated
  order.expires_at = Math.floor(generated / 1000) + 2
  mount()
  await tick()
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  )
  await tick(2000)
  expect(screen.queryByTitle('Payment QR code')).not.toBeInTheDocument()
  await tick(500)
  expect(screen.queryByTitle('Payment QR code')).not.toBeInTheDocument()
})

it('preserves the original request if the account switches before dispatch and resumes it for its owner', async () => {
  const auth = useAuthStore.getState().auth
  const payer = { id: 17, username: 'payer', role: 1 }
  auth.setUser(payer)
  mount()
  await tick()
  vi.mocked(api.post).mockRestore()
  const originalAdapter = api.defaults.adapter
  const adapter = vi.fn<AxiosAdapter>(async (config) => ({
    config,
    status: 200,
    statusText: 'OK',
    headers: {},
    data: { message: 'success', data: { ...order, status: 'success' } },
  }))
  api.defaults.adapter = adapter
  try {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
      auth.setUser({ id: 18, username: 'other', role: 1 })
    })
    const saved = JSON.parse(
      sessionStorage.getItem('new-api-lianlian:17') ?? 'null'
    )
    expect(saved).toMatchObject({
      request_id: expect.any(String),
      amount_cents: 1000,
    })
    expect(adapter).not.toHaveBeenCalled()
    await tick(2500)
    expect(adapter).not.toHaveBeenCalled()
    auth.setUser(payer)
    await act(async () => window.dispatchEvent(new Event('online')))
    expect(adapter).toHaveBeenCalledOnce()
    expect(JSON.parse(adapter.mock.calls[0][0].data)).toMatchObject({
      request_id: saved.request_id,
      expected_user_id: 17,
    })
    expect(screen.getByText('Payment received')).toBeVisible()
  } finally {
    api.defaults.adapter = originalAdapter
    auth.reset()
  }
})
