import { Wallet, Transaction, LedgerEntry } from '../../models/index.js';
import { authenticate } from '../../core/auth.js';
import { authorizeRole } from '../../core/auth.js';
import Joi from 'joi';
import { logger } from '../../core/logger.js';

/**
 * Get all transactions
 */
export const getAllTransactions = async (req, res) => {
  try {
    const { cursor, limit = 50 } = req.query;
    const query = {};
    
    if (cursor) {
      query._id = { $lt: cursor };
    }
    
    const transactions = await Transaction.find(query)
      .sort({ createdAt: -1 })
      .limit(parseInt(limit) + 1)
      .lean();
    
    const hasMore = transactions.length > limit;
    const data = hasMore ? transactions.slice(0, -1) : transactions;
    
    res.json({
      success: true,
      data,
      hasMore,
      nextCursor: hasMore ? data[data.length - 1]._id : null,
    });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Get all transactions failed');
    res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
};

/**
 * Freeze/unfreeze wallet
 */
export const freezeUnfreezeWallet = async (req, res) => {
  try {
    const { walletId } = req.params;
    const { status } = req.body;
    
    const schema = Joi.object({
      status: Joi.string().valid('ACTIVE', 'FROZEN', 'CLOSED').required(),
    });
    
    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({ success: false, error: { code: 400, message: error.details[0].message } });
    }
    
    const wallet = await Wallet.findById(walletId);
    if (!wallet) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Wallet not found' } });
    }
    
    // Block operations on closed wallet
    if (wallet.status === 'CLOSED') {
      return res.status(400).json({ success: false, error: { code: 400, message: 'Cannot operate on closed wallet' } });
    }
    
    wallet.status = value.status;
    await wallet.save();
    
    res.json({ success: true, data: wallet });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Freeze/unfreeze wallet failed');
    res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

/**
 * Reconcile wallet
 */
export const reconcileWallet = async (req, res) => {
  try {
    const walletId = req.params.walletId;
    
    const wallet = await Wallet.findById(walletId);
    if (!wallet) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Wallet not found' } });
    }
    
    // Get all ledger entries for this wallet
    const ledgerEntries = await LedgerEntry.find({ walletId }).sort({ createdAt: 1 });
    
    // Calculate total debits and credits
    let totalDebit = 0;
    let totalCredit = 0;
    
    ledgerEntries.forEach(entry => {
      if (entry.direction === 'DEBIT') {
        totalDebit += entry.amount;
      } else if (entry.direction === 'CREDIT') {
        totalCredit += entry.amount;
      }
    });
    
    const calculatedBalance = totalCredit - totalDebit;
    const balanceDifference = calculatedBalance - wallet.balance;
    
    if (Math.abs(balanceDifference) > 1) {
      logger.warn({ walletId, calculatedBalance, walletBalance: wallet.balance, difference: balanceDifference }, 'Balance mismatch detected');
    }
    
    res.json({
      success: true,
      data: {
        calculatedBalance,
        walletBalance: wallet.balance,
        difference: balanceDifference,
        totalDebits: totalDebit,
        totalCredits: totalCredit,
        entryCount: ledgerEntries.length,
      },
    });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Reconcile wallet failed');
    res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

export default { getAllTransactions, freezeUnfreezeWallet, reconcileWallet };