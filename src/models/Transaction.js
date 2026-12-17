import mongoose, { Schema, model } from 'mongoose';

const TransactionSchema = new Schema({
  txnId: { type: String, required: true, unique: true },
  walletId: { type: Schema.Types.ObjectId, ref: 'WalletAccount', required: true },
  type: { type: String, enum: ['TOPUP', 'DEBIT', 'CREDIT', 'TRANSFER', 'REFUND', 'REVERSAL', 'HOLD', 'RELEASE', 'CAPTURE'], required: true },
  amount: { type: Number, required: true },
  status: { type: String, enum: ['INITIATED', 'PENDING', 'SUCCESS', 'FAILED', 'REVERSED', 'PARTIALLY_REFUNDED', 'REFUNDED'], required: true, default: 'INITIATED' },
  idempotencyKey: { type: String, required: true },
  referenceType: { type: String, enum: ['PAYMENT_ORDER', 'TRANSFER', 'REFUND', 'HOLD', 'MANUAL', 'TRAINING_COURSE', 'TRAINING_LESSON', 'TRAINING_CART', 'TRAINING_ORDER'] },
  referenceId: { type: String },
  reversalOf: { type: Schema.Types.ObjectId, ref: 'Transaction' },
  meta: { type: Schema.Types.Mixed, default: {} },
  failureReason: { type: String },
}, { timestamps: true });

// Indexes
TransactionSchema.index({ walletId: 1, idempotencyKey: 1 }, { unique: true });
TransactionSchema.index({ walletId: 1, createdAt: -1 });
TransactionSchema.index({ referenceType: 1, referenceId: 1 });
TransactionSchema.index({ reversalOf: 1 });
TransactionSchema.index({ status: 1 });

export const Transaction = model('Transaction', TransactionSchema);