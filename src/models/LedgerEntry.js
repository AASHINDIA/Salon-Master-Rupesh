import mongoose, { Schema, model } from 'mongoose';

const LedgerEntrySchema = new Schema({
  txnId: { type: String, required: true },
  walletId: { type: Schema.Types.ObjectId, ref: 'WalletAccount', required: true },
  direction: { type: String, enum: ['DEBIT', 'CREDIT'], required: true },
  amount: { type: Number, required: true },
  balanceAfter: { type: Number, required: true },
}, { timestamps: { createdAt: true, updatedAt: false } });

// Indexes
LedgerEntrySchema.index({ walletId: 1, createdAt: -1 });
LedgerEntrySchema.index({ txnId: 1 });
LedgerEntrySchema.index({ createdAt: -1 });

export const LedgerEntry = model('LedgerEntry', LedgerEntrySchema);