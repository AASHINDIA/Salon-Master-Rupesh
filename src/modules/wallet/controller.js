import mongoose from 'mongoose';
import { Wallet, Transaction } from '../../models/index.js';
import { logger } from '../../core/logger.js';
import { AppError } from '../../core/errorHandler.js';
import {
  withTransaction,
  isDuplicateKeyError,
  findAfterDuplicate,
} from '../../core/transaction.js';
import { ensureUserWallet } from '../../services/walletProvisioning.js';
import {
  creditWallet as svcCreditWallet,
  debitWallet as svcDebitWallet,
  holdWallet as svcHoldWallet,
  releaseHold as svcReleaseHold,
  captureHold as svcCaptureHold,
  transferBetweenWallets,
} from './service.js';
import { v4 as uuidv4 } from 'uuid';

/**
 * Find the caller's wallet, optionally inside a transaction session.
 * For NEW users (signup): throws 404 — provisioning happens at registration.
 * For OLD users (legacy): lazily creates a zero-balance wallet (no bonus).
 * Use `requireWalletForMutation` inside write operations that need a transaction.
 */
const requireWallet = async (userId, session = null) => {
  const query = Wallet.findOne({ userId });
  if (session) query.session(session);
  const wallet = await query;
  if (!wallet) throw new AppError(404, 'Wallet not found');
  return wallet;
};

/**
 * Get existing wallet or lazily create one for legacy users.
 * Used by GET /wallet and read operations — no transaction needed.
 * Creates zero-balance wallet (no signup bonus) for users registered before wallet feature.
 */
const getOrCreateWallet = async (userId) => {
  const existing = await Wallet.findOne({ userId });
  if (existing) return existing;

  // `ensureUserWallet` handles the concurrent-first-request race (duplicate
  // key) and never applies the signup bonus to legacy users.
  const { wallet } = await ensureUserWallet(userId);
  return wallet;
};

/**
 * Get existing wallet or lazily create one for legacy users, inside a transaction.
 * Used by mutation endpoints (debit, credit, transfer, hold, etc.).
 */
const requireWalletForMutation = async (userId, session) => {
  let wallet = await Wallet.findOne({ userId }).session(session);
  if (wallet) return wallet;

  const [created] = await Wallet.create(
    [
      {
        userId,
        balance: 0,
        heldBalance: 0,
        currency: 'INR',
        status: 'ACTIVE',
      },
    ],
    { session }
  );
  return created;
};

/**
 * Translate low-level service errors into HTTP-aware AppErrors so the
 * application error handler returns the correct status code instead of a
 * blanket 500.
 */
const mapError = (error) => {
  if (error instanceof AppError) return error;
  if (isDuplicateKeyError(error)) return new AppError(409, 'Duplicate transaction');

  const message = error?.message || 'Internal Server Error';
  if (/Insufficient held balance/i.test(message)) return new AppError(422, message);
  if (/Insufficient funds/i.test(message)) return new AppError(422, message);
  if (/Hold transaction not found/i.test(message)) return new AppError(404, message);
  if (/Hold amount/i.test(message)) return new AppError(422, message);
  if (/Self-transfer/i.test(message)) return new AppError(400, message);
  if (/Target wallet not found/i.test(message)) return new AppError(404, message);
  if (/One or both wallets not found or not active/i.test(message)) return new AppError(409, message);
  if (/Wallet not found or not active/i.test(message)) return new AppError(409, message);
  if (/Wallet not found/i.test(message)) return new AppError(404, message);
  if (/Invalid .*id|Cast to ObjectId/i.test(message)) return new AppError(400, 'Invalid identifier');
  if (/idempotencyKey is required/i.test(message)) return new AppError(400, message);
  if (/Invalid amount/i.test(message)) return new AppError(400, message);

  return new AppError(500, 'Internal Server Error');
};

const sendError = (res, next, error, context) => {
  const appError = mapError(error);
  if (appError.code >= 500) {
    logger.error({ err: error, requestId: res.req?.id }, `${context} failed`);
  }
  return next(appError);
};

const respond = (res, data, status = 200) =>
  res.status(status).json({ success: true, data });

const replayResponse = (res, transaction) =>
  res.status(200).json({
    success: true,
    data: { transaction, idempotentReplay: true },
  });

const findExistingTxn = (walletId, idempotencyKey) =>
  Transaction.findOne({ walletId, idempotencyKey }).lean();

const findExistingOrConflict = async (walletId, idempotencyKey) => {
  const existing = await findExistingTxn(walletId, idempotencyKey);
  if (!existing) return null;
  if (existing.status === 'SUCCESS') return existing;
  throw new AppError(409, `Transaction is already ${existing.status.toLowerCase()}`);
};

/**
 * Run a wallet mutation with:
 *  - idempotency pre-check (returns the original transaction on replay)
 *  - multi-document transaction via the retrying `withTransaction` callback API
 *  - duplicate-key recovery for concurrent identical requests
 *  - lazy wallet creation for legacy users (zero balance, no bonus)
 */
const executeMutation = async ({ req, idempotencyKey, work }) => {
  const wallet = await getOrCreateWallet(req.user.id);

  const existing = await findExistingOrConflict(wallet._id, idempotencyKey);
  if (existing) return { replayed: true, transaction: existing };

  try {
    const result = await withTransaction(async (session) => {
      const sessionWallet = await requireWalletForMutation(req.user.id, session);
      return work(sessionWallet, session);
    });
    return { replayed: false, result };
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      const transaction = await findAfterDuplicate(() =>
        findExistingTxn(wallet._id, idempotencyKey)
      );
      if (transaction) return { replayed: true, transaction };
    }
    throw error;
  }
};

/**
 * GET /api/v1/wallet
 * Get current wallet balance.
 */
export const getWallet = async (req, res, next) => {
  try {
    const wallet = await getOrCreateWallet(req.user.id);
    respond(res, wallet);
  } catch (error) {
    sendError(res, next, error, 'Get wallet');
  }
};

/**
 * POST /api/v1/wallet/debit
 */
export const debitWallet = async (req, res, next) => {
  const { amount, idempotencyKey } = req.body;
  try {
    const outcome = await executeMutation({
      req,
      idempotencyKey,
      work: (wallet, session) =>
        svcDebitWallet(wallet._id, amount, uuidv4(), session, {
          idempotencyKey,
          referenceType: 'MANUAL',
        }),
    });
    if (outcome.replayed) return replayResponse(res, outcome.transaction);
    return respond(res, outcome.result);
  } catch (error) {
    return sendError(res, next, error, 'Debit wallet');
  }
};

/**
 * POST /api/v1/wallet/credit
 */
export const creditWallet = async (req, res, next) => {
  const { amount, idempotencyKey } = req.body;
  try {
    const outcome = await executeMutation({
      req,
      idempotencyKey,
      work: (wallet, session) =>
        svcCreditWallet(wallet._id, amount, uuidv4(), session, {
          idempotencyKey,
          referenceType: 'MANUAL',
        }),
    });
    if (outcome.replayed) return replayResponse(res, outcome.transaction);
    return respond(res, outcome.result);
  } catch (error) {
    return sendError(res, next, error, 'Credit wallet');
  }
};

/**
 * POST /api/v1/wallet/transfer
 */
export const transferWallet = async (req, res, next) => {
  const { amount, toWalletId, idempotencyKey } = req.body;
  try {
    if (!mongoose.isValidObjectId(toWalletId)) {
      throw new AppError(400, 'Invalid toWalletId');
    }

    const sourceWallet = await requireWallet(req.user.id);
    if (String(sourceWallet._id) === String(toWalletId)) {
      throw new AppError(400, 'Self-transfer not allowed');
    }

    const existing = await findExistingOrConflict(sourceWallet._id, idempotencyKey);
    if (existing) return replayResponse(res, existing);

    let result;
    try {
      result = await withTransaction(async (session) => {
        const fromWallet = await requireWallet(req.user.id, session);
        const toWallet = await Wallet.findById(toWalletId).session(session);
        if (!toWallet) throw new AppError(404, 'Target wallet not found');
        return transferBetweenWallets(
          fromWallet._id,
          toWallet._id,
          amount,
          uuidv4(),
          session,
          { idempotencyKey }
        );
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const transaction = await findAfterDuplicate(() =>
          findExistingTxn(sourceWallet._id, idempotencyKey)
        );
        if (transaction) return replayResponse(res, transaction);
      }
      throw error;
    }

    return respond(res, result);
  } catch (error) {
    return sendError(res, next, error, 'Transfer wallet');
  }
};

/**
 * POST /api/v1/wallet/hold
 */
export const holdWallet = async (req, res, next) => {
  const { amount, idempotencyKey } = req.body;
  try {
    const outcome = await executeMutation({
      req,
      idempotencyKey,
      work: (wallet, session) =>
        svcHoldWallet(wallet._id, amount, uuidv4(), session, {
          idempotencyKey,
          referenceType: 'MANUAL',
        }),
    });
    if (outcome.replayed) return replayResponse(res, outcome.transaction);
    return respond(res, outcome.result);
  } catch (error) {
    return sendError(res, next, error, 'Hold wallet');
  }
};

/**
 * POST /api/v1/wallet/hold/:id/release
 * The hold id may be supplied either as the `:id` route param or in the body.
 */
export const releaseHold = async (req, res, next) => {
  const { amount, idempotencyKey } = req.body;
  const holdTxnId = req.params.id || req.body.holdTxnId;
  try {
    if (!holdTxnId) throw new AppError(400, 'holdTxnId is required');

    const outcome = await executeMutation({
      req,
      idempotencyKey,
      work: (wallet, session) =>
        svcReleaseHold(wallet._id, amount, holdTxnId, session, {
          idempotencyKey,
          referenceType: 'HOLD',
          referenceId: holdTxnId,
        }),
    });
    if (outcome.replayed) return replayResponse(res, outcome.transaction);
    return respond(res, outcome.result);
  } catch (error) {
    return sendError(res, next, error, 'Release hold');
  }
};

/**
 * POST /api/v1/wallet/hold/:id/capture
 */
export const captureHold = async (req, res, next) => {
  const { amount, idempotencyKey } = req.body;
  const holdTxnId = req.params.id || req.body.holdTxnId;
  try {
    if (!holdTxnId) throw new AppError(400, 'holdTxnId is required');

    const outcome = await executeMutation({
      req,
      idempotencyKey,
      work: async (wallet, session) => {
        const result = await svcCaptureHold(wallet._id, holdTxnId, amount, session, {
          idempotencyKey,
        });
        // Normalise the response shape across all mutation endpoints.
        return { wallet: result.wallet, txn: result.captureTxn, ledgerEntry: result.ledgerEntry };
      },
    });
    if (outcome.replayed) return replayResponse(res, outcome.transaction);
    return respond(res, outcome.result);
  } catch (error) {
    return sendError(res, next, error, 'Capture hold');
  }
};

/**
 * GET /api/v1/wallet/transactions
 */
export const getTransactions = async (req, res, next) => {
  try {
    const { cursor, limit = 20 } = req.query;
    const wallet = await getOrCreateWallet(req.user.id);

    if (cursor && !mongoose.isValidObjectId(cursor)) {
      throw new AppError(400, 'Invalid cursor');
    }

    const parsedLimit = Number.parseInt(limit, 10);
    if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      throw new AppError(400, 'limit must be between 1 and 100');
    }

    const query = { walletId: wallet._id };
    if (cursor) query._id = { $lt: cursor };

    const transactions = await Transaction.find(query)
      .sort({ createdAt: -1 })
      .limit(parsedLimit + 1)
      .lean();

    const hasMore = transactions.length > parsedLimit;
    const data = hasMore ? transactions.slice(0, -1) : transactions;

    return res.json({
      success: true,
      data,
      hasMore,
      nextCursor: hasMore ? data[data.length - 1]._id : null,
    });
  } catch (error) {
    return sendError(res, next, error, 'Get transactions');
  }
};

/**
 * GET /api/v1/wallet/transactions/:id
 */
export const getTransaction = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) throw new AppError(400, 'Invalid transaction id');

    const wallet = await getOrCreateWallet(req.user.id);
    const transaction = await Transaction.findOne({ _id: id, walletId: wallet._id }).lean();
    if (!transaction) throw new AppError(404, 'Transaction not found');

    return respond(res, transaction);
  } catch (error) {
    return sendError(res, next, error, 'Get transaction');
  }
};
