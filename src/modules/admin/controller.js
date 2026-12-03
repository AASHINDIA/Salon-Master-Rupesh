import mongoose from 'mongoose';
import { Wallet, Transaction, LedgerEntry } from '../../models/index.js';
import Joi from 'joi';
import { logger } from '../../core/logger.js';

const normalizeLimit = (raw, fallback = 50) => {
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 100 ? parsed : null;
};

/**
 * GET /api/v1/admin/transactions
 * Cursor-paginated global transaction feed.
 */
export const getAllTransactions = async (req, res) => {
  try {
    const { cursor } = req.query;
    const limit = normalizeLimit(req.query.limit);

    if (limit === null) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'limit must be between 1 and 100' },
      });
    }
    if (cursor && !mongoose.isValidObjectId(cursor)) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'Invalid cursor' },
      });
    }

    const query = {};
    if (cursor) query._id = { $lt: cursor };

    const transactions = await Transaction.find(query)
      .sort({ createdAt: -1 })
      .limit(limit + 1)
      .lean();

    const hasMore = transactions.length > limit;
    const data = hasMore ? transactions.slice(0, -1) : transactions;

    return res.json({
      success: true,
      data,
      hasMore,
      nextCursor: hasMore ? data[data.length - 1]._id : null,
    });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Get all transactions failed');
    return res.status(500).json({
      success: false,
      error: { code: 500, message: 'Internal Server Error' },
    });
  }
};

/**
 * POST /api/v1/admin/wallets/:walletId/freeze-unfreeze
 */
export const freezeUnfreezeWallet = async (req, res) => {
  try {
    const { walletId } = req.params;
    if (!mongoose.isValidObjectId(walletId)) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'Invalid walletId' },
      });
    }

    const schema = Joi.object({
      status: Joi.string().valid('ACTIVE', 'FROZEN', 'CLOSED').required(),
    });
    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: error.details[0].message },
      });
    }

    const wallet = await Wallet.findById(walletId);
    if (!wallet) {
      return res.status(404).json({
        success: false,
        error: { code: 404, message: 'Wallet not found' },
      });
    }

    // A closed wallet is terminal: no further status changes or money moves.
    if (wallet.status === 'CLOSED') {
      return res.status(409).json({
        success: false,
        error: { code: 409, message: 'Cannot operate on a closed wallet' },
      });
    }

    wallet.status = value.status;
    await wallet.save();

    return res.json({ success: true, data: wallet });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Freeze/unfreeze wallet failed');
    return res.status(500).json({
      success: false,
      error: { code: 500, message: 'Internal Server Error' },
    });
  }
};

/**
 * POST /api/v1/admin/wallets/:walletId/reconcile
 *
 * Ledger entries are the audit trail of every fund movement. HOLD and RELEASE
 * are internal transfers between `balance` and `heldBalance`, so they are
 * excluded; every other entry changes total customer funds. The expected
 * total is therefore `sum(CREDIT) - sum(DEBIT)` over non-hold entries and must
 * equal `wallet.balance + wallet.heldBalance`.
 */
export const reconcileWallet = async (req, res) => {
  try {
    const { walletId } = req.params;
    if (!mongoose.isValidObjectId(walletId)) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'Invalid walletId' },
      });
    }

    const wallet = await Wallet.findById(walletId);
    if (!wallet) {
      return res.status(404).json({
        success: false,
        error: { code: 404, message: 'Wallet not found' },
      });
    }

    const totals = await LedgerEntry.aggregate([
      { $match: { walletId: wallet._id } },
      {
        $lookup: {
          from: Transaction.collection.name,
          localField: 'txnId',
          foreignField: 'txnId',
          as: 'txn',
        },
      },
      { $unwind: '$txn' },
      { $match: { 'txn.type': { $nin: ['HOLD', 'RELEASE'] } } },
      {
        $group: {
          _id: '$direction',
          total: { $sum: '$amount' },
          count: { $sum: 1 },
        },
      },
    ]);

    const totalCredit = totals.find((row) => row._id === 'CREDIT')?.total || 0;
    const totalDebit = totals.find((row) => row._id === 'DEBIT')?.total || 0;
    const entryCount = totals.reduce((sum, row) => sum + row.count, 0);

    const calculatedTotal = totalCredit - totalDebit;
    const expectedTotal = wallet.balance + wallet.heldBalance;
    const difference = calculatedTotal - expectedTotal;

    if (Math.abs(difference) > 1) {
      logger.warn(
        { walletId, calculatedTotal, expectedTotal, difference },
        'Wallet reconciliation mismatch detected'
      );
    }

    return res.json({
      success: true,
      data: {
        calculatedTotal,
        expectedTotal,
        walletBalance: wallet.balance,
        heldBalance: wallet.heldBalance,
        difference,
        totalCredits: totalCredit,
        totalDebits: totalDebit,
        entryCount,
        balanced: Math.abs(difference) <= 1,
      },
    });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Reconcile wallet failed');
    return res.status(500).json({
      success: false,
      error: { code: 500, message: 'Internal Server Error' },
    });
  }
};

export default { getAllTransactions, freezeUnfreezeWallet, reconcileWallet };
