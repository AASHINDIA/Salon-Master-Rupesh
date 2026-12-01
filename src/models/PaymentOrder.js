import mongoose, { Schema, model } from 'mongoose';

const PaymentOrderSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'WalletUser', required: true },
  walletId: { type: Schema.Types.ObjectId, ref: 'WalletAccount', required: true },
  razorpayOrderId: { type: String, required: true, unique: true },
  razorpayPaymentId: { type: String, required: true, unique: true },
  amount: { type: Number, required: true },
  status: { type: String, enum: ['CREATED', 'PAID', 'FAILED', 'EXPIRED'], required: true, default: 'CREATED' },
  refunds: [
    {
      refundId: { type: String, required: true },
      amount: { type: Number, required: true },
      status: { type: String, enum: ['PENDING', 'PROCESSING', 'SUCCESS', 'FAILED'], default: 'PENDING' },
    },
  ],
  rawWebhook: { type: Schema.Types.Mixed },
}, { timestamps: true });

export const PaymentOrder = model('PaymentOrder', PaymentOrderSchema);