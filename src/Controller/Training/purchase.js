// Controller: paid course purchase.
//
// One endpoint buys a course with wallet money. The debit and the purchase row
// are written in the same Mongo transaction by `debit()` (wallet service), so
// money can never leave without access being granted.
import Course from '../../Modal/Training/Course.js';
import Lesson from '../../Modal/Training/Lesson.js';
import { Purchase } from '../../Modal/Training/Engagement.js';
import { debit } from '../../services/walletDebit.js';
import { ensureUserWallet } from '../../services/walletProvisioning.js';
import { grantAccess } from '../../Utils/training/purchase.js';
import { AppError, assertId, sendError } from '../../Utils/training/http.js';
import { isLive } from '../../Utils/training/access.js';

const isHttpStatus = (code) => Number.isInteger(code) && code >= 400 && code <= 599;

const isActive = (purchase) => Boolean(purchase)
    && purchase.status === 'paid'
    && (!purchase.expiresAt || new Date(purchase.expiresAt) > new Date());

// POST /courses/:id/purchase/wallet  { expectedAmountPaise? }
export const buyWithWallet = async (req, res) => {
    try {
        const course = await Course.findById(assertId(req.params.id)).lean();
        if (!course || !isLive(course)) throw new AppError(404, 'Course not found');

        // Free courses and free previews never touch the wallet.
        if (Number(course.price) <= 0) {
            throw new AppError(400, 'This course is free. Open any lecture to watch it.', 'FREE_COURSE');
        }

        const userId = req.user._id;
        const existing = await Purchase.findOne({ user: userId, course: course._id, lesson: null }).lean();
        if (isActive(existing)) {
            return res.json({ purchase: existing, alreadyPurchased: true });
        }

        const amountPaise = Math.round(Number(course.price) * 100);
        if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
            throw new AppError(400, 'Course price is not configured', 'PRICE_MISSING');
        }
        if (req.body?.expectedAmountPaise !== undefined && Number(req.body.expectedAmountPaise) !== amountPaise) {
            throw new AppError(409, 'The price changed. Check the new amount and try again.', 'PRICE_CHANGED');
        }

        const { wallet } = await ensureUserWallet(userId);
        // `balance` is spendable: holders move money into `heldBalance`.
        const available = Number(wallet?.balance || 0);
        if (available < amountPaise) {
            return res.status(402).json({
                message: 'Not enough wallet balance.',
                code: 'INSUFFICIENT_FUNDS',
                required: amountPaise,
                available,
                currency: wallet?.currency || 'INR',
            });
        }

        // Unique per purchase lifecycle: the first buy, or a re-buy after a
        // refund/expiry, so retries replay but a new purchase still charges.
        const state = existing
            ? `${existing.status}:${new Date(existing.updatedAt).getTime()}`
            : 'new';
        const idempotencyKey = `training-course:${course._id}:${userId}:${state}`;

        let result;
        try {
            result = await debit(userId, amountPaise, {
                type: 'DEBIT',
                referenceType: 'TRAINING_COURSE',
                referenceId: String(course._id),
                idempotencyKey,
                meta: {
                    courseId: String(course._id),
                    courseTitle: course.title,
                    userId: String(userId),
                },
                // Runs inside the wallet transaction: the purchase and its
                // ledger row commit with the debit, or roll back with it.
                onDebit: async (session, debitResult) => {
                    await grantAccess({
                        userId,
                        courseId: course._id,
                        amount: course.price,
                        expiresAt: null,
                        paymentId: debitResult?.txn?.txnId,
                        walletTxnId: debitResult?.txn?.txnId,
                        source: 'WALLET',
                        session,
                    });
                },
            });
        } catch (error) {
            const message = String(error?.message || 'Wallet payment failed');
            const status = Number.isInteger(error?.status)
                ? error.status
                : (isHttpStatus(error?.code) ? error.code : 500);
            if (/insufficient funds/i.test(message)) {
                throw new AppError(402, 'Not enough wallet balance.', 'INSUFFICIENT_FUNDS');
            }
            throw new AppError(status, message, 'WALLET_PAYMENT_FAILED');
        }

        const purchase = await Purchase.findOne({ user: userId, course: course._id, lesson: null }).lean();
        return res.json({
            purchase,
            alreadyPurchased: false,
            wallet: {
                balance: result?.wallet?.balance,
                heldBalance: result?.wallet?.heldBalance,
                currency: result?.wallet?.currency,
            },
            transaction: result?.transaction
                ? { txnId: result.transaction.txnId, amount: result.transaction.amount, status: result.transaction.status }
                : null,
            idempotentReplay: Boolean(result?.idempotentReplay),
        });
    } catch (error) {
        sendError(res, error);
    }
};

// POST /lessons/:id/purchase/wallet  { expectedAmountPaise? }
//
// Buys one lecture. The full course stays optional; buying it later unlocks
// every other lecture. Uses the same atomic wallet transaction as a course buy.
export const buyLessonWithWallet = async (req, res) => {
    try {
        const lesson = await Lesson.findById(assertId(req.params.id)).lean();
        if (!lesson || lesson.isDeleted) throw new AppError(404, 'Lesson not found');
        const course = await Course.findById(lesson.course).lean();
        if (!course || !isLive(course) || !isLive(lesson)) throw new AppError(404, 'Lesson not found');

        if (Number(course.price) <= 0) {
            throw new AppError(400, 'This course is free. Open any lecture to watch it.', 'FREE_COURSE');
        }
        if (lesson.isFree) {
            throw new AppError(400, 'This lecture is free. Open it to watch.', 'FREE_LESSON');
        }
        const price = Number(lesson.price);
        if (!(price > 0)) {
            throw new AppError(400, 'This lecture is not sold separately. Buy the full course.', 'NOT_SOLD_SEPARATELY');
        }

        const userId = req.user._id;
        const courseOwned = await Purchase.exists({
            user: userId,
            course: course._id,
            lesson: null,
            status: 'paid',
            $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
        });
        if (courseOwned) {
            throw new AppError(409, 'You already own the full course.', 'COURSE_ALREADY_OWNED');
        }

        const existing = await Purchase.findOne({
            user: userId,
            course: course._id,
            lesson: lesson._id,
        }).lean();
        if (isActive(existing)) {
            return res.json({ purchase: existing, alreadyPurchased: true });
        }

        const amountPaise = Math.round(price * 100);
        if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
            throw new AppError(400, 'Lecture price is not configured', 'PRICE_MISSING');
        }
        if (req.body?.expectedAmountPaise !== undefined && Number(req.body.expectedAmountPaise) !== amountPaise) {
            throw new AppError(409, 'The price changed. Check the new amount and try again.', 'PRICE_CHANGED');
        }

        const { wallet } = await ensureUserWallet(userId);
        const available = Number(wallet?.balance || 0);
        if (available < amountPaise) {
            return res.status(402).json({
                message: 'Not enough wallet balance.',
                code: 'INSUFFICIENT_FUNDS',
                required: amountPaise,
                available,
                currency: wallet?.currency || 'INR',
            });
        }

        const state = existing
            ? `${existing.status}:${new Date(existing.updatedAt).getTime()}`
            : 'new';
        const idempotencyKey = `training-lesson:${lesson._id}:${userId}:${state}`;

        let result;
        try {
            result = await debit(userId, amountPaise, {
                type: 'DEBIT',
                referenceType: 'TRAINING_LESSON',
                referenceId: String(lesson._id),
                idempotencyKey,
                meta: {
                    courseId: String(course._id),
                    courseTitle: course.title,
                    lessonId: String(lesson._id),
                    lessonTitle: lesson.title,
                    userId: String(userId),
                },
                onDebit: async (session, debitResult) => {
                    await grantAccess({
                        userId,
                        courseId: course._id,
                        lessonId: lesson._id,
                        amount: price,
                        expiresAt: null,
                        paymentId: debitResult?.txn?.txnId,
                        walletTxnId: debitResult?.txn?.txnId,
                        source: 'WALLET',
                        session,
                    });
                },
            });
        } catch (error) {
            const message = String(error?.message || 'Wallet payment failed');
            const status = Number.isInteger(error?.status)
                ? error.status
                : (isHttpStatus(error?.code) ? error.code : 500);
            if (/insufficient funds/i.test(message)) {
                throw new AppError(402, 'Not enough wallet balance.', 'INSUFFICIENT_FUNDS');
            }
            throw new AppError(status, message, 'WALLET_PAYMENT_FAILED');
        }

        const purchase = await Purchase.findOne({
            user: userId,
            course: course._id,
            lesson: lesson._id,
        }).lean();
        return res.json({
            purchase,
            alreadyPurchased: false,
            wallet: {
                balance: result?.wallet?.balance,
                heldBalance: result?.wallet?.heldBalance,
                currency: result?.wallet?.currency,
            },
            transaction: result?.transaction
                ? { txnId: result.transaction.txnId, amount: result.transaction.amount, status: result.transaction.status }
                : null,
            idempotentReplay: Boolean(result?.idempotentReplay),
        });
    } catch (error) {
        sendError(res, error);
    }
};
