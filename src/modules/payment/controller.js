import { Wallet, PaymentOrder, Transaction } from '../../models/index.js';
import { getSession } from '../../Config/db.js';
import { 
  createPaymentOrder as svcCreatePaymentOrder, 
  verifyPaymentSignature as svcVerifyPaymentSignature, 
  handleWebhook as svcHandleWebhook, 
  settlePayment,
  initiateRefund as svcInitiateRefund
} from './service.js';
import { validateBody } from '../../Middlewares/validate.js';
import { authenticate } from '../../core/auth.js';
import Joi from 'joi';
import { logger } from '../../core/logger.js';

/**
 * Create payment order
 */
export const createPaymentOrder = async (req, res) => {
  try {
    const { amount, referenceType, referenceId } = req.body;
    
    // Validate input
    const schema = Joi.object({
      amount: Joi.number().integer().positive().max(100000000).required(),
      referenceType: Joi.string().valid('PAYMENT_ORDER', 'TRANSFER').required(),
      referenceId: Joi.string().required(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({ success: false, error: { code: 400, message: error.details[0].message } });
    }

    const wallet = await Wallet.findOne({ userId: req.user.id });
    if (!wallet) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Wallet not found' } });
    }

    const session = await getSession();
    session.startTransaction();
    
    try {
      const result = await svcCreatePaymentOrder(req.user.id, wallet._id, value.amount, value.referenceType, value.referenceId, session);
      await session.commitTransaction();
      res.json({ success: true, data: result });
    } catch (error) {
      await session.abortTransaction();
      throw error;
    } finally {
      await session.endSession();
    }
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Create payment order failed');
    res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

/**
 * Verify payment signature (client-side verification)
 */
export const verifyPaymentSignature = async (req, res) => {
  try {
    const { order_id, payment_id, signature } = req.body;
    
    const schema = Joi.object({
      order_id: Joi.string().required(),
      payment_id: Joi.string().required(),
      signature: Joi.string().required(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({ success: false, error: { code: 400, message: error.details[0].message } });
    }

    const isValid = await svcVerifyPaymentSignature(value.order_id, value.payment_id, value.signature);
    
    if (!isValid) {
      return res.status(400).json({ success: false, error: { code: 400, message: 'Invalid signature' } });
    }

    // If valid, also settle the payment
    const session = await getSession();
    session.startTransaction();
    
    try {
      const paymentOrder = await PaymentOrder.findOne({ 
        razorpayOrderId: value.order_id 
      }).session(session);
      
      if (!paymentOrder) {
        await session.abortTransaction();
        return res.status(404).json({ success: false, error: { code: 404, message: 'Payment order not found' } });
      }

      const result = await settlePayment(paymentOrder, value.payment_id, session);
      await session.commitTransaction();
      
      res.json({ success: true, data: result });
    } catch (error) {
      await session.abortTransaction();
      throw error;
    } finally {
      await session.endSession();
    }
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Verify payment signature failed');
    res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
};

/**
 * Handle webhook
 */
export const handleWebhook = async (req, res) => {
  try {
    await svcHandleWebhook(req, res);
  } catch (error) {
    res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
};

/**
 * Initiate refund
 */
export const initiateRefund = async (req, res) => {
  try {
    const { paymentOrderId, amount, reason } = req.body;
    
    const schema = Joi.object({
      paymentOrderId: Joi.string().required(),
      amount: Joi.number().integer().positive().required(),
      reason: Joi.string().optional(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({ success: false, error: { code: 400, message: error.details[0].message } });
    }

    const paymentOrder = await PaymentOrder.findById(value.paymentOrderId);
    if (!paymentOrder) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Payment order not found' } });
    }

    if (paymentOrder.status !== 'PAID') {
      return res.status(400).json({ success: false, error: { code: 400, message: 'Payment not completed, cannot refund' } });
    }

    if (!paymentOrder.razorpayPaymentId) {
      return res.status(400).json({ success: false, error: { code: 400, message: 'Payment ID not found' } });
    }

    // Check if amount exceeds original payment
    const totalRefunded = paymentOrder.refunds
      .filter(r => r.status === 'SUCCESS' || r.status === 'PROCESSING')
      .reduce((sum, r) => sum + r.amount, 0);
    
    if (totalRefunded + value.amount > paymentOrder.amount) {
      return res.status(400).json({ success: false, error: { code: 400, message: 'Refund amount exceeds payment amount' } });
    }

    // Add refund to payment order
    const refundId = `refund_${uuidv4()}`;
    paymentOrder.refunds.push({
      refundId,
      amount: value.amount,
      status: 'PENDING',
    });
    await paymentOrder.save();

    // Initiate refund via Razorpay
    const session = await getSession();
    session.startTransaction();
    
    try {
      const refund = await svcInitiateRefund(paymentOrder.razorpayPaymentId, value.amount, value.reason);
      
      // Update refund status
      const refundRecord = paymentOrder.refunds.find(r => r.refundId === refundId);
      if (refundRecord) {
        refundRecord.status = 'PROCESSING';
        refundRecord.razorpayRefundId = refund.id;
        await paymentOrder.save({ session });
      }
      
      await session.commitTransaction();
      res.json({ success: true, data: { refundId, razorpayRefundId: refund.id, status: 'PROCESSING' } });
    } catch (error) {
      await session.abortTransaction();
      throw error;
    } finally {
      await session.endSession();
    }
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Initiate refund failed');
    res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

import { v4 as uuidv4 } from 'uuid';

export default { createPaymentOrder, verifyPaymentSignature, handleWebhook, initiateRefund };