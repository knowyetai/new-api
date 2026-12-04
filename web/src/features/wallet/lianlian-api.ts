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
import { isAxiosError } from 'axios'

import { api } from '@/lib/api'
import { createServerError } from '@/lib/server-error-message'

import type { LianlianOrder, LianlianPaymentRequest } from './types'

export function getLianlianRateLimit(
  error: unknown
): { retryAt?: number } | null {
  if (!isAxiosError(error) || error.response?.status !== 429) return null
  const headers = error.response.headers
  const hint = String(headers?.['retry-after'] ?? '').trim()
  const now = Date.now()
  const serverTime = Date.parse(headers?.date ?? '')
  const delay = /^\d+$/.test(hint)
    ? Number(hint) * 1000
    : Date.parse(hint) - (Number.isFinite(serverTime) ? serverTime : now)
  const retryAt = now + delay
  return {
    retryAt: Number.isSafeInteger(retryAt) && delay > 0 ? retryAt : undefined,
  }
}

export class LianlianPaymentError extends Error {
  readonly definitive: boolean
  readonly requiresAmountChange: boolean

  constructor(
    options: { definitive?: boolean; response?: PaymentResponse } = {}
  ) {
    const response = options.response
    const reason =
      typeof response?.data === 'string'
        ? response.data
        : response?.message || ''
    const reasonKey =
      response?.message_key ||
      legacyMessageKeys.get(reason) ||
      (rejectedReasons.has(reason) ? reason : undefined)
    // This legacy API puts the actionable reason in data, not message.
    // Retain the original response in the cause chain for shared handling.
    const origin = createServerError(
      {
        ...response,
        message: reason || response?.message,
        message_key: reasonKey,
        cause: response,
      },
      'Payment request failed'
    )
    super(origin.message, { cause: origin })
    this.definitive =
      options.definitive ??
      (rejectedCodes.has(response?.code || '') ||
        rejectedReasons.has(reasonKey ?? ''))
    this.requiresAmountChange = amountRejections.has(reasonKey ?? '')
  }
}

const prefix = '/api/user/lianlian'
// Allow the provider's 15-second create timeout to resolve before recovering.
const paymentTimeout = 30_000

// Retrying this payload cannot produce a payable order.
const rejectedCodes = new Set([
  'LIANLIAN_ORDER_REJECTED',
  'LIANLIAN_REQUEST_ID_INVALID',
  'LIANLIAN_IDEMPOTENCY_KEY_MISMATCH',
  'LIANLIAN_IDEMPOTENCY_CONFLICT',
])
const amountRejections = new Set([
  'Minimum top-up amount is CNY 0.01.',
  'Payment amount is too low',
  'Payment amount is out of range.',
  'Invalid top-up amount',
  'Top-up amount cannot be less than {{min}}',
  'Top-up amount cannot exceed {{max}}',
  'Top-up quota limit exceeded',
  'Top-up quota exceeds the range the system can represent',
  'Top-up quota must be greater than 0',
])

const rejectionMessageKeys: Record<string, string> = {
  获取用户分组失败: 'Failed to get the user group',
  用户不存在: 'User does not exist',
  支付服务暂时不可用: 'Payment service is temporarily unavailable.',
  充值服务未启用:
    'Online payment is not enabled. Please contact the administrator.',
  参数错误: 'Invalid parameters',
  支付方式不存在: 'Payment method does not exist',
  缺少充值金额: 'Top-up amount is required.',
  'amount 与 amount_cents 不一致': 'The submitted top-up amounts do not match.',
  '充值金额不能小于 0.01 元': 'Minimum top-up amount is CNY 0.01.',
  支付金额过低: 'Payment amount is too low',
  支付金额超出范围: 'Payment amount is out of range.',
}

const rejectedReasons = new Set([
  ...Object.values(rejectionMessageKeys),
  ...amountRejections,
])

// A failed order lookup/write can leave creation unresolved. Translate its
// message without treating it as proof that the request can be discarded.
const legacyMessageKeys = new Map(
  Object.entries({
    ...rejectionMessageKeys,
    创建订单失败: 'Failed to create order',
    订单不存在: 'Order not found.',
    '订单已过期，请重新创建订单': 'Payment expired. Please create a new order.',
    当前订单状态不可取消:
      'This order cannot be cancelled in its current state.',
    取消订单失败: 'Failed to cancel the order.',
  })
)

interface PaymentResponse {
  message?: string
  message_key?: string
  message_params?: Record<string, unknown>
  code?: string
  data?: unknown
}

function paymentData(response: PaymentResponse): Record<string, unknown> {
  if (
    response.message !== 'success' &&
    response.code !== 'LIANLIAN_CREATE_UNKNOWN'
  ) {
    throw new LianlianPaymentError({ response })
  }
  if (!response.data || typeof response.data !== 'object') {
    throw new LianlianPaymentError()
  }
  return response.data as Record<string, unknown>
}

function paymentOrder(
  response: PaymentResponse,
  serverDate?: string
): LianlianOrder {
  const data = paymentData(response)
  if (
    typeof data.trade_no !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(data.trade_no) ||
    ![
      'create_unknown',
      'pending',
      'success',
      'failed',
      'expired',
      'cancelled',
    ].includes(String(data.status))
  ) {
    throw new LianlianPaymentError()
  }
  const order = data as unknown as LianlianOrder
  // Status responses from older servers omit expires_at (the QR TTL is 15 minutes).
  const expiresAt =
    order.expires_at ?? (order.create_time && order.create_time + 900)
  const serverTime = Date.parse(serverDate ?? '')
  const qrDeadline =
    typeof expiresAt === 'number' &&
    Number.isSafeInteger(expiresAt * 1000) &&
    Number.isFinite(serverTime)
      ? performance.now() + (expiresAt * 1000 - serverTime)
      : undefined
  return { ...order, qrDeadline }
}

export async function quoteLianlianPayment(
  amountCents: number,
  signal?: AbortSignal
): Promise<number> {
  const response = await api.post<PaymentResponse>(
    `${prefix}/amount`,
    {
      amount_cents: amountCents,
      payment_method: 'alipay',
    },
    { timeout: paymentTimeout, signal }
  )
  const data = paymentData(response.data)
  if (
    data.amount_unit !== 'CNY_CENT' ||
    typeof data.amount_cents !== 'number' ||
    !Number.isSafeInteger(data.amount_cents) ||
    data.amount_cents <= 0
  ) {
    throw new LianlianPaymentError()
  }
  return data.amount_cents
}

export async function createLianlianPayment(
  request: LianlianPaymentRequest,
  expectedUserId: number
): Promise<LianlianOrder> {
  const response = await api.post<PaymentResponse>(
    `${prefix}/pay`,
    { ...request, expected_user_id: expectedUserId },
    {
      timeout: paymentTimeout,
      expectedUserId,
    }
  )
  return paymentOrder(response.data, response.headers?.date)
}

export async function getLianlianOrder(
  tradeNo: string,
  expectedUserId: number
): Promise<LianlianOrder> {
  const response = await api.get<PaymentResponse>(
    `${prefix}/order/${encodeURIComponent(tradeNo)}`,
    { timeout: paymentTimeout, expectedUserId }
  )
  const order = paymentOrder(response.data, response.headers?.date)
  if (order.trade_no !== tradeNo) throw new LianlianPaymentError()
  return order
}

export async function cancelLianlianOrder(
  tradeNo: string,
  expectedUserId: number
): Promise<LianlianOrder> {
  const response = await api.post<PaymentResponse>(
    `${prefix}/order/${encodeURIComponent(tradeNo)}/cancel`,
    {},
    // Also allow the cancellation to finish when the document is unloading.
    {
      expectedUserId,
      adapter: 'fetch',
      fetchOptions: { keepalive: true },
      timeout: paymentTimeout,
    }
  )
  const order = paymentOrder(response.data, response.headers?.date)
  if (order.trade_no !== tradeNo || order.status !== 'cancelled') {
    throw new LianlianPaymentError()
  }
  return order
}
