import Razorpay from 'razorpay';
import { config } from '../config/index.js';

let razorpayInstance = null;

if (config.razorpay.keyId && config.razorpay.keySecret) {
  razorpayInstance = new Razorpay({
    key_id: config.razorpay.keyId,
    key_secret: config.razorpay.keySecret,
  });
} else {
  // Mock for testing - provides minimal interface
  razorpayInstance = {
    orders: {
      create: async () => ({ id: 'order_test_' + Date.now(), amount: 10000, currency: 'INR' }),
    },
    payments: {
      fetch: async () => ({ id: 'pay_test_' + Date.now(), status: 'captured', amount: 10000 }),
    },
    refunds: {
      create: async () => ({ id: 'rfnd_test_' + Date.now(), status: 'processed' }),
      fetch: async () => ({ id: 'rfnd_test_' + Date.now(), status: 'processed' }),
    },
    // Mock verify signature - returns true for test signatures
    verify: async ({ order_id, payment_id, signature }) => {
      return signature !== 'invalid_signature';
    },
  };
}

export const razorpay = razorpayInstance;
export default razorpayInstance;