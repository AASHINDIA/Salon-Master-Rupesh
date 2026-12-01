import { Transaction } from '../models/index.js';

export const assertTransition = async (txnId, newStatus, session) => {
  const txn = await Transaction.findOne({ txnId }).session(session);
  if (!txn) {
    throw new Error(`Transaction not found: ${txnId}`);
  }

  const current = txn.status;
  const allowed = new Map([
    ['INITIATED', ['PENDING', 'FAILED']],
    ['PENDING', ['SUCCESS', 'FAILED']],
    ['SUCCESS', ['REVERSED', 'PARTIALLY_REFUNDED', 'REFUNDED']],
    ['REVERSED', []],
    ['FAILED', []],
    ['PARTIALLY_REFUNDED', ['REFUNDED']],
    ['REFUNDED', []],
  ]);

  const validTargets = allowed.get(current) || [];
  if (!validTargets.includes(newStatus)) {
    throw new Error(`Illegal state transition: ${current} -> ${newStatus}`);
  }

  return txn;
};

export const setStatus = async (txnId, newStatus, session) => {
  const txn = await assertTransition(txnId, newStatus, session);
  txn.status = newStatus;
  await txn.save({ session });
  return txn;
};