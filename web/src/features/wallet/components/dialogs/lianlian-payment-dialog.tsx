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
import { QRCodeSVG } from 'qrcode.react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import { toIntlLocale } from '@/i18n/languages'
import { formatCNYAmount } from '@/lib/currency'

import type { LianlianPaymentState } from '../../lib/lianlian-payment'

interface Props {
  state: LianlianPaymentState
  message: string
  onCancel: () => Promise<void>
  onRetry: () => Promise<void>
}

export function LianlianPaymentDialog(props: Props) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const [now, setNow] = useState(() => Date.now() / 1000)
  useEffect(() => {
    if (!props.state.open) return
    const timer = setInterval(() => setNow(Date.now() / 1000), 1000)
    return () => clearInterval(timer)
  }, [props.state.open])

  const order = props.state.order
  const seconds = Math.max(0, Math.ceil((order?.expires_at || 0) - now))
  const canPay =
    order?.status === 'pending' &&
    order.can_pay === true &&
    typeof order.qr_code === 'string' &&
    order.qr_code.trim() !== '' &&
    Number.isSafeInteger(order.payable_amount_cents) &&
    (order.payable_amount_cents || 0) > 0 &&
    seconds > 0

  return (
    <Dialog
      open={props.state.open}
      onOpenChange={(open) => {
        if (!open) void props.onCancel()
      }}
      title={t('Scan with Alipay')}
      description={t(
        'Use Alipay to scan the QR code and complete your payment.'
      )}
      contentClassName='sm:max-w-md'
      bodyClassName='flex flex-col items-center gap-4 text-center'
      footer={
        <>
          <Button variant='outline' onClick={() => void props.onCancel()}>
            {t('Cancel Payment')}
          </Button>
          <Button
            disabled={props.state.busy}
            onClick={() => void props.onRetry()}
          >
            {t('Check payment status')}
          </Button>
        </>
      }
    >
      {canPay && (
        <>
          <p className='text-2xl font-semibold'>
            {formatCNYAmount((order.payable_amount_cents ?? 0) / 100, locale)}
          </p>
          <div className='rounded-lg bg-white p-4'>
            <QRCodeSVG
              value={order.qr_code ?? ''}
              size={220}
              marginSize={2}
              title={t('Payment QR code')}
              className='h-auto max-w-full'
            />
          </div>
          <p className='text-muted-foreground text-sm'>
            {t('QR code expires in {{time}}', {
              time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`,
            })}
          </p>
        </>
      )}
      <p role='status' aria-live='polite' className='text-sm'>
        {order?.status === 'pending' && seconds === 0
          ? t('QR code expired. Confirming payment status...')
          : props.message}
      </p>
      {order && (
        <div className='flex max-w-full items-center gap-2'>
          <code className='min-w-0 text-xs break-all'>{order.trade_no}</code>
          <CopyButton value={order.trade_no} tooltip={t('Copy order number')} />
        </div>
      )}
    </Dialog>
  )
}
