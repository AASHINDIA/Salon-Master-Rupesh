// Utility helpers: purchase.
//
// `grantAccess` is the single place that creates or re-activates a purchase:
// either the whole course (`lessonId` empty) or one lecture. It accepts a Mongo
// session so a wallet debit and the purchase commit (or roll back) together.
import Course from '../../Modal/Training/Course.js';
import Lesson from '../../Modal/Training/Lesson.js';
import { Purchase } from '../../Modal/Training/Engagement.js';
import { TrainingLedgerEntry } from '../../models/TrainingLedgerEntry.js';
import { Wallet } from '../../models/Wallet.js';
import { creditWallet } from '../../modules/wallet/service.js';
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
        // Two copies of one webhook arrived together; the second read returns
        // the row created by the winner.
        return grant(input);
    }
};

// One ledger row per purchase and per refund, no matter how many retries.
const writeLedger = async (session, {
    key, entryType, source, purchase, userId, courseId, lessonId,
    scope, amount, currency, paymentId, walletTxnId, createdBy,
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
                    ...(createdBy && { createdBy }),
                },
            },
            { upsert: true, session: session || undefined },
        );
    } catch (e) {
        // Duplicate key = another request already wrote this exact ledger row.
        if (e.code !== 11000) throw e;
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
    });

    return purchase;
};

/**
 * Refund a purchase: revoke access, put wallet money back and keep an immutable
 * REFUND ledger row. Works for course and lecture purchases. Call inside
 * `withTransaction` so the status change, the wallet credit and the ledger row
 * commit together.
 */
export const refundPurchase = async ({ purchaseId, createdBy = null, session = null, refundToWallet = true }) => {
    const query = Purchase.findById(assertId(purchaseId));
    if (session) query.session(session);
    const purchase = await query;
    if (!purchase) throw new AppError(404, 'Purchase not found');

    const lastPayment = Array.isArray(purchase.paymentIds) && purchase.paymentIds.length
        ? purchase.paymentIds[purchase.paymentIds.length - 1]
        : 'NONE';

    if (purchase.status !== 'refunded') {
        purchase.status = 'refunded';
        await purchase.save({ session: session || undefined });

        // Only wallet money is returned automatically. Admin grants never took
        // money, and Razorpay refunds must be issued through the gateway.
        if (refundToWallet && Number(purchase.amount) > 0) {
            const ledgerQuery = TrainingLedgerEntry.findOne({
                purchase: purchase._id,
                entryType: 'PURCHASE',
            }).sort({ createdAt: -1 });
            if (session) ledgerQuery.session(session);
            const purchaseEntry = await ledgerQuery;

            if (purchaseEntry?.source === 'WALLET') {
                const walletQuery = Wallet.findOne({ userId: purchase.user });
                if (session) walletQuery.session(session);
                const wallet = await walletQuery;
                if (wallet) {
                    await creditWallet(
                        wallet._id,
                        Math.round(Number(purchase.amount) * 100),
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
                                ...(purchase.lesson && { lessonId: String(purchase.lesson) }),
                            },
                        },
                    );
                }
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
        createdBy,
    });

    return purchase;
};
