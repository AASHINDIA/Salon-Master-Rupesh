import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { Wallet, Transaction, User as WalletUser } from '../models/index.js';
import MainUser from '../Modal/Users/User.js';
import { AppError } from '../core/errorHandler.js';
import {
   withTransaction,
   isDuplicateKeyError,
   findAfterDuplicate,
} from '../core/transaction.js';
import { ensureUserWallet } from './walletProvisioning.js';
import {
   TRANSACTION_TYPES,
   debitWallet,
   creditWallet,
} from '../modules/wallet/service.js';

/**
 * Friendly, single-call debit service.
 * 
 * The low-level `debitWallet()` only understands wallet ids; most callers have
 * a *person* (name, email, phone or user id). This facade resolves the person,
 * makes sure their wallet exists, debits the amount atomically, and — when a
 * destination is supplied — writes the matching CREDIT leg in the same
 * transaction so both sides are always recorded.
 *
 * Usage:
 *   import { debit } from '../services/walletDebit.js';
 *
 *   // Simplest form (amount in paise, like the rest of the wallet module)
 *   await debit('Rupesh', 2500);
 *
 *   // Dynamic type + audit metadata
 *   await debit('Rupesh', 2500, { type: 'REFUND', idempotencyKey: 'order-42' });
 *
 *   // Debit one user and credit another (both ledger legs recorded atomically)
 *   await debit('Rupesh', 2500, { creditTo: 'Amit', type: 'DEBIT' });
 *
 *   // Rupee-friendly alternative
 *   await debit('Rupesh', undefined, { rupees: 25, creditTo: 'Amit' });
 *
 * If anything fails, the whole transaction is rolled back: the debit is not
 * committed without its paired credit, and no partial ledger entry survives.
 */
const escapeRegex = (value) =>
   String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const isObjectId = (value) => value instanceof mongoose.Types.ObjectId;

const normalizeType = (requested, fallback) => {
   if (requested === undefined || requested === null || requested === '') {
     return fallback;
   }
   const normalized = String(requested).toUpperCase();
   if (!TRANSACTION_TYPES.includes(normalized)) {
     throw new AppError(
       400,
       `Invalid transaction type "${requested}". Allowed: ${TRANSACTION_TYPES.join(', ')}`
     );
   }
   return normalized;
};

const toPositivePaise = (amount, rupees) => {
   const raw = rupees !== undefined && rupees !== null
     ? Math.round(Number(rupees) * 100)
     : Number(amount);

   if (!Number.isInteger(raw) || raw <= 0) {
     throw new AppError(
       400,
       'amount must be a positive integer in paise (or pass { rupees })'
     );
   }
   return raw;
};

const normalizeCall = (userRef, amount, options) => {
   if (
     userRef &&
     typeof userRef === 'object' &&
     !isObjectId(userRef) &&
     !(userRef instanceof Date)
   ) {
     const { user, userId, userRef: ref, amount: objectAmount, ...rest } = userRef;
     if (amount !== undefined) {
       throw new AppError(400, 'Pass amount either in the object or as the second argument, not both');
     }
     return {
       userRef: user ?? userId ?? ref,
       amount: objectAmount,
       options: rest,
     };
   }

   return { userRef, amount, options: options || {} };
};

const buildUserFilter = (ref) => {
   if (ref === undefined || ref === null || String(ref).trim() === '') {
     throw new AppError(400, 'user is required (name, email, phone or user id)');
   }

   if (isObjectId(ref)) return { _id: ref };

   const value = String(ref).trim();
   if (mongoose.isValidObjectId(value)) return { _id: value };

   return {
     $or: [
       { email: value.toLowerCase() },
       { whatsapp_number: value },
       { name: { $regex: `^${escapeRegex(value)}$`, $options: 'i' } },
     ],
   };
};

const buildLegacyUserFilter = (ref) => {
   if (isObjectId(ref)) return { _id: ref };

   const value = String(ref).trim();
   if (mongoose.isValidObjectId(value)) return { _id: value };

   return {
     $or: [
       { email: value.toLowerCase() },
       { phone: value },
       { name: { $regex: `^${escapeRegex(value)}$`, $options: 'i' } },
     ],
   };
};

/**
 * Resolve a person to a main-application `User` document.
 * Lookup order: id → exact email → exact phone → exact (case-insensitive)
 * name. A name that matches more than one account is rejected so money can
 * never be debited from the wrong person; callers should then pass the user id.
 */
export const resolveUser = async (ref) => {
   const matches = await MainUser.find(buildUserFilter(ref)).limit(2).lean();

   if (matches.length > 1) {
     throw new AppError(
       409,
       `Multiple users match "${ref}". Pass the user id instead.`
     );
   }
   if (matches.length === 1) return matches[0];

   const legacy = await WalletUser.findOne(buildLegacyUserFilter(ref)).lean();
   if (legacy) {
     const or = [];
     if (legacy.email) or.push({ email: String(legacy.email).toLowerCase() });
     if (legacy.phone) or.push({ whatsapp_number: legacy.phone });

     if (or.length > 0) {
       const mapped = await MainUser.findOne({ $or: or }).lean();
       if (mapped) return mapped;
     }
   }

   throw new AppError(404, `User not found: ${ref}`);
};

const ensureWallet = async (user) => {
   const existing = await Wallet.findOne({ userId: user._id });
   if (existing) return existing;
   const { wallet } = await ensureUserWallet(user._id);
   return wallet;
};

const resolveDestinationWallet = async (options) => {
   if (options.toWalletId) {
     if (!mongoose.isValidObjectId(options.toWalletId)) {
       throw new AppError(400, 'Invalid toWalletId');
     }
     const wallet = await Wallet.findById(options.toWalletId);
     if (!wallet) throw new AppError(404, 'Target wallet not found');
     const user = await MainUser.findById(wallet.userId).lean();
     return { wallet, user };
   }

   const ref = options.creditTo ?? options.to;
   if (ref === undefined || ref === null) return null;

   const user = await resolveUser(ref);
   const wallet = await ensureWallet(user);
   return { wallet, user };
};

const walletSummary = (wallet) => ({
   walletId: wallet._id,
   userId: wallet.userId,
   balance: wallet.balance,
   heldBalance: wallet.heldBalance,
   currency: wallet.currency,
   status: wallet.status,
});

const userSummary = (user) =>
   user
     ? {
         id: user._id,
         name: user.name,
         email: user.email,
         phone: user.phone ?? user.whatsapp_number,
       }
     : null;

const mapError = (error) => {
   if (error instanceof AppError) return error;
   if (isDuplicateKeyError(error)) return new AppError(409, 'Duplicate transaction');
   if (error?.code === 'TRANSACTION_TIMEOUT' || error?.status === 503) {
     return new AppError(503, error.message || 'Transaction timed out. Please try again.', {
       code: 'TRANSACTION_TIMEOUT',
     });
   }

   const message = error?.message || 'Internal Server Error';
   if (/Insufficient funds/i.test(message)) return new AppError(422, message);
   if (/Insufficient held balance/i.test(message)) return new AppError(422, message);
   if (/Wallet not found or not active/i.test(message)) return new AppError(409, message);
   if (/Wallet not found/i.test(message)) return new AppError(404, message);
   if (/Self-transfer/i.test(message)) return new AppError(400, message);
   if (/Invalid transaction type/i.test(message)) return new AppError(400, message);
   if (/Invalid amount/i.test(message)) return new AppError(400, message);

   return new AppError(500, 'Internal Server Error');
};

const buildResponse = ({
   sourceUser,
   sourceWallet,
   debitTxn,
   amountPaise,
   type,
   idempotencyKey,
   idempotentReplay = false,
   credit = null,
}) => ({
   amount: amountPaise,
   type,
   idempotencyKey,
   idempotentReplay,
   user: userSummary(sourceUser),
   wallet: walletSummary(sourceWallet),
   transaction: debitTxn,
   credit,
});

/**
 * Debit a person's wallet in one call.
 *
 * @param {string|object} userRef     User name, email, phone or `_id`.
 * @param {number} [amount]           Amount in paise (positive integer).
 * @param {object} [options]
 * @param {number} [options.rupees]            Amount in rupees instead of paise.
 * @param {string} [options.type='DEBIT']      Transaction type (see enum).
 * @param {string} [options.creditTo]          User ref to credit in the same txn.
 * @param {string} [options.to]                Alias for `creditTo`.
 * @param {string} [options.toWalletId]        Target wallet id instead of a user.
 * @param {string} [options.creditType='CREDIT'] Type for the credit leg.
 * @param {string} [options.idempotencyKey]    Stable key for safe retries.
 * @param {string} [options.referenceType]     e.g. TRANSFER, MANUAL, REFUND.
 * @param {string} [options.referenceId]       Order id, booking id, etc.
 * @param {object} [options.meta]               Free-form audit metadata.
 * @param {function} [options.onDebit]          Optional hook called with (session, debitResult) after successful debit.
 * @returns {Promise<object>} debit result, plus `credit` when paired.
 */
export const debit = async (userRef, amount, options = {}) => {
   const call = normalizeCall(userRef, amount, options);
   const opts = call.options || {};

   const amountPaise = toPositivePaise(call.amount, opts.rupees);
   const type = normalizeType(opts.type, 'DEBIT');
   const creditType = normalizeType(opts.creditType, 'CREDIT');
   const idempotencyKey = opts.idempotencyKey || `debit:${uuidv4()}`;
   const { onDebit } = opts; // <-- new hook

   // Resolve people before opening the transaction; these lookups cannot mutate
   // money and do not need to hold a session open.
   const sourceUser = await resolveUser(call.userRef);
   const sourceWallet = await ensureWallet(sourceUser);

   // Idempotent replay: the same key must never debit twice.
   const existing = await Transaction.findOne({
     walletId: sourceWallet._id,
     idempotencyKey,
   }).lean();

   if (existing) {
     if (existing.status !== 'SUCCESS') {
       throw new AppError(
         409,
         `Transaction is already ${String(existing.status).toLowerCase()}`
       );
     }
     const currentWallet = await Wallet.findById(sourceWallet._id).lean();
     return buildResponse({
       sourceUser,
       sourceWallet: currentWallet || sourceWallet,
       debitTxn: existing,
       amountPaise,
       type,
       idempotencyKey,
       idempotentReplay: true,
     });
   }

   // Resolve destination wallet (could be null for self‑transfer)
   const destination = await resolveDestinationWallet(opts);
   if (destination && String(destination.wallet._id) === String(sourceWallet._id)) {
     throw new AppError(400, 'Self-transfer not allowed');
   }

   try {
     const result = await withTransaction(async (session) => {
       // Re‑read inside the transaction so the debit sees the committed state.
       const freshSource = await Wallet.findById(sourceWallet._id).session(session);
       if (!freshSource) throw new AppError(404, 'Source wallet not found');

       const debitResult = await debitWallet(
         freshSource._id,
         amountPaise,
         uuidv4(),
         session,
         {
           idempotencyKey,
           type,
           referenceType: opts.referenceType || (destination ? 'TRANSFER' : 'MANUAL'),
           referenceId: opts.referenceId || (destination ? destination.wallet._id.toString() : undefined),
           meta: opts.meta,
         }
       );

       // Invoke the optional onDebit hook within the same transaction.
       if (typeof onDebit === 'function') {
         await onDebit(session, debitResult);
       }

       let creditResult = null;
       if (destination) {
         const freshDestination = await Wallet.findById(destination.wallet._id).session(session);
         if (!freshDestination) throw new AppError(404, 'Target wallet not found');

         creditResult = await creditWallet(
           freshDestination._id,
           amountPaise,
           uuidv4(),
           session,
           {
             idempotencyKey,
             type: creditType,
             referenceType: 'TRANSFER',
             referenceId: freshSource._id.toString(),
             meta: opts.meta,
           }
         );
       }

       return { debitResult, creditResult };
     });

     return buildResponse({
       sourceUser,
       sourceWallet: result.debitResult.wallet,
       debitTxn: result.debitResult.txn,
       amountPaise,
       type,
       idempotencyKey,
       credit: result.creditResult
         ? {
             user: userSummary(destination.user),
             wallet: walletSummary(result.creditResult.wallet),
             transaction: result.creditResult.txn,
           }
         : null,
     });
   } catch (error) {
     // Concurrent identical calls: the loser of the unique‑key race replays the
     // winner's committed transaction instead of returning an error.
     if (isDuplicateKeyError(error)) {
       const replay = await findAfterDuplicate(() =>
         Transaction.findOne({
           walletId: sourceWallet._id,
           idempotencyKey,
         }).lean()
       );
       if (replay?.status === 'SUCCESS') {
         const currentWallet = await Wallet.findById(sourceWallet._id).lean();
         return buildResponse({
           sourceUser,
           sourceWallet: currentWallet || sourceWallet,
           debitTxn: replay,
           amountPaise,
           type,
           idempotencyKey,
           idempotentReplay: true,
         });
       }
     }
     throw mapError(error);
   }
};

export default { debit, resolveUser };