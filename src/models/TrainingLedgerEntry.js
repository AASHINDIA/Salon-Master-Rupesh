// Append-only ledger for training money events.
//
// Every purchase gets exactly one PURCHASE row and at most one REFUND row.
// Wallet debits also write the wallet's own Transaction + LedgerEntry, so the
// balance history and the business history stay separate but linked.
import mongoose, { Schema, model } from 'mongoose';

const TrainingLedgerEntrySchema = new Schema({
    // Stable unique key makes retries/duplicate events safe.
    key: { type: String, required: true, unique: true },
    entryType: { type: String, enum: ['PURCHASE', 'REFUND'], required: true },
    source: { type: String, enum: ['WALLET', 'RAZORPAY', 'HYBRID', 'ADMIN'], required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    course: { type: Schema.Types.ObjectId, ref: 'TrainingCourse', required: true },
    // null for a course purchase; set for a single-lecture purchase.
    lesson: { type: Schema.Types.ObjectId, ref: 'TrainingLesson', default: null },
    scope: { type: String, enum: ['course', 'lesson'], default: 'course' },
    purchase: { type: Schema.Types.ObjectId, ref: 'TrainingCoursePurchase', required: true },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'INR' },
    // Wallet transaction id or Razorpay payment id.
    paymentId: { type: String },
    walletTxnId: { type: String },
    // Exact funding split in paise (WALLET: walletPaise; RAZORPAY: gatewayPaise;
    // HYBRID: both; ADMIN: both 0).
    walletPaise: { type: Number },
    gatewayPaise: { type: Number },
    razorpayOrderId: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    meta: { type: Schema.Types.Mixed, default: {} },
}, { timestamps: true });

TrainingLedgerEntrySchema.index({ user: 1, createdAt: -1 });
TrainingLedgerEntrySchema.index({ course: 1, createdAt: -1 });
TrainingLedgerEntrySchema.index({ purchase: 1, entryType: 1 });
TrainingLedgerEntrySchema.index({ paymentId: 1 }, { sparse: true });

export const TrainingLedgerEntry = model('TrainingLedgerEntry', TrainingLedgerEntrySchema);
export default TrainingLedgerEntry;
