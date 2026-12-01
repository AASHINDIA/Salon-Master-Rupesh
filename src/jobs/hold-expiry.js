import { schedule } from 'node-cron';
import { logger } from '../core/logger.js';
import { Transaction, Wallet } from '../models/index.js';

const HOLD_TTL_HOURS = 48;

/**
 * Hold expiry job - runs every 5 minutes
 */
export const startHoldExpiryJob = () => {
  // Run every 5 minutes
  schedule('*/5 * * * *', async () => {
    try {
      logger.info('Hold expiry job started');
      
      await processExpiredHolds();
      
      logger.info('Hold expiry job completed');
    } catch (error) {
      logger.error({ err: error }, 'Hold expiry job failed');
    }
  });
};

/**
 * Process expired holds
 */
const processExpiredHolds = async () => {
  try {
    const expiryThreshold = new Date(Date.now() - HOLD_TTL_HOURS * 60 * 60 * 1000);
    
    // Find holds that are older than TTL and not yet captured/released
    const expiredHolds = await Transaction.find({
      type: 'HOLD',
      status: 'SUCCESS',
      createdAt: { $lt: expiryThreshold },
    });
    
    for (const holdTxn of expiredHolds) {
      await processHoldExpiry(holdTxn);
    }
  } catch (error) {
    logger.error({ err: error }, 'Process expired holds error');
  }
};

/**
 * Process hold expiry
 */
const processHoldExpiry = async (holdTxn) => {
  try {
    // Check if there's a capture transaction
    const captureTxn = await Transaction.findOne({
      type: 'CAPTURE',
      referenceId: holdTxn._id,
      status: 'SUCCESS'
    });
    
    if (captureTxn) {
      logger.info({ holdTxnId: holdTxn._id, captureTxnId: captureTxn.txnId }, 'Hold has been captured');
      return;
    }
    
    // Check if there's a release transaction
    const releaseTxn = await Transaction.findOne({
      type: 'RELEASE',
      referenceId: holdTxn._id,
      status: 'SUCCESS'
    });
    
    if (releaseTxn) {
      logger.info({ holdTxnId: holdTxn._id }, 'Hold already released');
      return;
    }
    
    // Release the hold
    const wallet = await Wallet.findById(holdTxn.walletId);
    if (!wallet) {
      logger.warn({ holdTxnId: holdTxn._id }, 'Wallet not found');
      return;
    }
    
    await wallet.updateOne({
      $inc: { balance: holdTxn.amount, heldBalance: -holdTxn.amount }
    });
    
    // Update hold transaction status
    await Transaction.updateOne(
      { _id: holdTxn._id },
      { $set: { status: 'EXPIRED' } }
    );
    
    logger.info({ holdTxnId: holdTxn._id }, 'Hold expired and released');
  } catch (error) {
    logger.error({ err: error, holdTxnId: holdTxn._id }, 'Hold expiry processing failed');
  }
};