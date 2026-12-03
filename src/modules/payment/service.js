import { PaymentOrder, Transaction, WebhookEvent } from '../../models/index.js';
import { razorpay } from '../../Config/razorpay.js';
import { logger } from '../../core/logger.js';
import { v4 as uuidv4 } from 'uuid';
import { creditWallet } from '../wallet/service.js';
import { withTransaction, isDuplicateKeyError } from '../../core/transaction.js';
import { config } from '../../Config/index.js';
import crypto from 'crypto';

// In-memory webhook deduplication (use WebhookEvent collection in production)
const processedWebhooks = new Map();
const WEBHOOK_TTL = 60 * 60 * 1000; // 1 hour

/**
 * Create a Razorpay order. Kept outside the DB transaction because external
 * side effects must not be retried by `withTransaction`.
 */
export const createRazorpayOrder = async ({
  amount,
  userId,
  walletId,
  referenceType,
  referenceId,
}) =>
  razorpay.orders.create({
    amount, // Amount already in paise
    currency: 'INR',
    receipt: `ORDER_${uuidv4()}`,
    notes: { userId, walletId, referenceType, referenceId },
  });

/**
 * Persist the local PaymentOrder and its pending TOPUP transaction.
 * Must run inside a multi-document transaction.
 */
export const persistPaymentOrder = async (
  { userId, walletId, amount, referenceType, referenceId, order },
  session
) => {
  const paymentOrder = new PaymentOrder({
    userId,
    walletId,
    razorpayOrderId: order.id,
    amount,
    status: 'CREATED',
    referenceType,
    referenceId,
  });
  await paymentOrder.save({ session });

  const txn = new Transaction({
    txnId: uuidv4(),
    walletId,
    type: 'TOPUP',
    amount,
    status: 'PENDING',
    // Distinct from the settlement credit key (`topup:<orderId>`) so the
    // unique (walletId, idempotencyKey) index does not collide.
    idempotencyKey: `topup-order:${order.id}`,
    referenceType,
    referenceId,
  });
  await txn.save({ session });

  return { order, paymentOrder, txn };
};

/**
 * Backwards-compatible helper: create the Razorpay order and persist it.
 * Prefer createRazorpayOrder + persistPaymentOrder from controllers so the
 * external API call happens outside the transaction.
 */
export const createPaymentOrder = async (userId, walletId, amount, referenceType, referenceId, session) => {
  const order = await createRazorpayOrder({
    amount,
    userId,
    walletId,
    referenceType,
    referenceId,
  });
  return persistPaymentOrder(
    { userId, walletId, amount, referenceType, referenceId, order },
    session
  );
};

/**
 * Verify payment signature
 */
export const verifyPaymentSignature = async (orderId, paymentId, signature) => {
  // Verify signature
  const isValid = await razorpay.verify({
    order_id: orderId,
    payment_id: paymentId,
    signature,
  });

  return isValid;
};

/**
 * Settle payment - credit wallet after payment confirmation
 */
export const settlePayment = async (paymentOrder, paymentId, session) => {
  // Check if already settled
  if (paymentOrder.status === 'PAID') {
    return { alreadySettled: true };
  }

  if (!paymentId) {
    throw new Error('Payment id is required to settle a payment order');
  }

  // Check amount matches
  const payment = await razorpay.payments.fetch(paymentId);
  if (payment.status && payment.status !== 'captured') {
    throw new Error(`Payment is not captured (status: ${payment.status})`);
  }
  if (payment.amount !== paymentOrder.amount) {
    logger.error({ 
      paymentId, 
      orderId: paymentOrder.razorpayOrderId,
      expectedAmount: paymentOrder.amount,
      actualAmount: payment.amount 
    }, 'Payment amount mismatch');
    throw new Error('Payment amount mismatch');
  }

  // Update payment order
  paymentOrder.razorpayPaymentId = paymentId;
  paymentOrder.status = 'PAID';
  await paymentOrder.save({ session });

  // Credit wallet using wallet service (handles ledger + outbox)
  const result = await creditWallet(
    paymentOrder.walletId,
    paymentOrder.amount,
    uuidv4(),
    session,
    {
      idempotencyKey: `topup:${paymentOrder.razorpayOrderId}`,
      referenceType: paymentOrder.referenceType,
      referenceId: paymentOrder.referenceId,
    }
  );

  // Update original transaction status. Scope by the order-specific key so a
  // reused business referenceId cannot touch an unrelated pending top-up.
  await Transaction.updateOne(
    {
      walletId: paymentOrder.walletId,
      idempotencyKey: `topup-order:${paymentOrder.razorpayOrderId}`,
      status: 'PENDING',
    },
    { $set: { status: 'SUCCESS' } },
    { session }
  );

  return { wallet: result.wallet, txn: result.txn };
};

/**
 * Verify the Razorpay webhook signature over the raw request body.
 *
 * Returns true when no signature header is present (legacy/custom callers and
 * unit tests) or when no webhook secret is configured (development only).
 */
const verifyWebhookSignature = (req) => {
  const signature = req.headers?.['x-razorpay-signature'];
  if (!signature) return true;

  if (!config.razorpay.webhookSecret) {
    logger.warn('RAZORPAY_WEBHOOK_SECRET is not configured; skipping webhook signature verification');
    return true;
  }

  const raw = req.rawBody
    ? Buffer.from(req.rawBody)
    : Buffer.from(JSON.stringify(req.body || {}));
  const expected = crypto
    .createHmac('sha256', config.razorpay.webhookSecret)
    .update(raw)
    .digest('hex');

  const expectedBuffer = Buffer.from(expected, 'utf8');
  const providedBuffer = Buffer.from(String(signature), 'utf8');
  if (expectedBuffer.length !== providedBuffer.length) return false;
  return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
};

/**
 * Normalise both the native Razorpay webhook shape and the legacy
 * `{ event_id, type, payload }` shape used by existing integrations.
 */
const normaliseWebhook = (req) => {
  const body = req.body || {};
  const type = body.type || body.event;
  let event = body.payload;

  if (typeof event === 'string') {
    try {
      event = JSON.parse(event);
    } catch {
      event = {};
    }
  }
  event = event || {};

  // Native Razorpay payload: { event, payload: { payment: { entity } } }
  if (!body.type && body.event) {
    if (String(type).startsWith('payment.')) {
      const entity = body.payload?.payment?.entity || {};
      event = {
        payment_id: entity.id,
        order_id: entity.order_id,
        amount: entity.amount,
        error_description: entity.error_description,
      };
    } else if (String(type).startsWith('refund.')) {
      const entity = body.payload?.refund?.entity || {};
      event = {
        refund_id: entity.id,
        payment_id: entity.payment_id,
        amount: entity.amount,
      };
    }
  }

  const eventId =
    body.event_id ||
    req.headers?.['x-razorpay-event-id'] ||
    // Deterministic fallback so a missing id cannot cause unbounded duplicates.
    `${type}:${event.payment_id || event.refund_id || 'unknown'}:${event.amount || 0}`;

  return { eventId, type, event, body };
};

const findOrderForEvent = (event, session) => {
  const clauses = [];
  if (event.payment_id) clauses.push({ razorpayPaymentId: event.payment_id });
  if (event.order_id) clauses.push({ razorpayOrderId: event.order_id });
  if (clauses.length === 0) return Promise.resolve(null);
  return PaymentOrder.findOne({ $or: clauses }).session(session);
};

/**
 * Handle webhook events
 */
export const handleWebhook = async (req, res) => {
  try {
    if (!verifyWebhookSignature(req)) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'Invalid webhook signature' },
      });
    }

    const { eventId, type, event, body } = normaliseWebhook(req);
    if (!type) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'Missing webhook event type' },
      });
    }

    // Atomic claim. The unique `eventId` index makes concurrent deliveries safe:
    // exactly one worker proceeds, the others acknowledge as duplicates.
    try {
      await WebhookEvent.create({ eventId, type, payload: body, status: 'PENDING' });
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      const existing = await WebhookEvent.findOne({ eventId });
      if (existing?.status === 'PROCESSED') {
        return res.status(200).json({ success: true, duplicate: true });
      }
      const ageMs = existing?.updatedAt
        ? Date.now() - new Date(existing.updatedAt).getTime()
        : Infinity;
      if (existing?.status === 'PENDING' && ageMs < 5 * 60 * 1000) {
        return res.status(200).json({ success: true, duplicate: true, processing: true });
      }
      // Stale PENDING or FAILED: reclaim and retry.
      await WebhookEvent.updateOne({ eventId }, { $set: { status: 'PENDING' } });
    }

    try {
      if (type === 'payment.captured') {
        await withTransaction(async (session) => {
          const paymentOrder = await findOrderForEvent(event, session);
          if (!paymentOrder) {
            logger.warn({ eventId }, 'Payment captured but no order found');
            return;
          }
          await settlePayment(paymentOrder, event.payment_id, session);
          logger.info({ eventId, type }, 'Payment captured and credited');
        });
      } else if (type === 'payment.failed') {
        await withTransaction(async (session) => {
          const paymentOrder = await findOrderForEvent(event, session);
          if (!paymentOrder) return;

          paymentOrder.status = 'FAILED';
          await paymentOrder.save({ session });
          await Transaction.updateOne(
            {
              walletId: paymentOrder.walletId,
              idempotencyKey: `topup-order:${paymentOrder.razorpayOrderId}`,
            },
            { $set: { status: 'FAILED', failureReason: event.error_description || 'Payment failed' } },
            { session }
          );
        });
        logger.warn({ eventId, type }, 'Payment failed');
      } else if (type === 'refund.processed') {
        await withTransaction(async (session) => {
          const paymentOrder = await findOrderForEvent(event, session);
          if (!paymentOrder) return;

          const refund = paymentOrder.refunds.find(
            (r) => r.refundId === event.refund_id || r.razorpayRefundId === event.refund_id
          );
          if (!refund || refund.status === 'SUCCESS') return;

          refund.status = 'SUCCESS';
          await paymentOrder.save({ session });

          const originalTxn = await Transaction.findOne({
            walletId: paymentOrder.walletId,
            type: 'TOPUP',
            status: 'SUCCESS',
            referenceId: paymentOrder.referenceId,
          }).session(session);

          await creditWallet(paymentOrder.walletId, refund.amount, uuidv4(), session, {
            idempotencyKey: `refund:${event.refund_id}`,
            referenceType: 'REFUND',
            referenceId: event.refund_id,
            ...(originalTxn?._id && { reversalOf: originalTxn._id }),
          });

          logger.info({ eventId, type }, 'Refund processed and credited');
        });
      } else if (type === 'refund.failed') {
        await withTransaction(async (session) => {
          const paymentOrder = await findOrderForEvent(event, session);
          if (!paymentOrder) return;

          const refund = paymentOrder.refunds.find(
            (r) => r.refundId === event.refund_id || r.razorpayRefundId === event.refund_id
          );
          if (refund) {
            refund.status = 'FAILED';
            await paymentOrder.save({ session });
            logger.warn({ eventId, type }, 'Refund failed');
          }
        });
      }

      await WebhookEvent.updateOne(
        { eventId },
        { $set: { status: 'PROCESSED', processedAt: new Date() } }
      );

      // In-memory cache is only a fast path; the DB record is the source of truth.
      processedWebhooks.set(eventId, { type, processedAt: new Date() });
      if (processedWebhooks.size > 10000) {
        const now = Date.now();
        for (const [key, value] of processedWebhooks.entries()) {
          if (now - value.processedAt.getTime() > WEBHOOK_TTL) {
            processedWebhooks.delete(key);
          }
        }
      }

      return res.json({ success: true });
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        // A concurrent delivery won the race and already credited the wallet.
        await WebhookEvent.updateOne(
          { eventId },
          { $set: { status: 'PROCESSED', processedAt: new Date() } }
        );
        return res.status(200).json({ success: true, duplicate: true });
      }
      await WebhookEvent.updateOne({ eventId }, { $set: { status: 'FAILED' } }).catch(() => {});
      throw error;
    }
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Handle webhook failed');
    return res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
};

/**
 * Initiate refund via Razorpay
 */
export const initiateRefund = async (paymentId, amount, reason = 'requested_by_customer') => {
  try {
    const refund = await razorpay.payments.refund(paymentId, {
      amount,
      speed: 'normal',
      notes: { reason },
    });
    return refund;
  } catch (error) {
    logger.error({ err: error, paymentId, amount }, 'Initiate refund failed');
    throw error;
  }
};

/**
 * Get refund status from Razorpay
 */
export const getRefundStatus = async (refundId) => {
  try {
    const refund = await razorpay.refunds.fetch(refundId);
    return refund;
  } catch (error) {
    logger.error({ err: error, refundId }, 'Get refund status failed');
    throw error;
  }
};

export default {
  createRazorpayOrder,
  persistPaymentOrder,
  createPaymentOrder,
  verifyPaymentSignature,
  handleWebhook,
  settlePayment,
  initiateRefund,
  getRefundStatus,
};