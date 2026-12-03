import mongoose from 'mongoose';
import { Wallet, Transaction } from '../../models/index.js';
import {
  withTransaction,
  isDuplicateKeyError,
  findAfterDuplicate,
} from '../../core/transaction.js';
import { AppError } from '../../core/errorHandler.js';
import {
  debitWallet as svcDebitWallet,
  creditWallet as svcCreditWallet,
  transferBetweenWallets,
  holdWallet as svcHoldWallet,
  releaseHold as svcReleaseHold,
  captureHold as svcCaptureHold,
} from '../wallet/service.js';
import {
  reverseTransaction as svcReverseTransaction,
  getTransactionById,
  getTransactionHistory,
} from './service.js';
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

const requireWallet = async (userId, session = null) => {
  const query = Wallet.findOne({ userId });
  if (session) query.session(session);
  const wallet = await query;
  if (!wallet) throw new AppError(404, 'Wallet not found');
  return wallet;
};

const mapError = (error) => {
  if (error instanceof AppError) return error;
  if (isDuplicateKeyError(error)) return new AppError(409, 'Duplicate transaction');

  const message = error?.message || 'Internal Server Error';
  if (/Insufficient held balance/i.test(message)) return new AppError(422, message);
  if (/Insufficient funds/i.test(message)) return new AppError(422, message);
  if (/Hold amount/i.test(message)) return new AppError(422, message);
  if (/Hold transaction not found/i.test(message)) return new AppError(404, message);
  if (/Self-transfer/i.test(message)) return new AppError(400, message);
  if (/Target wallet not found/i.test(message)) return new AppError(404, message);
  if (/One or both wallets not found/i.test(message)) return new AppError(409, message);
  if (/Wallet not found or not active/i.test(message)) return new AppError(409, message);
  if (/Wallet not found/i.test(message)) return new AppError(404, message);
  if (/Invalid .*id|Cast to ObjectId/i.test(message)) return new AppError(400, 'Invalid identifier');
  if (/idempotencyKey is required/i.test(message)) return new AppError(400, message);
  if (/Invalid amount/i.test(message)) return new AppError(400, message);
  if (/Cannot reverse|already reversed|Transfer reversal|Illegal state transition|Insufficient balance or wallet not active for reversal/i.test(message)) {
    return new AppError(422, message);
  }

  return new AppError(500, 'Internal Server Error');
};

const sendError = (res, next, error, context) => {
  const appError = mapError(error);
  if (appError.code >= 500) {
    logger.error({ err: error, requestId: res.req?.id }, `${context} failed`);
  }
  return next(appError);
};

const findExistingTxn = (walletId, idempotencyKey) =>
  Transaction.findOne({ walletId, idempotencyKey }).lean();

const replayResponse = (res, transaction) =>
  res.json({
    success: true,
    data: { transaction, idempotentReplay: true },
  });

/**
 * POST /api/v1/transactions
 * Legacy generic transaction endpoint. Prefer /api/v1/wallet/* for new work.
 */
export const createTransaction = async (req, res, next) => {
  try {
    const { error, value } = createSchema.validate(req.body);
    if (error) throw new AppError(400, error.details[0].message);

    const wallet = await requireWallet(req.user.id);

    if (value.type === 'TRANSFER') {
      if (!value.toWalletId) throw new AppError(400, 'toWalletId required for transfer');
      if (!mongoose.isValidObjectId(value.toWalletId)) throw new AppError(400, 'Invalid toWalletId');
      if (String(wallet._id) === String(value.toWalletId)) {
        throw new AppError(400, 'Self-transfer not allowed');
      }
    }

    if (['RELEASE', 'CAPTURE'].includes(value.type) && !value.referenceId) {
      throw new AppError(400, 'holdTxnId required for release/capture');
    }

    // Idempotency pre-check: replay the original committed transaction.
    const existing = await findExistingTxn(wallet._id, value.idempotencyKey);
    if (existing) {
      if (existing.status !== 'SUCCESS') {
        throw new AppError(409, `Transaction is already ${existing.status.toLowerCase()}`);
      }
      return replayResponse(res, existing);
    }

    const meta = {
      idempotencyKey: value.idempotencyKey,
      referenceType: value.referenceType,
      referenceId: value.referenceId,
      ...(value.reversalOf && { reversalOf: value.reversalOf }),
    };

    let result;
    try {
      result = await withTransaction(async (session) => {
        const sessionWallet = await requireWallet(req.user.id, session);

        switch (value.type) {
          case 'DEBIT':
            return svcDebitWallet(sessionWallet._id, value.amount, uuidv4(), session, meta);

          case 'CREDIT':
            return svcCreditWallet(sessionWallet._id, value.amount, uuidv4(), session, meta);

          case 'TRANSFER': {
            const toWallet = await Wallet.findById(value.toWalletId).session(session);
            if (!toWallet) throw new AppError(404, 'Target wallet not found');
            return transferBetweenWallets(
              sessionWallet._id,
              toWallet._id,
              value.amount,
              uuidv4(),
              session,
              meta
            );
          }

          case 'HOLD':
            return svcHoldWallet(sessionWallet._id, value.amount, uuidv4(), session, meta);

          case 'RELEASE':
            return svcReleaseHold(
              sessionWallet._id,
              value.amount,
              value.referenceId,
              session,
              { ...meta, referenceType: 'HOLD', referenceId: value.referenceId }
            );

          case 'CAPTURE':
            return svcCaptureHold(sessionWallet._id, value.referenceId, value.amount, session, {
              idempotencyKey: value.idempotencyKey,
            });

          default:
            throw new AppError(400, 'Invalid transaction type');
        }
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const transaction = await findAfterDuplicate(() =>
          findExistingTxn(wallet._id, value.idempotencyKey)
        );
        if (transaction) return replayResponse(res, transaction);
      }
      throw error;
    }

    return res.json({ success: true, data: result });
  } catch (error) {
    return sendError(res, next, error, 'Create transaction');
  }
};

/**
 * GET /api/v1/transactions/:id
 * Accepts either the Mongo `_id` or the public `txnId`.
 */
export const getTransaction = async (req, res, next) => {
  try {
    const { error, value } = paramsSchema.validate(req.params);
    if (error) throw new AppError(400, error.details[0].message);

    const wallet = await requireWallet(req.user.id);
    const transaction = await getTransactionById(value.id, wallet._id);
    if (!transaction) throw new AppError(404, 'Transaction not found');

    return res.json({ success: true, data: transaction });
  } catch (error) {
    return sendError(res, next, error, 'Get transaction');
  }
};

/**
 * GET /api/v1/transactions
 */
export const getTransactions = async (req, res, next) => {
  try {
    const wallet = await requireWallet(req.user.id);
    const { cursor, limit = 20 } = req.query;

    if (cursor && !mongoose.isValidObjectId(cursor)) {
      throw new AppError(400, 'Invalid cursor');
    }

    const parsedLimit = Number.parseInt(limit, 10);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      throw new AppError(400, 'limit must be between 1 and 100');
    }

    const result = await getTransactionHistory(wallet._id, cursor, parsedLimit);
    return res.json({ success: true, ...result });
  } catch (error) {
    return sendError(res, next, error, 'Get transactions');
  }
};

/**
 * POST /api/v1/transactions/:id/reverse
 */
export const reverseTransaction = async (req, res, next) => {
  try {
    const { error, value } = paramsSchema.validate(req.params);
    if (error) throw new AppError(400, error.details[0].message);

    const result = await withTransaction((session) =>
      svcReverseTransaction(value.id, session, {
        // Stable key: retrying the same admin reversal returns the same txn.
        idempotencyKey: `admin-reverse:${value.id}`,
      })
    );

    return res.json({ success: true, data: result });
  } catch (error) {
    return sendError(res, next, error, 'Reverse transaction');
  }
};

export default { createTransaction, getTransaction, getTransactions, reverseTransaction };
