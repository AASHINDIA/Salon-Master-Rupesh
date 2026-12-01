import mongoose, { Schema, model } from 'mongoose';

const WalletSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'WalletUser', required: true, unique: true },
  balance: { type: Number, required: true, default: 0 },
  heldBalance: { type: Number, required: true, default: 0 },
  currency: { type: String, required: true, default: 'INR' },
  status: { type: String, enum: ['ACTIVE', 'FROZEN', 'CLOSED'], default: 'ACTIVE' },
  version: { type: Number, required: true, default: 0 },
  limits: {
    dailyMax: { type: Number, default: 10000000 }, // 1,00,000 INR in paise
    perTxnMax: { type: Number, default: 2000000 }, // 20,000 INR in paise
    maxBalance: { type: Number, default: 100000000 }, // 10,00,000 INR in paise
  },
}, { timestamps: true });

// Namespaced to avoid clashing with the application's `Wallet` model
// (src/Modal/Wallet/Wallet.js). The JS export stays `Wallet` for callers.
export const Wallet = model('WalletAccount', WalletSchema, 'wallet_accounts');