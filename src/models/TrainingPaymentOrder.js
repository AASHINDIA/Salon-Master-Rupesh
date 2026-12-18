// Database model: a Razorpay checkout order for a training purchase.
//
// A hybrid purchase reserves the wallet part with a HOLD while the user pays
// the gateway remainder. On a successful payment verification/webhook the hold
// is CAPTUREd and every purchase row is granted in the same Mongo transaction.
// If the cart changes or the wallet portion is no longer available after
// payment, the order records a gateway refund intent instead of keeping money
// without granting access.
import mongoose, { Schema, model } from 'mongoose';

const OrderItemSchema = new Schema({
    type: { type: String, enum: ['course', 'lesson'], required: true },
    id: { type: Schema.Types.ObjectId, required: true },
    course: { type: Schema.Types.ObjectId, ref: 'TrainingCourse', required: true },
    lesson: { type: Schema.Types.ObjectId, ref: 'TrainingLesson', default: null },
    title: { type: String, default: null },
    pricePaise: { type: Number, required: true, min: 1 },
    walletPaise: { type: Number, required: true, min: 0 },
    gatewayPaise: { type: Number, required: true, min: 0 },
}, { _id: false });

const RefundSchema = new Schema({
    key: { type: String, required: true },
    scope: { type: String, enum: ['ORDER', 'PURCHASE'], default: 'ORDER' },
    purchase: { type: Schema.Types.ObjectId, ref: 'TrainingCoursePurchase', default: null },
    amountPaise: { type: Number, required: true, min: 1 },
    receipt: { type: String, required: true },
    status: {
        type: String,
        enum: ['PENDING', 'PROCESSING', 'REFUNDED', 'FAILED'],
        default: 'PENDING',
    },
    razorpayRefundId: { type: String, default: null },
    error: { type: String, default: null },
    reason: { type: String, default: null },
}, { timestamps: true });

const TrainingPaymentOrderSchema = new Schema({
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    // Optional client retry key. Unique per user while the attempt is live;
    // unset once the attempt reaches a terminal unpaid/refunded state.
    clientKey: { type: String },
    fingerprint: { type: String, required: true },
    items: { type: [OrderItemSchema], default: [] },
    skipped: { type: Schema.Types.Mixed, default: [] },
    totalPaise: { type: Number, required: true, min: 1 },
    walletPaise: { type: Number, required: true, min: 0, default: 0 },
    gatewayPaise: { type: Number, required: true, min: 1 },
    mode: { type: String, enum: ['HYBRID', 'RAZORPAY'], required: true },
    currency: { type: String, default: 'INR' },
    // How the client chose the wallet part: MAX (use as much as possible),
    // CUSTOM (requestedWalletPaise), or GATEWAY (pay fully through Razorpay).
    walletPreference: { type: String, enum: ['MAX', 'CUSTOM', 'GATEWAY'], default: 'MAX' },
    requestedWalletPaise: { type: Number, default: null },
    status: {
        type: String,
        enum: [
            'RESERVED', 'CREATED', 'PAID', 'FAILED', 'EXPIRED', 'CANCELLED',
            'REFUND_PENDING', 'REFUNDED',
        ],
        default: 'RESERVED',
    },
    walletId: { type: Schema.Types.ObjectId, ref: 'WalletAccount', default: null },
    walletHoldTxnId: { type: String, default: null },
    walletCaptureTxnId: { type: String, default: null },
    razorpayOrderId: { type: String },
    razorpayPaymentId: { type: String },
    expiresAt: { type: Date, required: true },
    paidAt: { type: Date, default: null },
    failureReason: { type: String, default: null },
    lastFailedPaymentId: { type: String, default: null },
    refunds: { type: [RefundSchema], default: [] },
    rawOrder: { type: Schema.Types.Mixed },
    rawPayment: { type: Schema.Types.Mixed },
}, { timestamps: true });

// Sparse unique indexes so many pending docs without these fields never collide.
TrainingPaymentOrderSchema.index({ razorpayOrderId: 1 }, { unique: true, sparse: true });
TrainingPaymentOrderSchema.index({ razorpayPaymentId: 1 }, { unique: true, sparse: true });
// Partial unique index: only orders that actually carry a client retry key are
// indexed, so orders without a key (or after clientKey is unset on expiry)
// never collide on (user, null).
TrainingPaymentOrderSchema.index(
    { user: 1, clientKey: 1 },
    {
        unique: true,
        partialFilterExpression: { clientKey: { $type: 'string' } },
    },
);
TrainingPaymentOrderSchema.index({ status: 1, expiresAt: 1 });
TrainingPaymentOrderSchema.index({ user: 1, createdAt: -1 });

export const TrainingPaymentOrder = model('TrainingPaymentOrder', TrainingPaymentOrderSchema);
export default TrainingPaymentOrder;
