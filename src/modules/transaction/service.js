import { Transaction, Wallet, LedgerEntry } from '../../models/index.js';
import { setStatus } from '../../core/state-machine.js';
import { v4 as uuidv4 } from 'uuid';
import mongoose from 'mongoose';

/**
 * Debit wallet
 */
export const debitWallet = async (walletId, amount, txnId, session, meta = {}) => {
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

  return { wallet, txn, ledgerEntry };
};

/**
 * Credit wallet
 */
export const creditWallet = async (walletId, amount, txnId, session, meta = {}) => {
  const wallet = await Wallet.findOneAndUpdate(
    { _id: walletId, status: 'ACTIVE' },
    { $inc: { balance: amount, version: 1 } },
    { new: true, session }
  );

  if (!wallet) {
    throw new Error('Wallet not found or not active');
  }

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

  const ledgerEntry = new LedgerEntry({
    txnId: txn.txnId,
    walletId,
    direction: 'CREDIT',
    amount,
    balanceAfter: wallet.balance,
  });

  await ledgerEntry.save({ session });
  await txn.save({ session });

  return { wallet, txn, ledgerEntry };
};

/**
 * Transfer between wallets
 */
export const transferBetweenWallets = async (
  fromWalletId, toWalletId, amount, txnId, session, meta = {}
) => {
  if (fromWalletId.equals(toWalletId)) {
    throw new Error('Self-transfer not allowed');
  }

  const sortedIds = [fromWalletId, toWalletId].sort((a, b) => a.toString().localeCompare(b.toString()));
  const walletFrom = await Wallet.findOne({ _id: sortedIds[0], status: 'ACTIVE' }).session(session);
  const walletTo = await Wallet.findOne({ _id: sortedIds[1], status: 'ACTIVE' }).session(session);

  if (!walletFrom || !walletTo) {
    throw new Error('One or both wallets not found or not active');
  }

  if (walletFrom.balance < amount) {
    throw new Error('Insufficient funds');
  }

  const debitResult = await debitWallet(fromWalletId, amount, uuidv4(), session, {
    ...meta,
    referenceType: 'TRANSFER',
    referenceId: toWalletId.toString(),
  });

  const creditResult = await creditWallet(toWalletId, amount, uuidv4(), session, {
    ...meta,
    referenceType: 'TRANSFER',
    referenceId: fromWalletId.toString(),
  });

  debitResult.txn.referenceId = toWalletId.toString();
  await debitResult.txn.save({ session });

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
 * Hold amount in wallet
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

  return { wallet, txn, ledgerEntry };
};

/**
 * Release hold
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

  return { wallet, txn, ledgerEntry };
};

/**
 * Capture hold
 */
export const captureHold = async (walletId, holdTxnId, captureAmount, session, meta = {}) => {
  const holdTxn = await Transaction.findOne({
    walletId,
    type: 'HOLD',
    _id: holdTxnId,
    status: 'SUCCESS',
  }).session(session);

  if (!holdTxn) {
    throw new Error('Hold transaction not found');
  }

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

  return { wallet, captureTxn, ledgerEntry };
};

/**
 * Reverse transaction (creates compensating entry)
 */
export const reverseTransaction = async (txnId, session, meta = {}) => {
  const transaction = await Transaction.findOne({ txnId }).session(session);
  if (!transaction) {
    throw new Error('Transaction not found');
  }

  const allowedStatuses = ['SUCCESS'];
  if (!allowedStatuses.includes(transaction.status)) {
    throw new Error('Cannot reverse in current state');
  }

  // Determine reversal type (opposite of original)
  const reversalTypeMap = {
    'DEBIT': 'CREDIT',
    'CREDIT': 'DEBIT',
    'HOLD': 'RELEASE',
    'RELEASE': 'HOLD',
    'CAPTURE': 'RELEASE',
    'TRANSFER': 'TRANSFER', // Handled specially
    'TOPUP': 'DEBIT',
    'REFUND': 'DEBIT',
  };

  const reversalType = reversalTypeMap[transaction.type] || 'REVERSAL';

  // For transfers, we need to reverse both sides
  if (transaction.type === 'TRANSFER') {
    // This would need more complex logic to reverse both wallets
    throw new Error('Transfer reversal requires special handling');
  }

  const wallet = await Wallet.findById(transaction.walletId).session(session);
  if (!wallet) {
    throw new Error('Wallet not found');
  }

  // How the original operation moved the wallet, and therefore how to undo it.
  // `balanceDelta` is the inverse balance change; `heldDelta` restores the
  // reserved amount for hold/release pairs so total funds stay consistent.
  const balanceDeltaMap = {
    DEBIT: transaction.amount,
    CREDIT: -transaction.amount,
    HOLD: transaction.amount,
    RELEASE: -transaction.amount,
    CAPTURE: transaction.amount,
    TOPUP: -transaction.amount,
    REFUND: -transaction.amount,
  };
  const heldDeltaMap = {
    HOLD: -transaction.amount,
    RELEASE: transaction.amount,
  };

  const balanceDelta = balanceDeltaMap[transaction.type] || 0;
  const heldDelta = heldDeltaMap[transaction.type] || 0;

  const filter = { _id: transaction.walletId, status: 'ACTIVE' };
  const update = { $inc: { version: 1 } };

  if (balanceDelta !== 0) {
    update.$inc.balance = balanceDelta;
    // Never let a reversal push the wallet negative.
    if (balanceDelta < 0) filter.balance = { $gte: -balanceDelta };
  }
  if (heldDelta !== 0) {
    update.$inc.heldBalance = heldDelta;
    if (heldDelta < 0) filter.heldBalance = { $gte: -heldDelta };
  }

  const updatedWallet = await Wallet.findOneAndUpdate(filter, update, {
    new: true,
    session,
  });

  if (!updatedWallet) {
    throw new Error('Insufficient balance or wallet not active for reversal');
  }

  const reversalTxnId = uuidv4();
  const reversalTxn = new Transaction({
    txnId: reversalTxnId,
    walletId: transaction.walletId,
    type: reversalType,
    amount: transaction.amount,
    status: 'SUCCESS',
    idempotencyKey: meta.idempotencyKey || `reversal:${transaction.txnId}:${uuidv4()}`,
    referenceType: transaction.referenceType,
    referenceId: transaction.referenceId,
    reversalOf: transaction.txnId,
  });

  const ledgerEntry = new LedgerEntry({
    txnId: reversalTxnId,
    walletId: transaction.walletId,
    direction: balanceDelta >= 0 ? 'CREDIT' : 'DEBIT',
    amount: transaction.amount,
    balanceAfter: updatedWallet.balance,
  });

  await setStatus(transaction.txnId, 'REVERSED', session);
  await reversalTxn.save({ session });
  await ledgerEntry.save({ session });

  return { original: transaction, reversal: reversalTxn, wallet: updatedWallet };
};

/**
 * Get transaction by ID
 */
export const getTransactionById = async (id, walletId) => {
  // Accept the Mongo `_id` or the public `txnId` so both API dialects work.
  const clauses = [{ txnId: String(id) }];
  if (mongoose.isValidObjectId(id)) clauses.push({ _id: id });
  return Transaction.findOne({ walletId, $or: clauses }).lean();
};

/**
 * Get transaction history
 */
export const getTransactionHistory = async (walletId, cursor, limit = 20) => {
  const query = { walletId };
  if (cursor) {
    query._id = { $lt: cursor };
  }

  const transactions = await Transaction.find(query)
    .sort({ createdAt: -1 })
    .limit(limit + 1)
    .lean();

  const hasMore = transactions.length > limit;
  const data = hasMore ? transactions.slice(0, -1) : transactions;

  return {
    data,
    hasMore,
    nextCursor: hasMore ? data[data.length - 1]._id : null,
  };
};