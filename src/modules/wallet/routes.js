import express from 'express';
import { getWallet, debitWallet, creditWallet, transferWallet, holdWallet, releaseHold, captureHold, getTransactions, getTransaction } from './controller.js';
import { validateBody, validateQuery, validateParams } from '../../Middlewares/validate.js';
import { authenticate } from '../../core/auth.js';
import Joi from 'joi';

const router = express.Router();

// Validation schemas
const amountSchema = Joi.object({
  amount: Joi.number().integer().positive().max(100000000).required(), // Max 10 lakh INR in paise
  idempotencyKey: Joi.string().required(),
});

const transferSchema = amountSchema.keys({
  toWalletId: Joi.string().required(),
});

const holdReleaseSchema = Joi.object({
  holdTxnId: Joi.string().required(),
  amount: Joi.number().integer().positive().required(),
  idempotencyKey: Joi.string().required(),
});

const captureSchema = holdReleaseSchema.keys({
  amount: Joi.number().integer().positive().required(),
});

const listSchema = Joi.object({
  cursor: Joi.string().optional(),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

// Routes
router.get('/', authenticate, getWallet);
router.get('/transactions', authenticate, validateQuery(listSchema), getTransactions);
router.get('/transactions/:id', authenticate, validateParams(Joi.object({ id: Joi.string().required() })), getTransaction);

router.post('/debit', authenticate, validateBody(amountSchema), debitWallet);
router.post('/credit', authenticate, validateBody(amountSchema), creditWallet);
router.post('/transfer', authenticate, validateBody(transferSchema), transferWallet);
router.post('/hold', authenticate, validateBody(amountSchema), holdWallet);
router.post('/hold/:id/release', authenticate, validateBody(holdReleaseSchema), releaseHold);
router.post('/hold/:id/capture', authenticate, validateBody(captureSchema), captureHold);

export default router;