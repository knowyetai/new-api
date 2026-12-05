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
import { CatchBoundary } from '@tanstack/react-router'
import { QRCodeSVG } from 'qrcode.react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import { toIntlLocale } from '@/i18n/languages'
import { formatCNYAmount } from '@/lib/currency'

import { PAYMENT_TYPES } from '../../constants'
import type { LianlianPaymentState } from '../../lib/lianlian-payment'
import { getPaymentIcon } from '../../lib/ui'

interface Props {
  state: LianlianPaymentState
  message: string
  onClose: () => void
  onRetry: () => Promise<void>
  onConfirm: () => void
}

function PaymentQrError() {
  const { t } = useTranslation()
  return <p role='alert'>{t('Unable to display the payment QR code.')}</p>
}

export function LianlianPaymentDialog(props: Props) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    if (!props.state.open || props.state.order?.qrDeadline === undefined) return
    setNow(performance.now())
    const timer = setInterval(() => setNow(performance.now()), 1000)
    return () => clearInterval(timer)
  }, [props.state.open, props.state.order?.qrDeadline])

  const order = props.state.order
  const seconds =
    order?.qrDeadline === undefined
      ? undefined
      : Math.max(0, Math.ceil((order.qrDeadline - now) / 1000))
  const canPay =
    order?.status === 'pending' &&
    order.can_pay === true &&
    typeof order.qr_code === 'string' &&
    order.qr_code.trim() !== '' &&
    Number.isSafeInteger(order.payable_amount_cents) &&
    (order.payable_amount_cents || 0) > 0 &&
    seconds !== undefined &&
    seconds > 0

  if (props.state.message === 'success') {
    return (
      <Dialog
        open={props.state.open}
        onOpenChange={(open) => {
          if (!open) props.onClose()
        }}
        title={t('Alipay payment')}
        description={t(
          'Payment successful. Click OK to view your order history.'
        )}
        contentClassName='sm:max-w-md'
        footer={<Button onClick={props.onConfirm}>{t('OK')}</Button>}
      >
        {!!props.state.error && (
          <div className='space-y-3'>
            <p role='status' aria-live='polite' className='text-sm'>
              {props.message}
            </p>
            <Button
              variant='outline'
              disabled={props.state.busy}
              onClick={() => void props.onRetry()}
            >
              {t('Retry')}
            </Button>
          </div>
        )}
      </Dialog>
    )
  }

  return (
    <Dialog
      open={props.state.open}
      onOpenChange={(open) => {
        if (!open) props.onClose()
      }}
      title={
        <>
          <span className='sr-only'>{t('Scan with Alipay')}</span>
          <span aria-hidden='true' className='inline-flex items-center gap-2'>
            {getPaymentIcon(
              PAYMENT_TYPES.ALIPAY,
              'size-10 shrink-0 rounded-md bg-white'
            )}
            <span className='flex flex-col gap-1 text-left'>
              <span className='text-xl leading-none font-semibold'>
                {t('Alipay')}
              </span>
              <span className='text-[10px] leading-none font-medium tracking-[0.25em]'>
                ALIPAY
              </span>
            </span>
          </span>
        </>
      }
      description={t(
        'Use Alipay to scan the QR code and complete your payment.'
      )}
      contentClassName='sm:max-w-md'
      headerClassName='items-center text-center'
      titleClassName='flex justify-center'
      bodyClassName='flex flex-col items-center gap-4 text-center'
    >
      {canPay && (
        <>
          <p className='text-2xl font-semibold'>
            {formatCNYAmount((order.payable_amount_cents ?? 0) / 100, locale)}
          </p>
          <CatchBoundary
            getResetKey={() => order.qr_code ?? ''}
            errorComponent={PaymentQrError}
          >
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
          </CatchBoundary>
        </>
      )}
      <p role='status' aria-live='polite' className='text-sm'>
        {order?.status === 'pending' && seconds === 0
          ? t('QR code expired. Confirming payment status...')
          : props.message}
      </p>
      {props.state.message === 'retry' && (
        <Button
          disabled={props.state.busy}
          onClick={() => void props.onRetry()}
        >
          {t('Retry')}
        </Button>
      )}
    </Dialog>
  )
}
