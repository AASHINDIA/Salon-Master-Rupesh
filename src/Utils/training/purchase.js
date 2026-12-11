// Utility helpers: purchase.
import Course from '../../Modal/Training/Course.js';
import { Purchase } from '../../Modal/Training/Engagement.js';
import { AppError, assertId } from './http.js';

/**
 * Call this from your payment webhook AFTER the gateway signature is verified.
 * Safe to call many times for the same payment.
 */
export const grantAccess = async (input) => {
    try {
        return await grant(input);
    } catch (e) {
        if (e.code !== 11000) throw e;
        return grant(input); // two copies of one webhook arrived together
    }
};

// Create or update a purchase.
const grant = async ({ userId, courseId, paymentId, amount, expiresAt = null }) => {
    const course = await Course.findById(assertId(courseId));
    if (!course) throw new AppError(404, 'Course not found');
    assertId(userId);

    if (paymentId) {
        paymentId = String(paymentId);
        const used = await Purchase.findOne({ paymentIds: paymentId });
        if (used) {
            if (String(used.user) !== String(userId) || String(used.course) !== String(courseId)) {
                throw new AppError(409, 'Payment already used');
            }
            return used; // repeated webhook (also after a refund: do not re-activate)
        }
    }

    const result = await Purchase.updateOne(
        { user: userId, course: courseId },
        {
            $set: { status: 'paid', amount: amount ?? course.price, expiresAt },
            ...(paymentId && { $addToSet: { paymentIds: paymentId } }),
        },
        { upsert: true },
    );
    if (result.upsertedCount) await Course.updateOne({ _id: courseId }, { $inc: { purchasesCount: 1 } });
    return Purchase.findOne({ user: userId, course: courseId });
};
