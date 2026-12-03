import { Wallet, Transaction } from '../models/index.js';
import { config } from '../Config/index.js';
import { AppError } from '../core/errorHandler.js';
import { withTransaction, isDuplicateKeyError, findAfterDuplicate } from '../core/transaction.js';
import { creditWallet } from '../modules/wallet/service.js';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../core/logger.js';

/**
 * Resolve the signup bonus in paise.
 *
 * The bonus is dynamic:
 *  - `bonusRupees` argument (per-call override, e.g. a campaign/referral amount)
 *  - `SIGNUP_WALLET_BONUS_RUPEES` env var
 *  - fallback ₹50
 *
 * It is always clamped to the configured range (default 0–500 rupees) so a
 * bad env value can never create an uncontrolled windfall. Money is stored in
 * paise everywhere in the wallet system.
 *
 * @param {number} [bonusRupees]
 * @returns {number} bonus amount in paise
 */
export const getSignupBonusPaise = (bonusRupees) => {
  const raw = bonusRupees ?? config.wallet.signupBonusRupees;
  const value = Number(raw);
  const safe = Number.isFinite(value) ? value : 0;
  const clamped = Math.min(
    config.wallet.signupBonusMaxRupees,
    Math.max(config.wallet.signupBonusMinRupees, safe)
  );
  return Math.round(clamped * 100);
};

/**
 * Create a wallet for a newly registered user and (optionally) credit the
 * signup bonus, atomically.
 *
 * Guarantees:
 *  - Wallet + bonus transaction + ledger entry + outbox notification are
 *    written in ONE multi-document transaction. Either all succeed or none do.
 *  - Idempotent: calling it again for the same user returns the existing
 *    wallet and never credits the bonus twice. The ledger transaction uses the
 *    unique key `signup-bonus:<userId>` as a second line of defence.
 *  - Safe under concurrent registration: the unique `userId` index plus the
 *    duplicate-key recovery below make the race a no-op.
 *
 * @param {object} params
 * @param {string} params.userId            Main application user `_id` (JWT `id`).
 * @param {string} [params.name]
 * @param {string} [params.email]
 * @param {string} [params.phone]
 * @param {boolean} [params.whatsappOptIn]
 * @param {number} [params.bonusRupees]     Override the configured bonus.
 * @param {boolean} [params.applySignupBonus=true]
 * @returns {Promise<{ wallet: object, created: boolean, bonusPaise: number, transaction: object|null }>}
 */
export const provisionUserWallet = async ({
  userId,
  name,
  email,
  phone,
  whatsappOptIn = true,
  bonusRupees,
  applySignupBonus = true,
} = {}) => {
  if (!userId) {
    throw new AppError(400, 'userId is required to provision a wallet');
  }

  const existing = await Wallet.findOne({ userId });
  if (existing) {
    const bonusPaise = applySignupBonus ? getSignupBonusPaise(bonusRupees) : 0;

    // Recovery path: a wallet can exist without the bonus if an earlier
    // best-effort deployment (standalone Mongo, process crash) failed after
    // creating the wallet. If the ledger key is absent, apply it now.
    if (bonusPaise > 0) {
      const existingBonus = await Transaction.findOne({
        walletId: existing._id,
        idempotencyKey: `signup-bonus:${userId}`,
      });

      if (existingBonus?.status === 'SUCCESS') {
        return { wallet: existing, created: false, bonusPaise: 0, transaction: existingBonus };
      }

      try {
        const credited = await withTransaction((session) =>
          creditWallet(existing._id, bonusPaise, uuidv4(), session, {
            idempotencyKey: `signup-bonus:${userId}`,
            referenceType: 'MANUAL',
            referenceId: 'SIGNUP_BONUS',
          })
        );
        return {
          wallet: credited.wallet,
          created: false,
          bonusPaise,
          transaction: credited.txn,
        };
      } catch (error) {
        if (isDuplicateKeyError(error)) {
          const [wallet, transaction] = await Promise.all([
            Wallet.findById(existing._id),
            Transaction.findOne({
              walletId: existing._id,
              idempotencyKey: `signup-bonus:${userId}`,
            }),
          ]);
          return { wallet, created: false, bonusPaise: 0, transaction };
        }
        throw error;
      }
    }

    return { wallet: existing, created: false, bonusPaise: 0, transaction: null };
  }

  const bonusPaise = applySignupBonus ? getSignupBonusPaise(bonusRupees) : 0;

  try {
    return await withTransaction(async (session) => {
      const [wallet] = await Wallet.create(
        [
          {
            userId,
            balance: 0,
            heldBalance: 0,
            currency: config.wallet.currency,
            status: 'ACTIVE',
          },
        ],
        { session }
      );

      if (bonusPaise <= 0) {
        return { wallet, created: true, bonusPaise: 0, transaction: null };
      }

      const credit = await creditWallet(wallet._id, bonusPaise, uuidv4(), session, {
        // Stable key: the unique (walletId, idempotencyKey) index prevents a
        // double credit even if two requests race past the existence check.
        idempotencyKey: `signup-bonus:${userId}`,
        referenceType: 'MANUAL',
        referenceId: 'SIGNUP_BONUS',
      });

      return {
        wallet: credit.wallet,
        created: true,
        bonusPaise,
        transaction: credit.txn,
      };
    });
  } catch (error) {
    // Another request created the wallet between our check and insert.
    if (isDuplicateKeyError(error)) {
      const wallet = await findAfterDuplicate(() => Wallet.findOne({ userId }));
      if (wallet) {
        logger.info({ userId }, 'Wallet already provisioned by a concurrent request');
        return { wallet, created: false, bonusPaise: 0, transaction: null };
      }
    }
    throw error;
  }
};

/**
 * Ensure a wallet exists without ever applying the signup bonus.
 * Useful for legacy users or for lazy creation from read endpoints.
 *
 * @param {string} userId
 * @returns {Promise<{ wallet: object, created: boolean }>}
 */
export const ensureUserWallet = async (userId) =>
  provisionUserWallet({ userId, applySignupBonus: false });

export default { provisionUserWallet, ensureUserWallet, getSignupBonusPaise };
