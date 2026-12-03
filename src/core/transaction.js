import mongoose from 'mongoose';
import { logger } from './logger.js';

const isTransactionsUnsupported = (error) => {
  const message = String(error?.message || '');
  return (
    /Transaction numbers are only allowed on a replica set member or mongos/i.test(message) ||
    /transactions are not supported/i.test(message) ||
    /does not support transactions/i.test(message)
  );
};

// Set once after the first unsupported-transaction failure so a standalone
// deployment does not pay the cost of opening a session on every write.
let transactionsUnavailable = false;

/**
 * Sensible defaults for multi-document ACID transactions.
 *
 * - `snapshot` read concern gives a consistent view across all documents.
 * - `majority` write concern makes committed changes durable across the replica set.
 * - `maxCommitTimeMS` prevents a single commit from hanging forever.
 */
const DEFAULT_TRANSACTION_OPTIONS = {
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
  readPreference: 'primary',
  maxCommitTimeMS: 10000,
};

/**
 * Run a callback inside a MongoDB multi-document transaction using the
 * callback API (`session.withTransaction`).
 *
 * Why the callback API instead of `startTransaction`/`commitTransaction`:
 *  - Automatically retries the callback on `TransientTransactionError`
 *    (e.g. write conflicts, primary elections).
 *  - Automatically retries commit on `UnknownTransactionCommitResult`.
 *  - Guarantees `endSession()` is always called.
 *
 * The callback MUST NOT write to the HTTP response. Collect the result and
 * send the response after this promise resolves.
 *
 * @template T
 * @param {(session: import('mongoose').ClientSession) => Promise<T>} work
 * @param {object} [options] Extra `withTransaction` options.
 * @returns {Promise<T>} The value returned by `work`.
 */
export const withTransaction = async (work, options = {}) => {
  if (transactionsUnavailable) return work(undefined);

  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(
      async () => {
        result = await work(session);
      },
      { ...DEFAULT_TRANSACTION_OPTIONS, ...options }
    );
    return result;
  } catch (error) {
    // Local Docker Mongo is often a standalone server. Transactions require a
    // replica set, so fall back to a best-effort non-transactional execution
    // instead of breaking every wallet write. Production MUST use a replica
    // set (Atlas, or mongod --replSet) to keep the ACID guarantees.
    if (isTransactionsUnsupported(error)) {
      transactionsUnavailable = true;
      logger.warn(
        'MongoDB transactions are unavailable (standalone deployment). Running wallet work without a transaction. Use a replica set in production.'
      );
      return work(undefined);
    }
    throw error;
  } finally {
    await session.endSession();
  }
};

/**
 * Mongo duplicate key error (unique index violation).
 * Used to make idempotent writes safe under concurrency.
 */
export const isDuplicateKeyError = (error) =>
  error?.code === 11000 || error?.code === 11001;

/**
 * Mongo transient transaction error label.
 */
export const isTransientTransactionError = (error) =>
  typeof error?.hasErrorLabel === 'function'
    ? error.hasErrorLabel('TransientTransactionError')
    : error?.codeName === 'TransientTransactionError';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * After a duplicate-key race the winning transaction may not be committed
 * yet. Poll briefly before giving up so idempotent replays still return the
 * original transaction instead of a confusing 409/500.
 *
 * @template T
 * @param {() => Promise<T | null>} finder
 * @param {{ attempts?: number, baseDelayMs?: number }} [options]
 * @returns {Promise<T | null>}
 */
export const findAfterDuplicate = async (
  finder,
  { attempts = 5, baseDelayMs = 40 } = {}
) => {
  for (let i = 0; i < attempts; i += 1) {
    const found = await finder();
    if (found) return found;
    await sleep(baseDelayMs * (i + 1));
  }
  return null;
};

export default { withTransaction, isDuplicateKeyError, isTransientTransactionError, findAfterDuplicate };
