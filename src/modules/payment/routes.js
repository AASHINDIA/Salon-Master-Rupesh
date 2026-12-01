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

const webhookSchema = Joi.object({
  event_id: Joi.string().required(),
  type: Joi.string().required(),
  payload: Joi.any().required(),
});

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
router.post('/webhooks/razorpay', authenticate, validateBody(webhookSchema), handleWebhook);
router.post('/verify', authenticate, validateBody(verifySchema), verifyPaymentSignature);
router.post('/refund', authenticate, validateBody(refundSchema), initiateRefund);

export default router;