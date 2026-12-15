// Controller: paid course purchase.
//
// Single items use the course or lesson endpoint. A mixed cart (several
// courses and/or lectures) uses `/purchase/quote` to price it and
// `/purchase/wallet` to pay. Every wallet debit and its purchase rows are
// written in the same Mongo transaction by `debit()` (wallet service), so money
// can never leave without access being granted.
import Course from '../../Modal/Training/Course.js';
import Lesson from '../../Modal/Training/Lesson.js';
import { Purchase } from '../../Modal/Training/Engagement.js';
import { debit } from '../../services/walletDebit.js';
import { ensureUserWallet } from '../../services/walletProvisioning.js';
import { grantAccess } from '../../Utils/training/purchase.js';
import { AppError, assertId, sendError } from '../../Utils/training/http.js';
import {
    parseCartItems,
    resolveCart,
    cartIdempotencyKey,
} from '../../Utils/training/cart.js';
import { isLive } from '../../Utils/training/access.js';
import { AppError as WalletAppError } from '../../core/errorHandler.js';
import { v4 as uuidv4 } from 'uuid';

const isHttpStatus = (code) => Number.isInteger(code) && code >= 400 && code <= 599;

const isActive = (purchase) => Boolean(purchase)
    && purchase.status === 'paid'
    && (!purchase.expiresAt || new Date(purchase.expiresAt) > new Date());

// One error shape for every wallet debit failure.
const walletFailure = (error) => {
    const message = String(error?.message || 'Wallet payment failed');
    if (/insufficient funds/i.test(message)) {
        return new AppError(402, 'Not enough wallet balance.', 'INSUFFICIENT_FUNDS');
    }
    const status = Number.isInteger(error?.status)
        ? error.status
        : (isHttpStatus(error?.code) ? error.code : 500);
    const code = typeof error?.data?.code === 'string' ? error.data.code : 'WALLET_PAYMENT_FAILED';
    return new AppError(status, message, code);
};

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
            throw walletFailure(error);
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

// ---- cart: several courses and/or lectures in one wallet payment ----

// POST /purchase/quote  { items: [{ type, id }] } or { courseIds, lessonIds }
//
// Prices a mixed cart without moving money. The app uses it to show the total,
// the wallet balance and which items are already covered.
export const quoteCart = async (req, res) => {
    try {
        const userId = req.user._id;
        const cart = await resolveCart(userId, parseCartItems(req.body));
        const { wallet } = await ensureUserWallet(userId);
        const available = Number(wallet?.balance || 0);

        return res.json({
            items: cart.resolved,
            skipped: cart.skipped,
            invalid: cart.invalid,
            totalPaise: cart.totalPaise,
            currency: wallet?.currency || 'INR',
            wallet: {
                balance: available,
                heldBalance: Number(wallet?.heldBalance || 0),
            },
            canPay: cart.invalid.length === 0 && available >= cart.totalPaise,
            shortfallPaise: Math.max(0, cart.totalPaise - available),
        });
    } catch (error) {
        sendError(res, error);
    }
};

// POST /purchase/wallet  { items: [...], expectedAmountPaise?, idempotencyKey? }
//
// Buys every payable item in the cart with ONE wallet debit. The debit and all
// purchase rows commit in the same Mongo transaction, so a cart is
// all-or-nothing. Free or not-sold items reject the whole cart; already owned
// and course-covered items are simply not charged.
export const buyCartWithWallet = async (req, res) => {
    try {
        const userId = req.user._id;
        const cart = await resolveCart(userId, parseCartItems(req.body));

        if (cart.invalid.length) {
            throw new AppError(
                400,
                'Some items in the cart cannot be bought. Remove them and try again.',
                'CART_ITEMS_INVALID',
                cart.invalid,
            );
        }

        // Everything was already owned or covered: nothing to charge.
        if (!cart.plan.length) {
            const purchases = [...new Map(cart.owned.map((row) => [String(row._id), row])).values()];
            return res.json({
                purchases,
                skipped: cart.skipped,
                alreadyPurchased: true,
                totalPaise: 0,
                wallet: null,
                transaction: null,
                idempotentReplay: false,
            });
        }

        const totalPaise = cart.totalPaise;
        if (req.body?.expectedAmountPaise !== undefined
            && Number(req.body.expectedAmountPaise) !== totalPaise) {
            throw new AppError(
                409,
                'The price changed. Check the new amount and try again.',
                'PRICE_CHANGED',
                { expectedAmountPaise: Number(req.body.expectedAmountPaise), totalPaise },
            );
        }

        const { wallet } = await ensureUserWallet(userId);
        const available = Number(wallet?.balance || 0);
        if (available < totalPaise) {
            return res.status(402).json({
                message: 'Not enough wallet balance.',
                code: 'INSUFFICIENT_FUNDS',
                required: totalPaise,
                available,
                currency: wallet?.currency || 'INR',
            });
        }

        const idempotencyKey = cartIdempotencyKey(userId, cart.plan, req.body?.idempotencyKey);
        const cartId = uuidv4();

        let result;
        try {
            result = await debit(userId, totalPaise, {
                type: 'DEBIT',
                referenceType: 'TRAINING_CART',
                referenceId: cartId,
                idempotencyKey,
                meta: {
                    cartId,
                    userId: String(userId),
                    totalPaise,
                    items: cart.plan.map((row) => ({
                        type: row.type,
                        id: row.id,
                        courseId: String(row.course._id),
                        ...(row.lesson && { lessonId: String(row.lesson._id) }),
                        amount: row.price,
                    })),
                },
                onDebit: async (session, debitResult) => {
                    const walletTxnId = debitResult?.txn?.txnId;

                    // A concurrent purchase of one of these targets would make
                    // the cart price wrong. Roll back instead of charging twice.
                    for (const row of cart.plan) {
                        const now = await Purchase.findOne({
                            user: userId,
                            course: row.course._id,
                            lesson: row.lesson?._id || null,
                            status: 'paid',
                            $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
                        }).session(session);
                        if (now) {
                            throw new WalletAppError(
                                409,
                                'Your cart changed. Review the items and try again.',
                                { code: 'CART_CHANGED' },
                            );
                        }
                    }

                    for (const row of cart.plan) {
                        await grantAccess({
                            userId,
                            courseId: row.course._id,
                            lessonId: row.lesson?._id || null,
                            amount: row.price,
                            expiresAt: null,
                            // Real wallet id for the ledger; a per-target key
                            // for the "payment already used" guard, so one
                            // debit can grant many purchases.
                            paymentId: walletTxnId,
                            paymentRefKey: `${walletTxnId}:${row.type}:${row.id}`,
                            walletTxnId,
                            source: 'WALLET',
                            session,
                        });
                    }
                },
            });
        } catch (error) {
            throw walletFailure(error);
        }

        const purchases = await Purchase.find({
            user: userId,
            $or: cart.plan.map((row) => (row.lesson
                ? { course: row.course._id, lesson: row.lesson._id }
                : { course: row.course._id, lesson: null })),
        }).lean();

        return res.json({
            purchases,
            skipped: cart.skipped,
            alreadyPurchased: false,
            totalPaise,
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
            throw walletFailure(error);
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
