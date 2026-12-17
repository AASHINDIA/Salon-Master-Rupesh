import crypto from 'crypto';
import Razorpay from 'razorpay';
import { config } from './index.js';

let razorpayInstance = null;

if (config.razorpay.keyId && config.razorpay.keySecret) {
  razorpayInstance = new Razorpay({
    key_id: config.razorpay.keyId,
    key_secret: config.razorpay.keySecret,
  });

  /**
   * Verify a Razorpay checkout payment signature.
   *
   * Razorpay signs `${order_id}|${payment_id}` with the key secret using
   * HMAC-SHA256. The Node SDK does not expose this helper on the client
   * instance, so we add it here to keep a single interface for callers
   * (and to mirror the mock below).
   */
  razorpayInstance.verify = async ({ order_id, payment_id, signature }) => {
    const expected = crypto
      .createHmac('sha256', config.razorpay.keySecret)
      .update(`${order_id}|${payment_id}`)
      .digest('hex');

    const expectedBuffer = Buffer.from(expected, 'utf8');
    const providedBuffer = Buffer.from(String(signature), 'utf8');

    if (expectedBuffer.length !== providedBuffer.length) return false;
    return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
  };
} else {
  // Mock for testing - provides minimal interface. Echoes the requested
  // amount/currency so tests can exercise arithmetic without real keys.
  let mockSeq = 0;
  const nextId = (prefix) => `${prefix}_test_${Date.now()}_${++mockSeq}`;
  razorpayInstance = {
    orders: {
      create: async (options = {}) => ({
        id: nextId('order'),
        amount: options.amount ?? 10000,
        currency: options.currency || 'INR',
        receipt: options.receipt,
        status: 'created',
      }),
    },
    payments: {
      fetch: async (paymentId) => ({
        id: paymentId || nextId('pay'),
        status: 'captured',
        amount: 10000,
        currency: 'INR',
      }),
      capture: async (paymentId, amount, currency = 'INR') => ({
        id: paymentId,
        status: 'captured',
        amount,
        currency,
      }),
      refund: async (paymentId, options = {}) => ({
        id: nextId('rfnd'),
        payment_id: paymentId,
        amount: options.amount,
        status: 'processed',
      }),
    },
    refunds: {
      create: async (options = {}) => ({
        id: nextId('rfnd'),
        payment_id: options.payment_id,
        amount: options.amount,
        status: 'processed',
      }),
      fetch: async (refundId) => ({
        id: refundId || nextId('rfnd'),
        status: 'processed',
      }),
    },
    // Mock verify signature - returns true for test signatures
    verify: async ({ order_id, payment_id, signature }) => {
      return signature !== 'invalid_signature';
    },
  };
}

export const razorpay = razorpayInstance;
export default razorpayInstance;
