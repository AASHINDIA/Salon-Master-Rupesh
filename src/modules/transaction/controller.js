import { Wallet, Transaction } from '../../models/index.js';
import { getSession } from '../../Config/db.js';
import { 
  debitWallet as svcDebitWallet, 
  creditWallet as svcCreditWallet, 
  transferBetweenWallets, 
  holdWallet as svcHoldWallet, 
  releaseHold as svcReleaseHold, 
  captureHold as svcCaptureHold, 
  reverseTransaction as svcReverseTransaction,
  getTransactionById,
  getTransactionHistory 
} from './service.js';
import { validateBody, validateParams } from '../../Middlewares/validate.js';
import { authenticate } from '../../core/auth.js';
import { authorizeRole } from '../../core/auth.js';
import Joi from 'joi';
import { logger } from '../../core/logger.js';
import { v4 as uuidv4 } from 'uuid';

const createSchema = Joi.object({
  type: Joi.string().valid('DEBIT', 'CREDIT', 'TRANSFER', 'HOLD', 'RELEASE', 'CAPTURE').required(),
  amount: Joi.number().integer().positive().required(),
  idempotencyKey: Joi.string().required(),
  referenceType: Joi.string().valid('PAYMENT_ORDER', 'TRANSFER', 'REFUND', 'HOLD', 'MANUAL').optional(),
  referenceId: Joi.string().optional(),
  reversalOf: Joi.string().optional(),
  toWalletId: Joi.string().optional(), // For transfers
});

const paramsSchema = Joi.object({
  id: Joi.string().required(),
});

const holdActionSchema = Joi.object({
  holdTxnId: Joi.string().required(),
  amount: Joi.number().integer().positive().required(),
  idempotencyKey: Joi.string().required(),
});

export const createTransaction = async (req, res) => {
  try {
    const { error, value } = createSchema.validate(req.body);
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
      let result;
      
      switch (value.type) {
        case 'DEBIT':
          result = await svcDebitWallet(wallet._id, value.amount, uuidv4(), session, {
            idempotencyKey: value.idempotencyKey,
            referenceType: value.referenceType,
            referenceId: value.referenceId,
            reversalOf: value.reversalOf,
          });
          break;
          
        case 'CREDIT':
          result = await svcCreditWallet(wallet._id, value.amount, uuidv4(), session, {
            idempotencyKey: value.idempotencyKey,
            referenceType: value.referenceType,
            referenceId: value.referenceId,
            reversalOf: value.reversalOf,
          });
          break;
          
        case 'TRANSFER':
          if (!value.toWalletId) {
            return res.status(400).json({ success: false, error: { code: 400, message: 'toWalletId required for transfer' } });
          }
          const toWallet = await Wallet.findById(value.toWalletId).session(session);
          if (!toWallet) {
            return res.status(404).json({ success: false, error: { code: 404, message: 'Target wallet not found' } });
          }
          result = await transferBetweenWallets(wallet._id, toWallet._id, value.amount, uuidv4(), session, {
            idempotencyKey: value.idempotencyKey,
            referenceType: value.referenceType,
            referenceId: value.referenceId,
            reversalOf: value.reversalOf,
          });
          break;
          
        case 'HOLD':
          result = await svcHoldWallet(wallet._id, value.amount, uuidv4(), session, {
            idempotencyKey: value.idempotencyKey,
            referenceType: value.referenceType,
            referenceId: value.referenceId,
            reversalOf: value.reversalOf,
          });
          break;
          
        case 'RELEASE':
          if (!value.referenceId) {
            return res.status(400).json({ success: false, error: { code: 400, message: 'holdTxnId required for release' } });
          }
          result = await svcReleaseHold(wallet._id, value.amount, value.referenceId, session, {
            idempotencyKey: value.idempotencyKey,
            referenceType: 'HOLD',
            referenceId: value.referenceId,
            reversalOf: value.reversalOf,
          });
          break;
          
        case 'CAPTURE':
          if (!value.referenceId) {
            return res.status(400).json({ success: false, error: { code: 400, message: 'holdTxnId required for capture' } });
          }
          result = await svcCaptureHold(wallet._id, value.referenceId, value.amount, session, {
            idempotencyKey: value.idempotencyKey,
          });
          break;
          
        default:
          return res.status(400).json({ success: false, error: { code: 400, message: 'Invalid transaction type' } });
      }

      await session.commitTransaction();
      res.json({ success: true, data: result });
    } catch (error) {
      await session.abortTransaction();
      throw error;
    } finally {
      await session.endSession();
    }
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Create transaction failed');
    res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

export const getTransaction = async (req, res) => {
  try {
    const { error, value } = paramsSchema.validate(req.params);
    if (error) {
      return res.status(400).json({ success: false, error: { code: 400, message: error.details[0].message } });
    }

    const wallet = await Wallet.findOne({ userId: req.user.id });
    if (!wallet) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Wallet not found' } });
    }

    const transaction = await getTransactionById(value.id, wallet._id);
    if (!transaction) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Transaction not found' } });
    }
    
    res.json({ success: true, data: transaction });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Get transaction failed');
    res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
};

export const getTransactions = async (req, res) => {
  try {
    const wallet = await Wallet.findOne({ userId: req.user.id });
    if (!wallet) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Wallet not found' } });
    }

    const { cursor, limit = 20 } = req.query;
    const result = await getTransactionHistory(wallet._id, cursor, parseInt(limit));
    
    res.json({ success: true, ...result });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Get transactions failed');
    res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
};

export const reverseTransaction = async (req, res) => {
  try {
    const { error, value } = paramsSchema.validate(req.params);
    if (error) {
      return res.status(400).json({ success: false, error: { code: 400, message: error.details[0].message } });
    }

    const isAdmin = req.user.role === 'ADMIN';
    if (!isAdmin) {
      return res.status(403).json({ success: false, error: { code: 403, message: 'Forbidden' } });
    }

    const session = await getSession();
    session.startTransaction();
    
    try {
      const result = await svcReverseTransaction(value.id, session, {
        idempotencyKey: `admin-reverse:${value.id}:${uuidv4()}`,
      });
      
      await session.commitTransaction();
      res.json({ success: true, data: result });
    } catch (error) {
      await session.abortTransaction();
      throw error;
    } finally {
      await session.endSession();
    }
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Reverse transaction failed');
    res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

export default { createTransaction, getTransaction, getTransactions, reverseTransaction };