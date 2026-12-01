import { Wallet, Transaction } from '../../models/index.js';
import { getSession } from '../../Config/db.js';
import { logger } from '../../core/logger.js';
import { 
  creditWallet as svcCreditWallet, 
  debitWallet as svcDebitWallet, 
  holdWallet as svcHoldWallet, 
  releaseHold as svcReleaseHold, 
  captureHold as svcCaptureHold, 
  transferBetweenWallets 
} from './service.js';
import { v4 as uuidv4 } from 'uuid';

/**
 * Get wallet balance
 */
export const getWallet = async (req, res) => {
  try {
    const wallet = await Wallet.findOne({ userId: req.user.id });
    if (!wallet) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Wallet not found' } });
    }
    res.json({ success: true, data: wallet });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Get wallet failed');
    res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
};

/**
 * Debit wallet
 */
export const debitWallet = async (req, res) => {
  try {
    const { amount, idempotencyKey } = req.body;
    const wallet = await Wallet.findOne({ userId: req.user.id });
    
    const session = await getSession();
    session.startTransaction();
    
    try {
      const result = await svcDebitWallet(wallet._id, amount, uuidv4(), session, {
        idempotencyKey,
        referenceType: 'MANUAL',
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
    logger.error({ err: error, requestId: req.id }, 'Debit wallet failed');
    res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

/**
 * Credit wallet
 */
export const creditWallet = async (req, res) => {
  try {
    const { amount, idempotencyKey } = req.body;
    const wallet = await Wallet.findOne({ userId: req.user.id });
    
    const session = await getSession();
    session.startTransaction();
    
    try {
      const result = await svcCreditWallet(wallet._id, amount, uuidv4(), session, {
        idempotencyKey,
        referenceType: 'MANUAL',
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
    logger.error({ err: error, requestId: req.id }, 'Credit wallet failed');
    res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

/**
 * Transfer between wallets
 */
export const transferWallet = async (req, res) => {
  try {
    const { amount, toWalletId, idempotencyKey } = req.body;
    const fromWallet = await Wallet.findOne({ userId: req.user.id });
    const toWallet = await Wallet.findOne({ _id: toWalletId });
    
    if (!toWallet) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Target wallet not found' } });
    }
    
    const session = await getSession();
    session.startTransaction();
    
    try {
      const result = await transferBetweenWallets(
        fromWallet._id, 
        toWallet._id, 
        amount, 
        uuidv4(), 
        session, 
        { idempotencyKey }
      );
      
      await session.commitTransaction();
      res.json({ success: true, data: result });
    } catch (error) {
      await session.abortTransaction();
      throw error;
    } finally {
      await session.endSession();
    }
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Transfer wallet failed');
    res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

/**
 * Hold amount in wallet
 */
export const holdWallet = async (req, res) => {
  try {
    const { amount, idempotencyKey } = req.body;
    const wallet = await Wallet.findOne({ userId: req.user.id });
    
    const session = await getSession();
    session.startTransaction();
    
    try {
      const result = await svcHoldWallet(wallet._id, amount, uuidv4(), session, {
        idempotencyKey,
        referenceType: 'MANUAL',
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
    logger.error({ err: error, requestId: req.id }, 'Hold wallet failed');
    res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

/**
 * Release hold
 */
export const releaseHold = async (req, res) => {
  try {
    const { holdTxnId, amount, idempotencyKey } = req.body;
    const wallet = await Wallet.findOne({ userId: req.user.id });
    
    const session = await getSession();
    session.startTransaction();
    
    try {
      const result = await svcReleaseHold(wallet._id, amount, holdTxnId, session, {
        idempotencyKey,
        referenceType: 'HOLD',
        referenceId: holdTxnId,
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
    logger.error({ err: error, requestId: req.id }, 'Release hold failed');
    res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

/**
 * Capture hold
 */
export const captureHold = async (req, res) => {
  try {
    const { holdTxnId, amount, idempotencyKey } = req.body;
    const wallet = await Wallet.findOne({ userId: req.user.id });
    
    const session = await getSession();
    session.startTransaction();
    
    try {
      const result = await svcCaptureHold(wallet._id, holdTxnId, amount, session, {
        idempotencyKey,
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
    logger.error({ err: error, requestId: req.id }, 'Capture hold failed');
    res.status(500).json({ success: false, error: { code: 500, message: error.message } });
  }
};

/**
 * Get transaction history
 */
export const getTransactions = async (req, res) => {
  try {
    const { cursor, limit = 20 } = req.query;
    const wallet = await Wallet.findOne({ userId: req.user.id });
    
    const query = { walletId: wallet._id };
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
    logger.error({ err: error, requestId: req.id }, 'Get transactions failed');
    res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
};

/**
 * Get transaction by ID
 */
export const getTransaction = async (req, res) => {
  try {
    const { id } = req.params;
    const wallet = await Wallet.findOne({ userId: req.user.id });
    
    const transaction = await Transaction.findOne({ _id: id, walletId: wallet._id });
    if (!transaction) {
      return res.status(404).json({ success: false, error: { code: 404, message: 'Transaction not found' } });
    }
    
    res.json({ success: true, data: transaction });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Get transaction failed');
    res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
};