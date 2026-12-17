// Utility helpers: purchase.
//
// `grantAccess` is the single place that creates or re-activates a purchase:
// either the whole course (`lessonId` empty) or one lecture. It accepts a Mongo
// session so a wallet debit and the purchase commit (or roll back) together.
import Course from '../../Modal/Training/Course.js';
import Lesson from '../../Modal/Training/Lesson.js';
import { Purchase } from '../../Modal/Training/Engagement.js';
import { TrainingLedgerEntry } from '../../models/TrainingLedgerEntry.js';
import { TrainingPaymentOrder } from '../../models/TrainingPaymentOrder.js';
import { Wallet } from '../../models/Wallet.js';
import { creditWallet } from '../../modules/wallet/service.js';
import { refundReceipt } from './paymentSplit.js';
import { v4 as uuidv4 } from 'uuid';
import { AppError, assertId } from './http.js';

/**
 * Call this from a verified payment flow (wallet, Razorpay webhook/verify) or
 * from the admin grant screen. Safe to call many times for the same payment.
 */
export const grantAccess = async (input) => {
    try {
        return await grant(input);
    } catch (e) {
        if (e.code !== 11000) throw e;
        // Retrying inside an active Mongo transaction is unsafe: a duplicate
        // key error aborts the transaction on the server, so the retry would
        // fail with NoSuchTransaction. Let the outer `withTransaction` restart
        // the whole unit of work instead. Non-transactional callers (admin
        // screens) can retry the read/write safely.
        if (input?.session) throw e;
        // Two copies of one webhook arrived together; the second read returns
        // the row created by the winner.
        return grant(input);
    }
};

// One ledger row per purchase and per refund, no matter how many retries.
const writeLedger = async (session, {
    key, entryType, source, purchase, userId, courseId, lessonId,
    scope, amount, currency, paymentId, walletTxnId, createdBy,
    walletPaise, gatewayPaise, razorpayOrderId,
}) => {
    try {
        await TrainingLedgerEntry.updateOne(
            { key },
            {
                $setOnInsert: {
                    key,
                    entryType,
                    source,
                    user: userId,
                    course: courseId,
                    lesson: lessonId || null,
                    scope: scope || (lessonId ? 'lesson' : 'course'),
                    purchase: purchase._id,
                    amount,
                    currency: currency || 'INR',
                    ...(paymentId && { paymentId: String(paymentId) }),
                    ...(walletTxnId && { walletTxnId: String(walletTxnId) }),
                    ...(walletPaise !== undefined && { walletPaise }),
                    ...(gatewayPaise !== undefined && { gatewayPaise }),
                    ...(razorpayOrderId && { razorpayOrderId: String(razorpayOrderId) }),
                    ...(createdBy && { createdBy }),
                },
            },
            { upsert: true, session: session || undefined },
        );
    } catch (e) {
        // Duplicate key = another request already wrote this exact ledger row.
        // Inside a transaction the error may have aborted the transaction on
        // the server, so never swallow it there — let the wrapper retry the
        // whole transaction cleanly.
        if (e.code !== 11000 || session) throw e;
    }
};

// The exact purchase target: one course row, or one lecture row.
const target = (userId, courseId, lessonId) => ({
    user: userId,
    course: courseId,
    lesson: lessonId || null,
});

// Create or update a purchase.
const grant = async ({
    userId,
    courseId,
    lessonId = null,
    paymentId,
    // Optional per-target key for the "one payment, many purchases" case (a
    // cart). Defaults to paymentId, so single purchases behave exactly as
    // before. The real paymentId still goes to the ledger.
    paymentRefKey = null,
    amount,
    expiresAt = null,
    session = null,
    source = 'ADMIN',
    createdBy = null,
    walletTxnId = null,
    // Hybrid/Razorpay funding details (paise).
    walletPaise,
    gatewayPaise,
    razorpayOrderId = null,
    razorpayPaymentId = null,
    paymentOrderId = null,
    paymentSource = null,
}) => {
    const courseQuery = Course.findById(assertId(courseId));
    if (session) courseQuery.session(session);
    const course = await courseQuery;
    if (!course) throw new AppError(404, 'Course not found');
    assertId(userId);

    // A lecture purchase must belong to this course and must not be deleted.
    let lesson = null;
    if (lessonId) {
        const lessonQuery = Lesson.findOne({ _id: assertId(lessonId), course: courseId, isDeleted: false });
        if (session) lessonQuery.session(session);
        lesson = await lessonQuery;
        if (!lesson) throw new AppError(404, 'Lesson not found');
    }
    const scope = lesson ? 'lesson' : 'course';
    const price = amount ?? (lesson ? lesson.price : course.price);
    const where = target(userId, courseId, lesson?._id || null);
    const paymentRef = String(paymentRefKey || paymentId || '');
    if (paymentId) paymentId = String(paymentId);

    // Exact funding split of this purchase. Older callers (wallet-only buys)
    // do not pass it, so derive it from the amount and funding source.
    const pricePaise = Math.round(Number(price) * 100);
    const funding = walletPaise !== undefined || gatewayPaise !== undefined
        ? {
            walletPaise: Math.max(0, Math.round(Number(walletPaise) || 0)),
            gatewayPaise: Math.max(0, Math.round(Number(gatewayPaise) || 0)),
        }
        : (source === 'WALLET'
            ? { walletPaise: Math.max(0, pricePaise || 0), gatewayPaise: 0 }
            : (source === 'RAZORPAY'
                ? { walletPaise: 0, gatewayPaise: Math.max(0, pricePaise || 0) }
                : { walletPaise: 0, gatewayPaise: 0 }));
    const resolvedSource = paymentSource || source;

    if (paymentRef) {
        const usedQuery = Purchase.findOne({ paymentIds: paymentRef });
        if (session) usedQuery.session(session);
        const used = await usedQuery;
        if (used) {
            const same = String(used.user) === String(userId)
                && String(used.course) === String(courseId)
                && String(used.lesson || '') === String(lesson?._id || '');
            if (!same) throw new AppError(409, 'Payment already used');
            return used; // repeated webhook (also after a refund: do not re-activate)
        }
    }

    const result = await Purchase.updateOne(
        where,
        {
            $set: {
                status: 'paid',
                amount: price,
                expiresAt,
                scope,
                lesson: lesson?._id || null,
                paymentSource: resolvedSource,
                walletPaise: funding.walletPaise,
                gatewayPaise: funding.gatewayPaise,
                paymentOrder: paymentOrderId || null,
                razorpayOrderId: razorpayOrderId ? String(razorpayOrderId) : null,
                razorpayPaymentId: razorpayPaymentId
                    ? String(razorpayPaymentId)
                    : (source === 'RAZORPAY' || source === 'HYBRID' ? (paymentId ? String(paymentId) : null) : null),
            },
            ...(paymentRef && { $addToSet: { paymentIds: paymentRef } }),
        },
        { upsert: true, session: session || undefined },
    );
    if (result.upsertedCount) {
        if (lesson) {
            await Lesson.updateOne({ _id: lesson._id }, { $inc: { purchasesCount: 1 } }, { session: session || undefined });
        } else {
            await Course.updateOne({ _id: courseId }, { $inc: { purchasesCount: 1 } }, { session: session || undefined });
        }
    }

    const purchaseQuery = Purchase.findOne(where);
    if (session) purchaseQuery.session(session);
    const purchase = await purchaseQuery;
    if (!purchase) throw new AppError(500, 'Purchase was not saved');

    await writeLedger(session, {
        // One row per money event: a re-buy after a refund (new payment id)
        // gets its own row, while webhook/retry replays stay deduped.
        key: `PURCHASE:${purchase._id}:${paymentRef || 'ADMIN'}`,
        entryType: 'PURCHASE',
        source,
        purchase,
        userId,
        courseId,
        lessonId: lesson?._id || null,
        scope,
        amount: price,
        currency: course.currency,
        paymentId,
        walletTxnId,
        createdBy,
        walletPaise: funding.walletPaise,
        gatewayPaise: funding.gatewayPaise,
        razorpayOrderId,
    });

    return purchase;
};

/**
 * Refund a purchase: revoke access, put the wallet part back, queue the
 * gateway part for a Razorpay refund, and keep an immutable REFUND ledger row.
 * Works for course and lecture purchases and for WALLET / RAZORPAY / HYBRID
 * funding. Call inside `withTransaction` so the status change, wallet credit,
 * refund intent and ledger row commit together. The actual Razorpay call is
 * made after commit by `refundTrainingPurchase` (trainingPayments service).
 */
export const refundPurchase = async ({ purchaseId, createdBy = null, session = null, refundToWallet = true }) => {
    const query = Purchase.findById(assertId(purchaseId));
    if (session) query.session(session);
    const purchase = await query;
    if (!purchase) throw new AppError(404, 'Purchase not found');

    const lastPayment = Array.isArray(purchase.paymentIds) && purchase.paymentIds.length
        ? purchase.paymentIds[purchase.paymentIds.length - 1]
        : 'NONE';

    const ledgerQuery = TrainingLedgerEntry.findOne({
        purchase: purchase._id,
        entryType: 'PURCHASE',
    }).sort({ createdAt: -1 });
    if (session) ledgerQuery.session(session);
    const purchaseEntry = await ledgerQuery;

    // Funding split: exact paise fields on the ledger row when present, else
    // derived from the funding source (older wallet purchases).
    let walletPaise = 0;
    let gatewayPaise = 0;
    if (purchaseEntry && (purchaseEntry.walletPaise !== undefined || purchaseEntry.gatewayPaise !== undefined)) {
        walletPaise = Math.max(0, Number(purchaseEntry.walletPaise || 0));
        gatewayPaise = Math.max(0, Number(purchaseEntry.gatewayPaise || 0));
    } else if (purchaseEntry?.source === 'WALLET') {
        walletPaise = Math.max(0, Math.round(Number(purchase.amount) * 100));
    } else if (purchaseEntry?.source === 'RAZORPAY') {
        gatewayPaise = Math.max(0, Math.round(Number(purchase.amount) * 100));
    }

    if (purchase.status !== 'refunded') {
        purchase.status = 'refunded';
        await purchase.save({ session: session || undefined });

        if (refundToWallet && walletPaise > 0) {
            const walletQuery = Wallet.findOne({ userId: purchase.user });
            if (session) walletQuery.session(session);
            const wallet = await walletQuery;
            if (wallet) {
                await creditWallet(
                    wallet._id,
                    walletPaise,
                    uuidv4(),
                    session || undefined,
                    {
                        idempotencyKey: `training-refund:${purchase._id}:${lastPayment}`,
                        type: 'REFUND',
                        referenceType: 'REFUND',
                        referenceId: String(purchase._id),
                        meta: {
                            courseId: String(purchase.course),
                            purchaseId: String(purchase._id),
                            walletPaise,
                            ...(gatewayPaise > 0 && { gatewayPaise }),
                            ...(purchase.lesson && { lessonId: String(purchase.lesson) }),
                        },
                    },
                );
            }
        }

        // The gateway part cannot be refunded with a database write alone.
        // Record a stable refund intent on the order; the service calls
        // Razorpay after this transaction commits and retries safely.
        if (refundToWallet && gatewayPaise > 0
            && ['RAZORPAY', 'HYBRID'].includes(purchaseEntry?.source)) {
            let orderQuery = null;
            if (purchase.paymentOrder) {
                orderQuery = TrainingPaymentOrder.findById(purchase.paymentOrder);
            } else {
                const gatewayPaymentId = purchase.razorpayPaymentId || purchaseEntry?.paymentId;
                if (gatewayPaymentId) {
                    orderQuery = TrainingPaymentOrder.findOne({ razorpayPaymentId: String(gatewayPaymentId) });
                }
            }
            if (session && orderQuery) orderQuery.session(session);
            const order = orderQuery ? await orderQuery : null;
            if (!order) {
                throw new AppError(
                    409,
                    'The gateway payment order for this purchase was not found.',
                    'PAYMENT_ORDER_MISSING',
                );
            }
            const refundKey = `training-refund:${purchase._id}:${lastPayment}`;
            if (!Array.isArray(order.refunds)) order.refunds = [];
            if (!order.refunds.some((refund) => refund.key === refundKey)) {
                order.refunds.push({
                    key: refundKey,
                    scope: 'PURCHASE',
                    purchase: purchase._id,
                    amountPaise: gatewayPaise,
                    receipt: refundReceipt(refundKey),
                    status: 'PENDING',
                    reason: 'PURCHASE_REFUND',
                });
                await order.save({ session: session || undefined });
            }
        }
    }

    await writeLedger(session, {
        key: `REFUND:${purchase._id}:${lastPayment}`,
        entryType: 'REFUND',
        source: 'ADMIN',
        purchase,
        userId: purchase.user,
        courseId: purchase.course,
        lessonId: purchase.lesson || null,
        scope: purchase.scope || (purchase.lesson ? 'lesson' : 'course'),
        amount: purchase.amount,
        currency: purchase.currency,
        walletPaise,
        gatewayPaise,
        razorpayOrderId: purchase.razorpayOrderId || undefined,
        createdBy,
    });

    return purchase;
};
