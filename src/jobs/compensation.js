import { schedule } from 'node-cron';
import { Transaction, Wallet, PaymentOrder, LedgerEntry } from '../models/index.js';
import { logger } from '../core/logger.js';
import { reverseTransaction } from '../modules/transaction/service.js';
import { getSession } from '../Config/db.js';

/**
 * Compensation job - runs every 10 minutes to handle failed external calls
 * This handles cases where we debited wallet but external call (Razorpay refund) failed
 */
export const startCompensationJob = () => {
  // Run every 10 minutes
  schedule('*/10 * * * *', async () => {
    try {
      logger.info('Compensation job started');
      
      // Find transactions that need compensation
      await processFailedRefunds();
      await processStuckTransactions();
      
      logger.info('Compensation job completed');
    } catch (error) {
      logger.error({ err: error }, 'Compensation job failed');
    }
  });
};

/**
 * Process failed refunds - where Razorpay refund failed but we already credited wallet
 */
const processFailedRefunds = async () => {
  try {
    // Find payment orders with failed refunds
    const failedRefunds = await PaymentOrder.aggregate([
      { $unwind: '$refunds' },
      { $match: { 'refunds.status': 'FAILED' } },
      { $project: { 
          paymentOrderId: '$_id',
          refundId: '$refunds.refundId',
          refundAmount: '$refunds.amount',
          walletId: 1,
          razorpayPaymentId: 1,
        }
      },
    ]);

    for (const refund of failedRefunds) {
      logger.info({ refundId: refund.refundId }, 'Processing failed refund compensation');
      
      // Check if we already created a compensation entry
      const existingCompensation = await Transaction.findOne({
        referenceId: refund.refundId,
        type: 'DEBIT',
        referenceType: 'COMPENSATION',
      });

      if (existingCompensation) {
        logger.info({ refundId: refund.refundId }, 'Compensation already exists');
        continue;
      }

      // Create compensation debit to reverse the credit we gave
      const session = await getSession();
      session.startTransaction();

      try {
        const wallet = await Wallet.findById(refund.walletId).session(session);
        if (!wallet) {
          logger.warn({ walletId: refund.walletId }, 'Wallet not found for compensation');
          await session.abortTransaction();
          continue;
        }

        // Debit the wallet (reverse the credit from failed refund)
        const updatedWallet = await Wallet.findOneAndUpdate(
          { _id: refund.walletId, balance: { $gte: refund.refundAmount }, status: 'ACTIVE' },
          { $inc: { balance: -refund.refundAmount, version: 1 } },
          { new: true, session }
        );

        if (!updatedWallet) {
          logger.error({ walletId: refund.walletId, amount: refund.refundAmount }, 'Insufficient balance for compensation');
          await session.abortTransaction();
          continue;
        }

        // Create compensation transaction
        const compensationTxn = new Transaction({
          txnId: `COMP_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
          walletId: refund.walletId,
          type: 'DEBIT',
          amount: refund.refundAmount,
          status: 'SUCCESS',
          idempotencyKey: `compensation:${refund.refundId}`,
          referenceType: 'COMPENSATION',
          referenceId: refund.refundId,
          meta: { reason: 'Razorpay refund failed, reversing credit' },
        });

        const ledgerEntry = new LedgerEntry({
          txnId: compensationTxn.txnId,
          walletId: refund.walletId,
          direction: 'DEBIT',
          amount: refund.refundAmount,
          balanceAfter: updatedWallet.balance,
        });

        await compensationTxn.save({ session });
        await ledgerEntry.save({ session });
        await session.commitTransaction();

        logger.info({ refundId: refund.refundId, compensationTxnId: compensationTxn.txnId }, 'Compensation completed');
      } catch (error) {
        await session.abortTransaction();
        logger.error({ err: error, refundId: refund.refundId }, 'Compensation failed');
      } finally {
        await session.endSession();
      }
    }
  } catch (error) {
    logger.error({ err: error }, 'Process failed refunds error');
  }
};

/**
 * Process stuck transactions - PENDING transactions older than 1 hour
 */
const processStuckTransactions = async () => {
  try {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    
    const stuckTxns = await Transaction.find({
      status: 'PENDING',
      createdAt: { $lt: oneHourAgo },
      type: { $in: ['TOPUP', 'DEBIT', 'CREDIT', 'REFUND'] },
    }).limit(100);

    for (const txn of stuckTxns) {
      logger.warn({ txnId: txn.txnId, type: txn.type, age: Date.now() - txn.createdAt }, 'Found stuck transaction');
      
      // For TOPUP, check if payment was actually captured
      if (txn.type === 'TOPUP' && txn.referenceId) {
        const paymentOrder = await PaymentOrder.findOne({ referenceId: txn.referenceId });
        if (paymentOrder) {
          if (paymentOrder.status === 'PAID') {
            // Payment was successful, settle it
            logger.info({ txnId: txn.txnId }, 'Stuck TOPUP was actually paid, settling');
            const session = await getSession();
            session.startTransaction();
            try {
              const { settlePayment } = await import('../modules/payment/service.js');
              await settlePayment(paymentOrder, paymentOrder.razorpayPaymentId, session);
              await session.commitTransaction();
            } catch (error) {
              await session.abortTransaction();
              logger.error({ err: error, txnId: txn.txnId }, 'Failed to settle stuck TOPUP');
            } finally {
              await session.endSession();
            }
          } else if (paymentOrder.status === 'FAILED' || paymentOrder.status === 'EXPIRED') {
            // Mark transaction as failed
            const session = await getSession();
            session.startTransaction();
            try {
              txn.status = 'FAILED';
              txn.failureReason = `Payment ${paymentOrder.status}`;
              await txn.save({ session });
              await session.commitTransaction();
            } catch (error) {
              await session.abortTransaction();
            } finally {
              await session.endSession();
            }
          }
        }
      }
    }
  } catch (error) {
    logger.error({ err: error }, 'Process stuck transactions error');
  }
};