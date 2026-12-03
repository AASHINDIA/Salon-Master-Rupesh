import mongoose, { Schema, model } from 'mongoose';

const PaymentOrderSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  walletId: { type: Schema.Types.ObjectId, ref: 'WalletAccount', required: true },
  razorpayOrderId: { type: String, required: true, unique: true },
  // A payment id only exists after checkout. It must be optional and the
  // unique index sparse, otherwise every order created with an empty string
  // would collide on the unique constraint. No `default: null`: a sparse index
  // still indexes explicit nulls, which would collide across pending orders.
  razorpayPaymentId: { type: String },
  amount: { type: Number, required: true },
  status: { type: String, enum: ['CREATED', 'PAID', 'FAILED', 'EXPIRED'], required: true, default: 'CREATED' },
  refunds: [
    {
      refundId: { type: String, required: true },
      amount: { type: Number, required: true },
      status: { type: String, enum: ['PENDING', 'PROCESSING', 'SUCCESS', 'FAILED'], default: 'PENDING' },
      // Razorpay's refund id, required to reconcile refund webhooks.
      razorpayRefundId: { type: String },
    },
  ],
  rawWebhook: { type: Schema.Types.Mixed },
}, { timestamps: true });

// Sparse so multiple orders can exist before a payment id is assigned.
PaymentOrderSchema.index({ razorpayPaymentId: 1 }, { unique: true, sparse: true });

export const PaymentOrder = model('PaymentOrder', PaymentOrderSchema);