import mongoose from 'mongoose';
import { Wallet, Transaction, LedgerEntry } from '../../models/index.js';
import MainUser from '../../Modal/Users/User.js';
import {
  creditWallet,
  debitWallet,
} from '../wallet/service.js';
import { withTransaction, isDuplicateKeyError, findAfterDuplicate } from '../../core/transaction.js';
import { v4 as uuidv4 } from 'uuid';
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

const shapeWallet = (wallet, user) => ({
  _id: wallet._id,
  walletId: wallet._id,
  userId: wallet.userId,
  userName: user?.name || 'Unknown User',
  userEmail: user?.email || '',
  userPhone: user?.whatsapp_number || user?.phone || '',
  balance: wallet.balance,
  heldBalance: wallet.heldBalance,
  currency: wallet.currency,
  status: wallet.status,
  version: wallet.version,
  limits: wallet.limits,
  createdAt: wallet.createdAt,
  updatedAt: wallet.updatedAt,
});

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * GET /api/v1/admin/wallets
 * Paginated, searchable list of every wallet with its owner details.
 * Query: ?search=&status=ACTIVE|FROZEN|CLOSED&page=1&limit=20
 */
export const getAllWallets = async (req, res) => {
  try {
    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
    const { search, status } = req.query;

    const filter = {};
    if (status && ['ACTIVE', 'FROZEN', 'CLOSED'].includes(status)) {
      filter.status = status;
    }

    if (search && String(search).trim()) {
      const term = String(search).trim();
      const regex = { $regex: escapeRegex(term), $options: 'i' };

      // Match owners by name / email / phone, then restrict wallets to them.
      const owners = await MainUser.find({
        $or: [{ name: regex }, { email: regex }, { whatsapp_number: regex }],
      })
        .select('_id')
        .limit(500)
        .lean();

      const ownerIds = owners.map((o) => o._id);
      const or = [{ userId: { $in: ownerIds } }];
      if (mongoose.isValidObjectId(term)) or.push({ _id: term });
      filter.$or = or;
    }

    const [wallets, total] = await Promise.all([
      Wallet.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Wallet.countDocuments(filter),
    ]);

    const userIds = wallets.map((w) => w.userId);
    const users = await MainUser.find({ _id: { $in: userIds } })
      .select('name email whatsapp_number phone')
      .lean();
    const userMap = new Map(users.map((u) => [String(u._id), u]));

    const data = wallets.map((w) => shapeWallet(w, userMap.get(String(w.userId))));

    return res.json({
      success: true,
      total,
      page,
      pages: Math.ceil(total / limit) || 0,
      data,
    });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Get all wallets failed');
    return res.status(500).json({
      success: false,
      error: { code: 500, message: 'Internal Server Error' },
    });
  }
};

/**
 * GET /api/v1/admin/wallets/stats
 * Dashboard totals across all wallets.
 */
export const getWalletStats = async (req, res) => {
  try {
    const [statusRows, totals, totalTransactions] = await Promise.all([
      Wallet.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      Wallet.aggregate([
        {
          $group: {
            _id: null,
            totalBalance: { $sum: '$balance' },
            totalHeldBalance: { $sum: '$heldBalance' },
          },
        },
      ]),
      Transaction.countDocuments({}),
    ]);

    const byStatus = statusRows.reduce((acc, row) => {
      acc[row._id] = row.count;
      return acc;
    }, {});

    const totalWallets = statusRows.reduce((sum, row) => sum + row.count, 0);
    const agg = totals[0] || { totalBalance: 0, totalHeldBalance: 0 };

    return res.json({
      success: true,
      data: {
        totalWallets,
        activeWallets: byStatus.ACTIVE || 0,
        frozenWallets: byStatus.FROZEN || 0,
        closedWallets: byStatus.CLOSED || 0,
        totalBalance: agg.totalBalance || 0,
        totalHeldBalance: agg.totalHeldBalance || 0,
        totalTransactions,
      },
    });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Get wallet stats failed');
    return res.status(500).json({
      success: false,
      error: { code: 500, message: 'Internal Server Error' },
    });
  }
};

/**
 * GET /api/v1/admin/wallets/:walletId
 * Single wallet + owner details.
 */
export const getWalletById = async (req, res) => {
  try {
    const { walletId } = req.params;
    if (!mongoose.isValidObjectId(walletId)) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'Invalid walletId' },
      });
    }

    const wallet = await Wallet.findById(walletId).lean();
    if (!wallet) {
      return res.status(404).json({
        success: false,
        error: { code: 404, message: 'Wallet not found' },
      });
    }

    const user = await MainUser.findById(wallet.userId)
      .select('name email whatsapp_number phone')
      .lean();

    return res.json({ success: true, data: shapeWallet(wallet, user) });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Get wallet by id failed');
    return res.status(500).json({
      success: false,
      error: { code: 500, message: 'Internal Server Error' },
    });
  }
};

/**
 * GET /api/v1/admin/wallets/:walletId/transactions
 * Cursor-paginated ledger feed for one wallet.
 */
export const getWalletTransactions = async (req, res) => {
  try {
    const { walletId } = req.params;
    if (!mongoose.isValidObjectId(walletId)) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'Invalid walletId' },
      });
    }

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

    const wallet = await Wallet.findById(walletId).select('_id').lean();
    if (!wallet) {
      return res.status(404).json({
        success: false,
        error: { code: 404, message: 'Wallet not found' },
      });
    }

    const query = { walletId: wallet._id };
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
    logger.error({ err: error, requestId: req.id }, 'Get wallet transactions failed');
    return res.status(500).json({
      success: false,
      error: { code: 500, message: 'Internal Server Error' },
    });
  }
};

/**
 * POST /api/v1/admin/wallets/:walletId/adjust
 * Admin credit/debit on a user's wallet, recorded atomically in the ledger.
 * Body: { direction: 'CREDIT'|'DEBIT', amount (paise), reason, idempotencyKey }
 */
export const adjustWalletBalance = async (req, res) => {
  try {
    const { walletId } = req.params;
    if (!mongoose.isValidObjectId(walletId)) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: 'Invalid walletId' },
      });
    }

    const schema = Joi.object({
      direction: Joi.string().valid('CREDIT', 'DEBIT').required(),
      amount: Joi.number().integer().positive().max(100000000).required(),
      reason: Joi.string().min(3).max(300).required(),
      idempotencyKey: Joi.string().required(),
    });
    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({
        success: false,
        error: { code: 400, message: error.details[0].message },
      });
    }

    const wallet = await Wallet.findById(walletId).lean();
    if (!wallet) {
      return res.status(404).json({
        success: false,
        error: { code: 404, message: 'Wallet not found' },
      });
    }
    if (wallet.status !== 'ACTIVE') {
      return res.status(409).json({
        success: false,
        error: { code: 409, message: `Wallet is ${wallet.status} and cannot be adjusted` },
      });
    }
    if (wallet.limits?.perTxnMax && value.amount > wallet.limits.perTxnMax) {
      return res.status(400).json({
        success: false,
        error: {
          code: 400,
          message: `Amount exceeds per-transaction limit of ${wallet.limits.perTxnMax} paise`,
        },
      });
    }
    if (
      value.direction === 'CREDIT' &&
      wallet.limits?.maxBalance &&
      wallet.balance + value.amount > wallet.limits.maxBalance
    ) {
      return res.status(400).json({
        success: false,
        error: {
          code: 400,
          message: `Credit would exceed the wallet's maximum balance of ${wallet.limits.maxBalance} paise`,
        },
      });
    }

    const adminId = req.user?._id || req.user?.id || null;

    // Idempotent replay: same key never moves money twice.
    const existing = await Transaction.findOne({
      walletId: wallet._id,
      idempotencyKey: value.idempotencyKey,
    }).lean();
    if (existing) {
      if (existing.status !== 'SUCCESS') {
        return res.status(409).json({
          success: false,
          error: { code: 409, message: `Transaction is already ${String(existing.status).toLowerCase()}` },
        });
      }
      const currentWallet = await Wallet.findById(wallet._id).lean();
      return res.json({
        success: true,
        data: { wallet: currentWallet, txn: existing, idempotentReplay: true },
      });
    }

    const meta = {
      idempotencyKey: value.idempotencyKey,
      referenceType: 'MANUAL',
      referenceId: `ADMIN_ADJUST:${adminId || 'system'}`,
      meta: {
        reason: value.reason,
        adminId: adminId ? String(adminId) : null,
        source: 'admin_adjustment',
      },
    };

    let result;
    try {
      result = await withTransaction(async (session) => {
        const fresh = await Wallet.findById(wallet._id).session(session);
        if (!fresh) throw new Error('Wallet not found');
        if (value.direction === 'CREDIT') {
          return creditWallet(fresh._id, value.amount, uuidv4(), session, meta);
        }
        return debitWallet(fresh._id, value.amount, uuidv4(), session, meta);
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const replay = await findAfterDuplicate(() =>
          Transaction.findOne({ walletId, idempotencyKey: value.idempotencyKey }).lean()
        );
        if (replay?.status === 'SUCCESS') {
          const currentWallet = await Wallet.findById(walletId).lean();
          return res.json({
            success: true,
            data: { wallet: currentWallet, txn: replay, idempotentReplay: true },
          });
        }
      }
      const message = error?.message || 'Internal Server Error';
      if (/Insufficient funds/i.test(message)) {
        return res.status(422).json({ success: false, error: { code: 422, message } });
      }
      if (/not active|not found/i.test(message)) {
        return res.status(409).json({ success: false, error: { code: 409, message } });
      }
      throw error;
    }

    await MainUser.findById(wallet.userId)
      .select('name email whatsapp_number phone')
      .lean()
      .then((user) => {
        result.user = user || null;
      });

    return res.json({
      success: true,
      data: {
        wallet: shapeWallet(result.wallet, result.user),
        txn: result.txn,
        ledgerEntry: result.ledgerEntry,
      },
    });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Adjust wallet failed');
    return res.status(500).json({
      success: false,
      error: { code: 500, message: 'Internal Server Error' },
    });
  }
};

export default {
  getAllTransactions,
  freezeUnfreezeWallet,
  reconcileWallet,
  getAllWallets,
  getWalletStats,
  getWalletById,
  getWalletTransactions,
  adjustWalletBalance,
};
