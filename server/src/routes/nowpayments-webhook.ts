// NOWPayments.io IPN webhook receiver, mounted at /webhooks/nowpayments.
//
// Verifies the `x-nowpayments-sig` HMAC-SHA512 signature before touching any
// invoice or balance, and credits accounts idempotently once payment_status
// reaches `finished`.

import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import {
  NowPaymentsError,
  settleNowPaymentsOrder,
  updateNowPaymentsInvoiceStatus,
  verifyNowPaymentsSignature,
} from '../services/nowpayments.js';

export const nowpaymentsWebhookRouter = Router();

const ipnSchema = z.object({
  order_id: z.string().trim().min(1).max(128),
  payment_id: z.union([z.string(), z.number()]).transform(v => String(v)),
  payment_status: z.string().trim().min(1).max(64),
  pay_currency: z.string().trim().max(32).optional(),
  actually_paid: z.union([z.string(), z.number()]).optional(),
}).passthrough();

const ALLOWED_NON_TERMINAL_STATUSES = new Set([
  'waiting',
  'confirming',
  'confirmed',
  'sending',
  'partially_paid',
  'failed',
  'refunded',
  'expired',
]);

nowpaymentsWebhookRouter.post('/', (req: Request, res: Response) => {
  if (!process.env.NOWPAYMENTS_IPN_SECRET?.trim()) {
    res.status(503).json({ error: { message: 'NOWPayments IPN secret is not configured' } });
    return;
  }

  const signature = req.header('x-nowpayments-sig');
  if (!verifyNowPaymentsSignature(req.body, signature)) {
    res.status(401).json({ error: { message: 'Invalid NOWPayments signature' } });
    return;
  }

  const parsed = ipnSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Invalid NOWPayments IPN payload' } });
    return;
  }

  const { order_id, payment_id, payment_status, pay_currency, actually_paid } = parsed.data;
  const statusLower = payment_status.toLowerCase();

  try {
    if (statusLower === 'finished') {
      const outcome = settleNowPaymentsOrder({
        orderId: order_id,
        paymentId: payment_id,
        payCurrency: pay_currency ?? null,
        amountAtomic: actually_paid !== undefined ? String(actually_paid) : null,
      });
      res.status(outcome.applied ? 201 : 200).json({
        received: true,
        applied: outcome.applied,
        status: outcome.invoice.status,
      });
      return;
    }

    if (ALLOWED_NON_TERMINAL_STATUSES.has(statusLower)) {
      const updated = updateNowPaymentsInvoiceStatus({
        orderId: order_id,
        status: statusLower,
        paymentId: payment_id,
        payCurrency: pay_currency ?? null,
      });
      if (!updated) {
        res.status(404).json({ error: { message: 'Invoice order not found' } });
        return;
      }
    }

    res.json({ received: true, applied: false, status: statusLower });
  } catch (err) {
    if (err instanceof NowPaymentsError) {
      res.status(err.status).json({ error: { message: err.message } });
      return;
    }
    throw err;
  }
});
