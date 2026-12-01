import { Wallet, Transaction, LedgerEntry, User } from '../../models/index.js';
import { getSession } from '../../Config/db.js';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../../core/logger.js';
import { addToOutbox } from '../../jobs/outbox.js';

/**
 * Credit wallet atomically
 */
export const creditWallet = async (walletId, amount, txnId, session, meta = {}) => {
  // Credit: add to balance (no conditional check needed for credit)
  const wallet = await Wallet.findOneAndUpdate(
    { _id: walletId, status: 'ACTIVE' },
    { $inc: { balance: amount, version: 1 } },
    { new: true, session }
  );

  if (!wallet) {
    throw new Error('Wallet not found or not active');
  }

  // Create transaction
  const txn = new Transaction({
    txnId: uuidv4(),
    walletId,
    type: 'CREDIT',
    amount,
    status: 'SUCCESS',
    idempotencyKey: meta.idempotencyKey,
    referenceType: meta.referenceType,
    referenceId: meta.referenceId,
    ...(meta.reversalOf && { reversalOf: meta.reversalOf }),
    ...(meta.failureReason && { failureReason: meta.failureReason }),
  });

  // Insert ledger entry (CREDIT)
  const ledgerEntry = new LedgerEntry({
    txnId: txn.txnId,
    walletId,
    direction: 'CREDIT',
    amount,
    balanceAfter: wallet.balance,
  });

  await ledgerEntry.save({ session });
  await txn.save({ session });

  // Write to outbox for notification
  await addOutboxNotification(txn, wallet, session, meta);

  return { wallet, txn, ledgerEntry };
};

/**
 * Debit wallet atomically
 */
export const debitWallet = async (walletId, amount, txnId, session, meta = {}) => {
  // Conditional update: only deduct if balance >= amount and wallet is ACTIVE
  const wallet = await Wallet.findOneAndUpdate(
    { _id: walletId, balance: { $gte: amount }, status: 'ACTIVE' },
    { $inc: { balance: -amount, version: 1 } },
    { new: true, session }
  );

  if (!wallet) {
    throw new Error('Insufficient funds or wallet not active');
  }

  const txn = new Transaction({
    txnId: uuidv4(),
    walletId,
    type: 'DEBIT',
    amount,
    status: 'SUCCESS',
    idempotencyKey: meta.idempotencyKey,
    referenceType: meta.referenceType,
    referenceId: meta.referenceId,
    ...(meta.reversalOf && { reversalOf: meta.reversalOf }),
  });

  const ledgerEntry = new LedgerEntry({
    txnId: txn.txnId,
    walletId,
    direction: 'DEBIT',
    amount,
    balanceAfter: wallet.balance,
  });

  await ledgerEntry.save({ session });
  await txn.save({ session });

  // Write to outbox for notification
  await addOutboxNotification(txn, wallet, session, meta);

  return { wallet, txn, ledgerEntry };
};

/**
 * Hold amount in wallet (moves balance to heldBalance)
 */
export const holdWallet = async (walletId, amount, txnId, session, meta = {}) => {
  const wallet = await Wallet.findOneAndUpdate(
    { _id: walletId, balance: { $gte: amount }, status: 'ACTIVE' },
    { $inc: { balance: -amount, heldBalance: amount, version: 1 } },
    { new: true, session }
  );

  if (!wallet) {
    throw new Error('Insufficient funds or wallet not active');
  }

  const txn = new Transaction({
    txnId: uuidv4(),
    walletId,
    type: 'HOLD',
    amount,
    status: 'SUCCESS',
    idempotencyKey: meta.idempotencyKey,
    referenceType: meta.referenceType,
    referenceId: meta.referenceId,
    ...(meta.reversalOf && { reversalOf: meta.reversalOf }),
  });

  const ledgerEntry = new LedgerEntry({
    txnId: txn.txnId,
    walletId,
    direction: 'DEBIT',
    amount,
    balanceAfter: wallet.balance,
  });

  await ledgerEntry.save({ session });
  await txn.save({ session });

  // Write to outbox for notification
  await addOutboxNotification(txn, wallet, session, meta);

  return { wallet, txn, ledgerEntry };
};

/**
 * Release hold (returns balance from heldBalance to balance)
 */
export const releaseHold = async (walletId, amount, holdTxnId, session, meta = {}) => {
  const wallet = await Wallet.findOneAndUpdate(
    { _id: walletId, heldBalance: { $gte: amount }, status: 'ACTIVE' },
    { $inc: { balance: amount, heldBalance: -amount, version: 1 } },
    { new: true, session }
  );

  if (!wallet) {
    throw new Error('Insufficient held balance or wallet not active');
  }

  const txn = new Transaction({
    txnId: uuidv4(),
    walletId,
    type: 'RELEASE',
    amount,
    status: 'SUCCESS',
    idempotencyKey: meta.idempotencyKey,
    referenceType: meta.referenceType || 'HOLD',
    referenceId: holdTxnId,
    ...(meta.reversalOf && { reversalOf: meta.reversalOf }),
  });

  const ledgerEntry = new LedgerEntry({
    txnId: txn.txnId,
    walletId,
    direction: 'CREDIT',
    amount,
    balanceAfter: wallet.balance,
  });

  await ledgerEntry.save({ session });
  await txn.save({ session });

  // Write to outbox for notification
  await addOutboxNotification(txn, wallet, session, meta);

  return { wallet, txn, ledgerEntry };
};

/**
 * Capture a hold (finalizes as debit)
 */
export const captureHold = async (walletId, holdTxnId, captureAmount, session, meta = {}) => {
  // Find the hold transaction
  const holdTxn = await Transaction.findOne({
    walletId,
    type: 'HOLD',
    _id: holdTxnId,
    status: 'SUCCESS',
  }).session(session);

  if (!holdTxn) {
    throw new Error('Hold transaction not found');
  }

  // Debit from held balance (move from held to captured)
  const wallet = await Wallet.findOneAndUpdate(
    { _id: walletId, heldBalance: { $gte: captureAmount }, status: 'ACTIVE' },
    { $inc: { heldBalance: -captureAmount, version: 1 } },
    { new: true, session }
  );

  if (!wallet) {
    throw new Error('Insufficient held balance or wallet not active');
  }

  const captureTxnId = uuidv4();
  const captureTxn = new Transaction({
    txnId: captureTxnId,
    walletId,
    type: 'CAPTURE',
    amount: captureAmount,
    status: 'SUCCESS',
    idempotencyKey: meta.idempotencyKey,
    referenceType: 'HOLD',
    referenceId: holdTxn.txnId,
    ...(meta.reversalOf && { reversalOf: meta.reversalOf }),
  });

  const ledgerEntry = new LedgerEntry({
    txnId: captureTxnId,
    walletId,
    direction: 'DEBIT',
    amount: captureAmount,
    balanceAfter: wallet.balance,
  });

  await ledgerEntry.save({ session });
  await captureTxn.save({ session });

  // Write to outbox for notification
  await addOutboxNotification(captureTxn, wallet, session, meta);

  return { wallet, captureTxn, ledgerEntry };
};

/**
 * Transfer between wallets
 */
export const transferBetweenWallets = async (
  fromWalletId, toWalletId, amount, txnId, session, meta = {}
) => {
  // Block self-transfer
  if (fromWalletId.equals(toWalletId)) {
    throw new Error('Self-transfer not allowed');
  }

  // Lock wallets in sorted order to avoid deadlocks
  const sortedIds = [fromWalletId, toWalletId].sort((a, b) => a.toString().localeCompare(b.toString()));
  const walletFrom = await Wallet.findOne({ _id: sortedIds[0], status: 'ACTIVE' }).session(session);
  const walletTo = await Wallet.findOne({ _id: sortedIds[1], status: 'ACTIVE' }).session(session);

  if (!walletFrom || !walletTo) {
    throw new Error('One or both wallets not found or not active');
  }

  // Check sufficient funds
  if (walletFrom.balance < amount) {
    throw new Error('Insufficient funds');
  }

  // Debit from source
  const debitResult = await debitWallet(fromWalletId, amount, uuidv4(), session, {
    ...meta,
    referenceType: 'TRANSFER',
    referenceId: toWalletId.toString(),
  });

  // Credit to destination
  const creditResult = await creditWallet(toWalletId, amount, uuidv4(), session, {
    ...meta,
    referenceType: 'TRANSFER',
    referenceId: fromWalletId.toString(),
  });

  // Update debit transaction with transfer reference
  debitResult.txn.referenceId = toWalletId.toString();
  await debitResult.txn.save({ session });

  // Update credit transaction with transfer reference
  creditResult.txn.referenceId = fromWalletId.toString();
  await creditResult.txn.save({ session });

  return { 
    fromWallet: debitResult.wallet, 
    toWallet: creditResult.wallet,
    debitTxn: debitResult.txn,
    creditTxn: creditResult.txn,
  };
};

/**
 * Add outbox notification with user details
 */
const addOutboxNotification = async (txn, wallet, session, meta) => {
  const eventType = mapTxnTypeToEvent(txn.type);
  
  // Get user for email/phone
  const user = await User.findById(wallet.userId).session(session);
  if (!user) {
    logger.warn({ walletId: wallet._id }, 'User not found for notification');
    return;
  }
  
  const channels = ['EMAIL'];
  if (user.whatsappOptIn) {
    channels.push('WHATSAPP');
  }
  
  // Build notification payload
  const notificationData = {
    name: user.name,
    amount: txn.amount,
    balance: wallet.balance,
    txnId: txn.txnId,
    referenceType: txn.referenceType,
    referenceId: txn.referenceId,
    ...meta,
  };
  
  const payload = {
    email: user.email,
    phone: user.phone,
    subject: getNotificationSubject(eventType),
    template: eventType,
    data: notificationData,
  };
  
  await addToOutbox(eventType, payload, channels, session);
};

/**
 * Get notification subject based on event type
 */
const getNotificationSubject = (eventType) => {
  const subjects = {
    TOPUP_SUCCESS: 'Wallet Top-up Successful',
    TOPUP_FAILED: 'Wallet Top-up Failed',
    DEBIT: 'Wallet Debit Notification',
    CREDIT: 'Wallet Credit Notification',
    TRANSFER_SENT: 'Transfer Sent',
    TRANSFER_RECEIVED: 'Transfer Received',
    REFUND: 'Refund Processed',
    REVERSAL: 'Transaction Reversed',
    HOLD: 'Amount Held',
    RELEASE: 'Hold Released',
    CAPTURE: 'Hold Captured',
  };
  return subjects[eventType] || 'Wallet Notification';
};

export const mapTxnTypeToEvent = (type) => {
  const map = {
    'TOPUP': 'TOPUP_SUCCESS',
    'DEBIT': 'DEBIT',
    'CREDIT': 'CREDIT',
    'TRANSFER': 'TRANSFER_SENT',
    'REFUND': 'REFUND',
    'REVERSAL': 'REVERSAL',
    'HOLD': 'HOLD',
    'RELEASE': 'RELEASE',
    'CAPTURE': 'CAPTURE',
  };
  return map[type] || 'UNKNOWN';
};