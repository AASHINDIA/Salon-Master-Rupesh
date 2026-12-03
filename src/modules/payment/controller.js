import { Wallet, PaymentOrder } from '../../models/index.js';
import { AppError } from '../../core/errorHandler.js';
import { withTransaction, isDuplicateKeyError } from '../../core/transaction.js';
import {
  createRazorpayOrder,
  persistPaymentOrder,
  verifyPaymentSignature as svcVerifyPaymentSignature,
  handleWebhook as svcHandleWebhook,
  settlePayment,
  initiateRefund as svcInitiateRefund,
} from './service.js';
import { logger } from '../../core/logger.js';
import { v4 as uuidv4 } from 'uuid';

const toAppError = (error) => {
  if (error instanceof AppError) return error;
  if (isDuplicateKeyError(error)) return new AppError(409, 'Duplicate request');
  return new AppError(500, 'Internal Server Error');
};

/**
 * POST /api/v1/payment/orders
 * Create a Razorpay order and persist it atomically.
 */
export const createPaymentOrder = async (req, res, next) => {
  try {
    const { amount, referenceType, referenceId } = req.body;

    const wallet = await Wallet.findOne({ userId: req.user.id });
    if (!wallet) throw new AppError(404, 'Wallet not found');

    // External call first: never let a transaction retry create two orders.
    const order = await createRazorpayOrder({
      amount,
      userId: req.user.id,
      walletId: wallet._id,
      referenceType,
      referenceId,
    });

    const result = await withTransaction((session) =>
      persistPaymentOrder(
        { userId: req.user.id, walletId: wallet._id, amount, referenceType, referenceId, order },
        session
      )
    );

    return res.json({ success: true, data: result });
  } catch (error) {
    return next(toAppError(error));
  }
};

/**
 * POST /api/v1/payment/verify
 * Verify the checkout signature and settle the payment (credit the wallet).
 */
export const verifyPaymentSignature = async (req, res, next) => {
  try {
    const { order_id, payment_id, signature } = req.body;

    const isValid = await svcVerifyPaymentSignature(order_id, payment_id, signature);
    if (!isValid) throw new AppError(400, 'Invalid signature');

    let result;
    try {
      result = await withTransaction(async (session) => {
        const paymentOrder = await PaymentOrder.findOne({ razorpayOrderId: order_id }).session(session);
        if (!paymentOrder) throw new AppError(404, 'Payment order not found');
        return settlePayment(paymentOrder, payment_id, session);
      });
    } catch (error) {
      // A concurrent verify (or a webhook) already settled this order.
      if (isDuplicateKeyError(error)) {
        const paymentOrder = await PaymentOrder.findOne({ razorpayOrderId: order_id }).lean();
        if (paymentOrder?.status === 'PAID') {
          return res.json({ success: true, data: { alreadySettled: true } });
        }
      }
      throw error;
    }

    return res.json({ success: true, data: result });
  } catch (error) {
    return next(toAppError(error));
  }
};

/**
 * POST /api/v1/payment/webhooks/razorpay
 * Signature verification and idempotent processing happen in the service.
 */
export const handleWebhook = async (req, res) => {
  try {
    await svcHandleWebhook(req, res);
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Handle webhook failed');
    res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
};

/**
 * POST /api/v1/payment/refund
 * Persist a PENDING refund, call Razorpay, then mark it PROCESSING.
 */
export const initiateRefund = async (req, res, next) => {
  try {
    const { paymentOrderId, amount, reason } = req.body;

    const paymentOrder = await PaymentOrder.findById(paymentOrderId);
    if (!paymentOrder) throw new AppError(404, 'Payment order not found');
    if (paymentOrder.status !== 'PAID') {
      throw new AppError(400, 'Payment not completed, cannot refund');
    }
    if (!paymentOrder.razorpayPaymentId) {
      throw new AppError(400, 'Payment ID not found');
    }

    const refundId = `refund_${uuidv4()}`;

    // Re-check totals inside the transaction to avoid over-refunding.
    await withTransaction(async (session) => {
      const fresh = await PaymentOrder.findById(paymentOrderId).session(session);
      if (!fresh) throw new AppError(404, 'Payment order not found');

      const totalRefunded = fresh.refunds
        .filter((r) => r.status === 'SUCCESS' || r.status === 'PROCESSING')
        .reduce((sum, r) => sum + r.amount, 0);

      if (totalRefunded + amount > fresh.amount) {
        throw new AppError(400, 'Refund amount exceeds payment amount');
      }

      fresh.refunds.push({ refundId, amount, status: 'PENDING' });
      await fresh.save({ session });
    });

    let refund;
    try {
      refund = await svcInitiateRefund(paymentOrder.razorpayPaymentId, amount, reason);
    } catch (error) {
      await PaymentOrder.updateOne(
        { _id: paymentOrderId, 'refunds.refundId': refundId },
        { $set: { 'refunds.$.status': 'FAILED' } }
      );
      throw error;
    }

    await withTransaction(async (session) => {
      const fresh = await PaymentOrder.findById(paymentOrderId).session(session);
      const record = fresh?.refunds.find((r) => r.refundId === refundId);
      if (record) {
        record.status = 'PROCESSING';
        record.razorpayRefundId = refund.id;
        await fresh.save({ session });
      }
    });

    return res.json({
      success: true,
      data: { refundId, razorpayRefundId: refund.id, status: 'PROCESSING' },
    });
  } catch (error) {
    return next(toAppError(error));
  }
};

export default { createPaymentOrder, verifyPaymentSignature, handleWebhook, initiateRefund };
