import { Wallet, Transaction, LedgerEntry, User } from '../../models/index.js';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../../core/logger.js';
import { addToOutbox } from '../../jobs/outbox.js';
import MainUser from '../../Modal/Users/User.js';
import mongoose from 'mongoose';

export const TRANSACTION_TYPES = [
  'TOPUP',
  'DEBIT',
  'CREDIT',
  'TRANSFER',
  'REFUND',
  'REVERSAL',
  'HOLD',
  'RELEASE',
  'CAPTURE',
];

const assertPositiveAmount = (amount) => {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error('Invalid amount');
  }
};

const assertIdempotencyKey = (idempotencyKey) => {
  if (!idempotencyKey) {
    throw new Error('idempotencyKey is required');
  }
};

/**
 * Resolve the transaction type for a money movement.
 *
 * `debitWallet`/`creditWallet` keep their canonical direction (DEBIT/CREDIT)
 * unless the caller explicitly asks for a different type (e.g. TOPUP, REFUND,
 * REVERSAL). Only the documented enum is accepted so a typo cannot create
 * unqueryable transactions.
 */
const resolveTransactionType = (requested, fallback) => {
  if (requested === undefined || requested === null || requested === '') {
    return fallback;
  }
  const normalized = String(requested).toUpperCase();
  if (!TRANSACTION_TYPES.includes(normalized)) {
    throw new Error(`Invalid transaction type: ${requested}`);
  }
  return normalized;
};

/**
 * Credit wallet atomically
 */
export const creditWallet = async (walletId, amount, txnId, session, meta = {}) => {
  assertPositiveAmount(amount);
  assertIdempotencyKey(meta.idempotencyKey);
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
    type: resolveTransactionType(meta.type, 'CREDIT'),
    amount,
    status: 'SUCCESS',
    idempotencyKey: meta.idempotencyKey,
    referenceType: meta.referenceType,
    referenceId: meta.referenceId,
    ...(meta.reversalOf && { reversalOf: meta.reversalOf }),
    ...(meta.failureReason && { failureReason: meta.failureReason }),
    ...(meta.meta && { meta: meta.meta }),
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
  assertPositiveAmount(amount);
  assertIdempotencyKey(meta.idempotencyKey);
  // Conditional update: only deduct if balance >= amount and wallet is ACTIVE
  const wallet = await Wallet.findOneAndUpdate(
    { _id: walletId, balance: { $gte: amount }, status: 'ACTIVE' },
    { $inc: { balance: -amount, version: 1 } },
    { new: true, session }
  );

  if (!wallet) {
    const existing = await Wallet.findById(walletId).session(session).lean();
    if (!existing) throw new Error('Wallet not found');
    if (existing.status !== 'ACTIVE') throw new Error('Wallet not found or not active');
    throw new Error('Insufficient funds');
  }

  const txn = new Transaction({
    txnId: uuidv4(),
    walletId,
    type: resolveTransactionType(meta.type, 'DEBIT'),
    amount,
    status: 'SUCCESS',
    idempotencyKey: meta.idempotencyKey,
    referenceType: meta.referenceType,
    referenceId: meta.referenceId,
    ...(meta.reversalOf && { reversalOf: meta.reversalOf }),
    ...(meta.meta && { meta: meta.meta }),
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
  assertPositiveAmount(amount);
  assertIdempotencyKey(meta.idempotencyKey);
  const wallet = await Wallet.findOneAndUpdate(
    { _id: walletId, balance: { $gte: amount }, status: 'ACTIVE' },
    { $inc: { balance: -amount, heldBalance: amount, version: 1 } },
    { new: true, session }
  );

  if (!wallet) {
    const existing = await Wallet.findById(walletId).session(session).lean();
    if (!existing) throw new Error('Wallet not found');
    if (existing.status !== 'ACTIVE') throw new Error('Wallet not found or not active');
    throw new Error('Insufficient funds');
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
 * Resolve a hold transaction by `_id` or `txnId`, scoped to the wallet.
 */
const resolveHoldTxn = async (walletId, holdRef, session) => {
  if (!holdRef) throw new Error('Invalid hold transaction id');

  // `holdRef` may be either the Mongo `_id` (ObjectId) or the public `txnId`
  // (a UUID). Only add the `_id` clause when it is a valid ObjectId so a UUID
  // does not trigger a cast error.
  const clauses = [{ txnId: String(holdRef) }];
  if (mongoose.isValidObjectId(holdRef)) clauses.push({ _id: holdRef });

  const holdTxn = await Transaction.findOne({
    walletId,
    type: 'HOLD',
    status: 'SUCCESS',
    $or: clauses,
  }).session(session);

  if (!holdTxn) throw new Error('Hold transaction not found');
  return holdTxn;
};

/**
 * Calculate how much of a hold has already been released or captured.
 * Prevents over-releasing / double-capturing the same hold.
 */
const getHoldUsage = async (holdTxn, session) => {
  const references = [holdTxn.txnId, holdTxn._id.toString()];
  // Do not filter by referenceType: callers may label the RELEASE txn with
  // their own referenceType (for example TRAINING_ORDER) while still pointing
  // referenceId at the hold transaction. Filtering to 'HOLD' here would miss
  // those releases and allow the same hold to be released/captured twice.
  const entries = await Transaction.find({
    walletId: holdTxn.walletId,
    referenceId: { $in: references },
    type: { $in: ['RELEASE', 'CAPTURE'] },
    status: 'SUCCESS',
  })
    .select('amount')
    .session(session)
    .lean();

  const used = entries.reduce((sum, entry) => sum + entry.amount, 0);
  return { used, remaining: holdTxn.amount - used };
};

/**
 * Release hold (returns balance from heldBalance to balance)
 */
export const releaseHold = async (walletId, amount, holdTxnId, session, meta = {}) => {
  assertPositiveAmount(amount);
  assertIdempotencyKey(meta.idempotencyKey);

  const holdTxn = await resolveHoldTxn(walletId, holdTxnId, session);
  const { remaining } = await getHoldUsage(holdTxn, session);
  if (remaining <= 0) throw new Error('Hold amount already fully used');
  if (amount > remaining) throw new Error('Hold amount exceeded');

  const wallet = await Wallet.findOneAndUpdate(
    { _id: walletId, heldBalance: { $gte: amount }, status: 'ACTIVE' },
    { $inc: { balance: amount, heldBalance: -amount, version: 1 } },
    { new: true, session }
  );

  if (!wallet) {
    const existing = await Wallet.findById(walletId).session(session).lean();
    if (!existing) throw new Error('Wallet not found');
    if (existing.status !== 'ACTIVE') throw new Error('Wallet not found or not active');
    throw new Error('Insufficient held balance');
  }

  const txn = new Transaction({
    txnId: uuidv4(),
    walletId,
    type: 'RELEASE',
    amount,
    status: 'SUCCESS',
    idempotencyKey: meta.idempotencyKey,
    referenceType: meta.referenceType || 'HOLD',
    referenceId: holdTxn.txnId,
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
  assertPositiveAmount(captureAmount);
  assertIdempotencyKey(meta.idempotencyKey);

  // Resolve and validate the hold before moving any money.
  const holdTxn = await resolveHoldTxn(walletId, holdTxnId, session);
  const { remaining } = await getHoldUsage(holdTxn, session);
  if (remaining <= 0) throw new Error('Hold amount already fully used');
  if (captureAmount > remaining) throw new Error('Hold amount exceeded');

  // Debit from held balance (move from held to captured)
  const wallet = await Wallet.findOneAndUpdate(
    { _id: walletId, heldBalance: { $gte: captureAmount }, status: 'ACTIVE' },
    { $inc: { heldBalance: -captureAmount, version: 1 } },
    { new: true, session }
  );

  if (!wallet) {
    const existing = await Wallet.findById(walletId).session(session).lean();
    if (!existing) throw new Error('Wallet not found');
    if (existing.status !== 'ACTIVE') throw new Error('Wallet not found or not active');
    throw new Error('Insufficient held balance');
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
  assertPositiveAmount(amount);
  assertIdempotencyKey(meta.idempotencyKey);

  // Block self-transfer (support both ObjectId and string identifiers).
  if (String(fromWalletId) === String(toWalletId)) {
    throw new Error('Self-transfer not allowed');
  }

  // Verify both wallets are active. The actual balance check happens
  // atomically inside debitWallet's conditional update, so there is no
  // read-then-write race here. `withTransaction` retries any transient write
  // conflict between the two wallet updates.
  //
  // NOTE: session-bound operations must be sequential. A ClientSession cannot
  // run concurrent commands, so `Promise.all` would corrupt the transaction.
  const walletFrom = await Wallet.findOne({
    _id: fromWalletId,
    status: 'ACTIVE',
  }).session(session);
  const walletTo = await Wallet.findOne({
    _id: toWalletId,
    status: 'ACTIVE',
  }).session(session);

  if (!walletFrom || !walletTo) {
    throw new Error('One or both wallets not found or not active');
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
  
  // Wallet accounts are keyed by the main application user id, so a matching
  // row may not exist in the legacy `wallet_users` collection. Fall back to
  // the main app User document for name/email.
  let user = await User.findById(wallet.userId).session(session);
  if (!user) {
    const appUser = await MainUser.findById(wallet.userId)
      .select('name email')
      .session(session)
      .lean();
    if (appUser) {
      user = {
        name: appUser.name,
        email: appUser.email,
      };
    }
  }

  if (!user) {
    logger.warn({ walletId: wallet._id }, 'User not found for notification');
    return;
  }

  // Only email notifications are sent; WhatsApp is reserved for OTPs.
  if (!user.email) {
    logger.info({ walletId: wallet._id }, 'No notification channels available for user');
    return;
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
    subject: getNotificationSubject(eventType),
    template: eventType,
    data: notificationData,
  };
  
  await addToOutbox(eventType, payload, ['EMAIL'], session);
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