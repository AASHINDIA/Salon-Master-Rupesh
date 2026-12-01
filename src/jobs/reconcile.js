import { schedule } from 'node-cron';
import { LedgerEntry, Wallet } from '../models/index.js';
import { logger } from '../core/logger.js';

/**
 * Reconciliation job - runs daily at 2 AM
 */
export const startReconciliationJob = () => {
  // Run daily at 2 AM
  schedule('0 2 * * *', async () => {
    try {
      logger.info('Reconciliation job started');
      
      // Find all active wallets
      const wallets = await Wallet.find({ status: 'ACTIVE' }).select('_id');
      
      for (const wallet of wallets) {
        await processWalletReconciliation(wallet._id);
      }
      
      logger.info('Reconciliation job completed');
    } catch (error) {
      logger.error({ err: error }, 'Reconciliation job failed');
    }
  });
};

/**
 * Process wallet reconciliation
 */
const processWalletReconciliation = async (walletId) => {
  try {
    // Get ledger entries for this wallet
    const entries = await LedgerEntry.find({ walletId }).sort({ createdAt: 1 });
    
    let totalDebit = 0;
    let totalCredit = 0;
    
    entries.forEach(entry => {
      if (entry.direction === 'DEBIT') {
        totalDebit += entry.amount;
      } else if (entry.direction === 'CREDIT') {
        totalCredit += entry.amount;
      }
    });
    
    // Get wallet balance
    const wallet = await Wallet.findById(walletId);
    if (!wallet) {
      logger.warn({ walletId }, 'Wallet not found for reconciliation');
      return;
    }
    
    const calculatedBalance = totalCredit - totalDebit;
    const balanceDifference = calculatedBalance - wallet.balance;
    
    // Log reconciliation result
    logger.info({
      walletId,
      calculatedBalance,
      walletBalance: wallet.balance,
      difference: balanceDifference,
      totalDebit,
      totalCredit,
      entries: entries.length
    }, 'Reconciliation completed');
    
    // If there's a significant difference, log it
    if (Math.abs(balanceDifference) > 1) {
      logger.warn({
        walletId,
        calculatedBalance,
        walletBalance: wallet.balance,
        difference: balanceDifference,
        totalDebit,
        totalCredit,
        entries: entries.length
      }, 'Significant balance difference detected');
    }
  } catch (error) {
    logger.error({ err: error, walletId }, 'Reconciliation failed');
  }
};