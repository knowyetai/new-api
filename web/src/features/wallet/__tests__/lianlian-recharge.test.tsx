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
  useAuthStore.getState().auth.setUser({ id: 17, username: 'payer', role: 1 })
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
  useAuthStore.getState().auth.reset()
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
    fireEvent.click(
      screen.getByRole('button', { name: 'Pay now', hidden: true })
    )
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
      amount_cents: 1000,
      payment_method: 'alipay',
      request_id: expect.any(String),
    },
    expect.objectContaining({ expectedUserId: 17, timeout: expect.any(Number) })
  )
  expect(refresh).not.toHaveBeenCalled()
  expect(
    vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
  ).toHaveLength(1)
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

it('keeps the success dialog open and stops polling after the server confirms settlement', async () => {
  mount()
  await tick()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  order = { ...order, status: 'success', can_pay: false, qr_code: '' }
  await tick(2500)
  expect(refresh).toHaveBeenCalledOnce()
  const dialog = screen.getByRole('dialog', { name: 'Alipay payment' })
  expect(dialog).toBeVisible()
  expect(dialog).toHaveAccessibleDescription(
    'Payment successful. Click OK to view your order history.'
  )
  expect(within(dialog).getByRole('button', { name: 'OK' })).toBeEnabled()
  expect(screen.queryByTitle('Payment QR code')).not.toBeInTheDocument()
  const queries = vi.mocked(api.get).mock.calls.length
  await tick(5000)
  expect(dialog).toBeVisible()
  expect(api.get).toHaveBeenCalledTimes(queries)
  expect(sessionStorage.getItem('new-api-lianlian-pending:v1:17')).toBeNull()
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
  expect(screen.getByRole('dialog', { name: 'Alipay payment' })).toBeVisible()
  expect(refresh).toHaveBeenCalledOnce()
  expect(sessionStorage.getItem('new-api-lianlian-pending:v1:17')).toBeNull()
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
  expect(sessionStorage.getItem('new-api-lianlian-pending:v1:17')).toBeNull()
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
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  await tick()
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeEnabled()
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

it.each(['close', 'unmount', 'pagehide'])(
  'stops monitoring on %s without cancelling or recovering the order',
  async (departure) => {
    const page = mount()
    await tick()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
    })
    let releaseStatus!: (value: unknown) => void
    vi.mocked(api.get).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseStatus = resolve
        })
    )
    await tick(2500)
    if (departure === 'close') {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Close' }))
      })
    } else if (departure === 'pagehide') {
      await act(async () => window.dispatchEvent(new Event('pagehide')))
    } else {
      page.unmount()
    }
    vi.mocked(api.get).mockClear()
    await act(async () =>
      releaseStatus({
        data: { message: 'success', data: { ...order, status: 'success' } },
      })
    )
    await tick(60000)
    expect(api.get).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(
      vi.mocked(api.post).mock.calls.some(([url]) => url.endsWith('/cancel'))
    ).toBe(false)
    if (departure !== 'unmount') page.unmount()
    mount()
    await tick()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(api.get).not.toHaveBeenCalled()
    expect(
      vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
    ).toHaveLength(1)
  }
)

it('retries an uncertain creation only on request and keeps the same idempotency key', async () => {
  mount()
  await tick()
  vi.mocked(api.post).mockRejectedValueOnce(new Error('offline'))
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  const first = vi
    .mocked(api.post)
    .mock.calls.find(([url]) => url.endsWith('/pay'))?.[1]
  await tick(60000)
  expect(
    vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
  ).toHaveLength(1)
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  })
  const requests = vi
    .mocked(api.post)
    .mock.calls.filter(([url]) => url.endsWith('/pay'))
  expect(requests).toHaveLength(2)
  expect(requests[1][1]).toEqual(first)
  expect(screen.getByTitle('Payment QR code')).toBeInTheDocument()
})

it('retains only an uncertain request for manual retry after remount without automatically submitting it', async () => {
  const page = mount()
  await tick()
  let release!: (value: unknown) => void
  vi.mocked(api.post).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve
      })
  )
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
  })
  const first = vi
    .mocked(api.post)
    .mock.calls.find(([url]) => url.endsWith('/pay'))
  page.unmount()
  expect(first?.[2]?.signal?.aborted).toBe(true)
  await act(async () => release({ data: { message: 'success', data: order } }))
  mount()
  await tick(60000)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(api.get).not.toHaveBeenCalled()
  expect(
    vi.mocked(api.post).mock.calls.filter(([url]) => url.endsWith('/pay'))
  ).toHaveLength(1)
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  })
  const requests = vi
    .mocked(api.post)
    .mock.calls.filter(([url]) => url.endsWith('/pay'))
  expect(requests).toHaveLength(2)
  expect(requests[1][1]).toEqual(first?.[1])
  expect(screen.getByTitle('Payment QR code')).toBeInTheDocument()
})

it('does not resume old cross-page cancellation or settlement records when mounting', async () => {
  const saved = JSON.stringify({
    request_id: 'old',
    amount_cents: 1000,
    payment_method: 'alipay',
    trade_no: 'OLD',
    abandoned: true,
  })
  sessionStorage.setItem('new-api-lianlian:17', saved)
  localStorage.setItem('new-api-lianlian-abandoned:v1:17:old', saved)
  localStorage.setItem(
    'new-api-lianlian-observations:v1:17:OLD',
    JSON.stringify({
      trade_no: 'OLD',
      until: Date.now() + 60000,
      settled: true,
    })
  )
  mount()
  await tick(60000)
  expect(api.get).not.toHaveBeenCalled()
  expect(
    vi.mocked(api.post).mock.calls.every(([url]) => url.endsWith('/amount'))
  ).toBe(true)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Pay now' })).toBeEnabled()
})

it('does not dispatch checkout if the account changes before credentials are selected', async () => {
  mount()
  await tick()
  vi.mocked(api.post).mockRestore()
  const original = api.defaults.adapter
  const adapter = vi.fn<AxiosAdapter>(async (config) => ({
    config,
    status: 200,
    statusText: 'OK',
    headers: {},
    data: { message: 'success', data: order },
  }))
  api.defaults.adapter = adapter
  try {
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Pay now' }))
      useAuthStore
        .getState()
        .auth.setUser({ id: 18, username: 'other', role: 1 })
    })
    expect(adapter).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  } finally {
    api.defaults.adapter = original
  }
})
