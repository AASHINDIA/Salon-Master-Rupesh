import { PaymentOrder, Transaction, Wallet, WebhookEvent } from '../../models/index.js';
import { razorpay } from '../../Config/razorpay.js';
import { logger } from '../../core/logger.js';
import { v4 as uuidv4 } from 'uuid';
import { creditWallet } from '../wallet/service.js';
import mongoose from 'mongoose';

// In-memory webhook deduplication (use WebhookEvent collection in production)
const processedWebhooks = new Map();
const WEBHOOK_TTL = 60 * 60 * 1000; // 1 hour

/**
 * Create Razorpay order
 */
export const createPaymentOrder = async (userId, walletId, amount, referenceType, referenceId, session) => {
  // Create order
  const order = await razorpay.orders.create({
    amount: amount, // Amount already in paise
    currency: 'INR',
    receipt: `ORDER_${uuidv4()}`,
    notes: { userId, walletId, referenceType, referenceId },
  });

  // Generate idempotency key for this payment
  const idempotencyKey = `topup:${order.id}:${uuidv4()}`;

  // Create payment order record
  const paymentOrder = new PaymentOrder({
    userId,
    walletId,
    razorpayOrderId: order.id,
    razorpayPaymentId: '',
    amount,
    status: 'CREATED',
    referenceType,
    referenceId,
  });

  await paymentOrder.save({ session });

  // Create pending transaction
  const txn = new Transaction({
    txnId: uuidv4(),
    walletId,
    type: 'TOPUP',
    amount,
    status: 'PENDING',
    idempotencyKey,
    referenceType,
    referenceId,
  });

  await txn.save({ session });

  return { order, paymentOrder, txn };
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

  // Check amount matches
  const payment = await razorpay.payments.fetch(paymentId);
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

  // Update original transaction status
  await Transaction.updateOne(
    { walletId: paymentOrder.walletId, referenceId: paymentOrder.referenceId, type: 'TOPUP', status: 'PENDING' },
    { $set: { status: 'SUCCESS', razorpayPaymentId: paymentId } },
    { session }
  );

  return { wallet: result.wallet, txn: result.txn };
};

/**
 * Handle webhook events
 */
export const handleWebhook = async (req, res) => {
  try {
    const { event_id, type, payload } = req.body;
    
    // Check if event was already processed (in-memory with DB fallback)
    if (processedWebhooks.has(event_id)) {
      return res.status(200).json({ success: true });
    }
    
    // Also check database
    const existingEvent = await WebhookEvent.findOne({ eventId: event_id });
    if (existingEvent) {
      return res.status(200).json({ success: true });
    }

    // Parse payload
    const event = JSON.parse(payload);
    
    // Handle payment.captured
    if (type === 'payment.captured') {
      const session = await mongoose.startSession();
      session.startTransaction();
      
      try {
        const paymentOrder = await PaymentOrder.findOne({ 
          razorpayPaymentId: event.payment_id 
        }).session(session);
        
        if (!paymentOrder) {
          logger.warn({ eventId: event_id }, 'Payment captured but no order found');
          await session.abortTransaction();
          return res.status(200).json({ success: true });
        }

        await settlePayment(paymentOrder, event.payment_id, session);
        
        await session.commitTransaction();
        logger.info({ eventId: event_id, type }, 'Payment captured and credited');
      } catch (error) {
        await session.abortTransaction();
        throw error;
      } finally {
        await session.endSession();
      }
    }
    
    // Handle payment.failed
    else if (type === 'payment.failed') {
      const paymentOrder = await PaymentOrder.findOne({ 
        razorpayPaymentId: event.payment_id 
      });
      
      if (paymentOrder) {
        paymentOrder.status = 'FAILED';
        await paymentOrder.save();
        
        // Update transaction status
        await Transaction.updateOne(
          { walletId: paymentOrder.walletId, referenceId: paymentOrder.referenceId, type: 'TOPUP' },
          { $set: { status: 'FAILED', failureReason: event.error_description || 'Payment failed' } }
        );
      }
      
      logger.warn({ eventId: event_id, type }, 'Payment failed');
    }
    
    // Handle refund.processed
    else if (type === 'refund.processed') {
      const session = await mongoose.startSession();
      session.startTransaction();
      
      try {
        const paymentOrder = await PaymentOrder.findOne({ 
          razorpayPaymentId: event.payment_id 
        }).session(session);
        
        if (paymentOrder) {
          const refund = paymentOrder.refunds.find(r => r.refundId === event.refund_id);
          if (refund) {
            refund.status = 'SUCCESS';
            await paymentOrder.save({ session });
            
            // Credit wallet for refund
            const result = await creditWallet(
              paymentOrder.walletId,
              refund.amount,
              uuidv4(),
              session,
              {
                idempotencyKey: `refund:${event.refund_id}`,
                referenceType: 'REFUND',
                referenceId: event.refund_id,
                reversalOf: paymentOrder.txnId,
              }
            );
            
            logger.info({ eventId: event_id, type }, 'Refund processed and credited');
          }
        }
        
        await session.commitTransaction();
      } catch (error) {
        await session.abortTransaction();
        throw error;
      } finally {
        await session.endSession();
      }
    }
    
    // Handle refund.failed
    else if (type === 'refund.failed') {
      const paymentOrder = await PaymentOrder.findOne({ 
        razorpayPaymentId: event.payment_id 
      });
      
      if (paymentOrder) {
        const refund = paymentOrder.refunds.find(r => r.refundId === event.refund_id);
        if (refund) {
          refund.status = 'FAILED';
          await paymentOrder.save();
          
          logger.warn({ eventId: event_id, type }, 'Refund failed');
        }
      }
    }
    
    // Mark event as processed (in-memory and database)
    processedWebhooks.set(event_id, { type, processedAt: new Date() });
    
    // Clean up old entries periodically
    if (processedWebhooks.size > 10000) {
      const now = Date.now();
      for (const [key, value] of processedWebhooks.entries()) {
        if (now - value.processedAt.getTime() > WEBHOOK_TTL) {
          processedWebhooks.delete(key);
        }
      }
    }
    
    // Also save to database
    await WebhookEvent.create({
      eventId: event_id,
      type,
      payload: req.body,
      processedAt: new Date(),
      status: 'PROCESSED',
    });
    
    res.json({ success: true });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Handle webhook failed');
    res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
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

export default { createPaymentOrder, verifyPaymentSignature, handleWebhook, settlePayment, initiateRefund, getRefundStatus };