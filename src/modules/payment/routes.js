import express from 'express';
import { createPaymentOrder, verifyPaymentSignature, handleWebhook, initiateRefund } from './controller.js';
import { validateBody } from '../../Middlewares/validate.js';
import { authenticate } from '../../core/auth.js';
import Joi from 'joi';

const router = express.Router();

// Validation schemas
const createOrderSchema = Joi.object({
  amount: Joi.number().integer().positive().max(100000000).required(),
  referenceType: Joi.string().valid('PAYMENT_ORDER', 'TRANSFER').required(),
  referenceId: Joi.string().required(),
});

// NOTE: Razorpay webhooks are validated in the service, which accepts both the
// native event shape and the legacy `{ event_id, type, payload }` shape.

const verifySchema = Joi.object({
  order_id: Joi.string().required(),
  payment_id: Joi.string().required(),
  signature: Joi.string().required(),
});

const refundSchema = Joi.object({
  paymentOrderId: Joi.string().required(),
  amount: Joi.number().integer().positive().required(),
  reason: Joi.string().optional(),
});

router.post('/orders', authenticate, validateBody(createOrderSchema), createPaymentOrder);
// Razorpay calls this endpoint directly, so it cannot present a JWT. The
// service verifies the `x-razorpay-signature` HMAC over the raw body instead.
router.post('/webhooks/razorpay', handleWebhook);
router.post('/verify', authenticate, validateBody(verifySchema), verifyPaymentSignature);
router.post('/refund', authenticate, validateBody(refundSchema), initiateRefund);

export default router;