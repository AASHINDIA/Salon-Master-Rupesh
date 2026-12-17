// Thin wrapper around the Razorpay SDK for training payments.
//
// Keeping every gateway call behind this module lets the payment service stay
// testable (tests can inject a deterministic fake via setTrainingGateway) and
// keeps signature checks in one place.
import crypto from 'crypto';
import { config } from '../Config/index.js';
import { razorpay } from '../Config/razorpay.js';

const safeEqual = (expected, provided) => {
    const a = Buffer.from(String(expected), 'utf8');
    const b = Buffer.from(String(provided), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
};

const defaultGateway = {
    configured: () => Boolean(config.razorpay.keyId && config.razorpay.keySecret),
    keyId: () => config.razorpay.keyId || null,

    createOrder: async (payload) => razorpay.orders.create(payload),

    fetchPayment: async (paymentId) => razorpay.payments.fetch(paymentId),

    capturePayment: async (paymentId, amount, currency = 'INR') =>
        razorpay.payments.capture(paymentId, amount, currency),

    createRefund: async (paymentId, payload) => razorpay.payments.refund(paymentId, payload),

    fetchRefund: async (refundId) => razorpay.refunds.fetch(refundId),

    verifySignature: ({ orderId, paymentId, signature }) => {
        if (!config.razorpay.keySecret || !orderId || !paymentId || !signature) return false;
        const expected = crypto
            .createHmac('sha256', config.razorpay.keySecret)
            .update(`${orderId}|${paymentId}`)
            .digest('hex');
        return safeEqual(expected, signature);
    },

    verifyWebhook: (rawBody, signature) => {
        if (!config.razorpay.webhookSecret || !signature) return false;
        const expected = crypto
            .createHmac('sha256', config.razorpay.webhookSecret)
            .update(rawBody)
            .digest('hex');
        return safeEqual(expected, signature);
    },
};

let override = null;

// Dependency injection hook (used by tests to replace the live SDK).
export const setTrainingGateway = (custom = null) => {
    override = custom;
};

export const resetTrainingGateway = () => {
    override = null;
};

export const trainingGateway = () => (override ? { ...defaultGateway, ...override } : defaultGateway);

export default trainingGateway;
