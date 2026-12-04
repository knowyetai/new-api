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
import { zodResolver } from '@hookform/resolvers/zod'
import { useEffect, useEffectEvent, useId, useMemo, useState } from 'react'
import { useForm, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { toIntlLocale } from '@/i18n/languages'
import { formatCNYAmount } from '@/lib/currency'
import { handleServerError } from '@/lib/handle-server-error'
import { getServerErrorMessage } from '@/lib/server-error-message'

import { PAYMENT_TYPES } from '../constants'
import { useLianlianPayment } from '../hooks/use-lianlian-payment'
import { LianlianPaymentError, quoteLianlianPayment } from '../lianlian-api'
import {
  type LianlianPaymentState,
  type LianlianRefresh,
  lianlianAmountSchema,
  maxLianlianAmountCents,
  parseCnyCents,
} from '../lib/lianlian-payment'
import { getPaymentIcon } from '../lib/ui'
import { LianlianPaymentDialog } from './dialogs/lianlian-payment-dialog'

interface Props {
  enabled: boolean
  userId: number
  minAmountCents: number
  onRefresh: LianlianRefresh
}

export function LianlianRecharge(props: Props) {
  const { t } = useTranslation()
  const { state, payment } = useLianlianPayment(props.userId, props.onRefresh)
  if (
    !props.enabled &&
    state.message === 'idle' &&
    !state.previousSettlement &&
    !state.hasIntent
  ) {
    return null
  }
  const messages = {
    idle: '',
    creating: t('Creating payment order...'),
    confirming: t('Waiting for payment confirmation...'),
    retry: t(
      'Payment result is not confirmed. Check the original order before paying again.'
    ),
    cancelling: t('Cancelling payment...'),
    cancel_retry: t(
      'Cancellation is not confirmed. Retry to check the original order.'
    ),
    success: t('Payment received'),
    cancelled: t(
      'Payment closed. Any completed payment will still be credited.'
    ),
    expired: t('Payment expired. Please create a new order.'),
    failed: t('Payment request failed'),
    storage_error: t(
      'Payment recovery is unavailable. Enable browser storage and retry.'
    ),
    id_error: t(
      'Secure payment setup is unavailable in this browser. Please try another browser.'
    ),
  }
  const message = state.error
    ? getServerErrorMessage(state.error, messages[state.message])
    : messages[state.message]
  return (
    <section
      className='w-full max-w-lg space-y-5'
      aria-label={t('Alipay top-up')}
    >
      {props.enabled && (
        <LianlianCheckout
          state={state}
          minAmountCents={props.minAmountCents}
          onPay={payment.start}
        />
      )}
      {!state.open && message && (
        <p role='status' aria-live='polite' className='text-sm'>
          {message}
        </p>
      )}
      {state.hasIntent && !state.open && state.message !== 'confirming' && (
        <Button
          variant='outline'
          disabled={state.busy}
          onClick={() => void payment.retry()}
        >
          {state.message === 'cancel_retry' || state.message === 'cancelling'
            ? t('Retry cancellation')
            : t('Retry')}
        </Button>
      )}
      {state.previousSettlement && (
        <p role='status' className='text-sm'>
          {t('Payment received for order {{tradeNo}}.', {
            tradeNo: state.previousSettlement,
          })}
        </p>
      )}
      <LianlianPaymentDialog
        state={state}
        message={message}
        onCancel={payment.cancel}
      />
    </section>
  )
}

function LianlianCheckout(props: {
  state: LianlianPaymentState
  minAmountCents: number
  onPay: (amountCents: number) => Promise<void>
}) {
  const { t, i18n } = useTranslation()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const decimalSeparator = useMemo(
    () =>
      new Intl.NumberFormat(locale)
        .formatToParts(1.1)
        .find((part) => part.type === 'decimal')?.value || '.',
    [locale]
  )
  const schema = useMemo(
    () => lianlianAmountSchema(decimalSeparator),
    [decimalSeparator]
  )
  const inputId = useId()
  const [selected, setSelected] = useState<number | 'custom'>(1000)
  const form = useForm({
    defaultValues: { amount: '' },
    resolver: zodResolver(schema),
    mode: 'onChange',
  })
  const custom = useWatch({ control: form.control, name: 'amount' })
  const [quote, setQuote] = useState<{
    requested: number
    payable: number
  } | null>(null)
  const [quoteFailed, setQuoteFailed] = useState(false)
  const [quoteError, setQuoteError] = useState<unknown>(null)
  const [quoteAttempt, setQuoteAttempt] = useState(0)
  const amountCents =
    selected === 'custom' ? parseCnyCents(custom, decimalSeparator) : selected
  const minimum = Math.max(1, props.minAmountCents)
  const valid =
    amountCents !== null &&
    amountCents >= minimum &&
    amountCents <= maxLianlianAmountCents
  const readyQuote = valid && quote?.requested === amountCents ? quote : null

  const reportQuoteError = useEffectEvent((error: unknown) => {
    setQuoteError(error)
    setQuoteFailed(true)
    handleServerError(
      error,
      t('Unable to calculate payment amount. Please retry.')
    )
  })

  useEffect(() => {
    const controller = new AbortController()
    setQuote(null)
    setQuoteFailed(false)
    const timer = setTimeout(async () => {
      if (!valid || amountCents === null || props.state.hasIntent) return
      try {
        const payable = await quoteLianlianPayment(
          amountCents,
          controller.signal
        )
        if (!controller.signal.aborted) {
          setQuote({ requested: amountCents, payable })
        }
      } catch (error) {
        if (!controller.signal.aborted) reportQuoteError(error)
      }
    }, 300)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [amountCents, valid, props.state.hasIntent, quoteAttempt])

  const requiresAmountChange =
    quoteError instanceof LianlianPaymentError &&
    quoteError.requiresAmountChange

  return (
    <>
      <fieldset
        disabled={props.state.hasIntent || props.state.busy}
        className='min-w-0 space-y-3'
      >
        <legend
          id={`${inputId}-legend`}
          className='text-muted-foreground mb-3 text-sm'
        >
          {t('Amount (CNY)')}
        </legend>
        <ToggleGroup
          aria-labelledby={`${inputId}-legend`}
          variant='outline'
          spacing={2}
          className='w-full flex-wrap'
          disabled={props.state.hasIntent || props.state.busy}
          value={[String(selected)]}
          onValueChange={(values) => {
            if (!values.length) return
            setSelected(values[0] === 'custom' ? 'custom' : Number(values[0]))
          }}
        >
          {[10, 20, 50, 100, 300, 500].map((yuan) => (
            <ToggleGroupItem
              key={yuan}
              value={String(yuan * 100)}
              className='data-pressed:border-primary data-pressed:bg-primary/5 data-pressed:text-primary min-w-16 flex-auto'
            >
              {formatCNYAmount(yuan, locale)}
            </ToggleGroupItem>
          ))}
          <ToggleGroupItem
            value='custom'
            className='data-pressed:border-primary data-pressed:bg-primary/5 data-pressed:text-primary min-w-16 flex-auto'
          >
            {t('Custom')}
          </ToggleGroupItem>
        </ToggleGroup>
        {selected === 'custom' && (
          <div className='space-y-2'>
            <Label htmlFor={inputId}>{t('Custom amount (CNY)')}</Label>
            <Input
              id={inputId}
              className='h-10 w-full'
              inputMode='decimal'
              autoFocus
              {...form.register('amount')}
              aria-invalid={custom !== '' && !valid}
              aria-describedby={`${inputId}-hint`}
            />
            <p id={`${inputId}-hint`} className='text-muted-foreground text-xs'>
              {t('Enter {{min}} to {{max}}, with up to two decimal places.', {
                min: formatCNYAmount(minimum / 100, locale),
                max: formatCNYAmount(maxLianlianAmountCents / 100, locale),
              })}
            </p>
          </div>
        )}
      </fieldset>
      <div className='space-y-3'>
        <p className='text-muted-foreground text-sm'>{t('Payment Method')}</p>
        <Button
          type='button'
          variant='outline'
          aria-pressed='true'
          disabled={props.state.hasIntent}
          className='border-primary bg-primary/5 h-16 w-full justify-start gap-3 rounded-xl px-4 text-base'
        >
          <span aria-hidden='true'>
            {getPaymentIcon(PAYMENT_TYPES.ALIPAY, 'size-8')}
          </span>
          {t('Alipay')}
        </Button>
      </div>
      <p aria-live='polite' className='text-sm'>
        {t('Amount to pay:')}{' '}
        {readyQuote ? formatCNYAmount(readyQuote.payable / 100, locale) : '—'}
      </p>
      {quoteFailed && !props.state.hasIntent && (
        <div role='alert' className='flex flex-wrap items-center gap-2 text-sm'>
          {getServerErrorMessage(
            quoteError,
            t('Unable to calculate payment amount. Please retry.')
          )}
          {requiresAmountChange ? (
            <span>{t('Choose a different amount to continue.')}</span>
          ) : (
            <Button
              variant='outline'
              size='sm'
              onClick={() => setQuoteAttempt((value) => value + 1)}
            >
              {t('Retry')}
            </Button>
          )}
        </div>
      )}
      <Button
        type='button'
        className='h-10 w-full'
        disabled={!readyQuote || props.state.hasIntent || props.state.busy}
        aria-busy={props.state.busy}
        onClick={() => {
          if (readyQuote) void props.onPay(readyQuote.requested)
        }}
      >
        {t('Pay now')}
      </Button>
      <p className='text-muted-foreground text-xs'>
        {t(
          'Minimum top-up: {{amount}}. Your balance and order history update after payment.',
          { amount: formatCNYAmount(minimum / 100, locale) }
        )}
      </p>
    </>
  )
}
