import mongoose, { Schema, model } from 'mongoose';

/**
 * Every attempt to pay for a job posting (wallet or Razorpay).
 *
 * The `JobPosting.payment` sub-document stores the current successful payment,
 * while this collection keeps the complete history (created / failed /
 * abandoned orders included) for audits and support.
 */
const JobPostingPaymentSchema = new Schema(
  {
    job_id: { type: Schema.Types.ObjectId, ref: 'JobPosting', required: true, index: true },
    salon_id: { type: Schema.Types.ObjectId, ref: 'Salon', required: true },
    owner_id: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },

    method: { type: String, enum: ['WALLET', 'RAZORPAY', 'FREE', 'ADMIN'], required: true },
    amount_paise: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'INR' },
    status: {
      type: String,
      enum: ['CREATED', 'PAID', 'FAILED', 'EXPIRED', 'REFUNDED'],
      default: 'CREATED',
      index: true,
    },

    entitlement_id: { type: Schema.Types.ObjectId, ref: 'Entitlement', default: null },
    wallet_id: { type: Schema.Types.ObjectId, ref: 'WalletAccount', default: null },
    wallet_txn_id: { type: String, default: null },

    razorpay_order_id: { type: String, trim: true },
    razorpay_payment_id: { type: String, trim: true },
    receipt: { type: String, trim: true },
    failure_reason: { type: String, trim: true },
    raw_payload: { type: Schema.Types.Mixed },
    paid_at: { type: Date, default: null },
  },
  { timestamps: true }
);

// Sparse so many records can exist before a Razorpay id is assigned, and so
// wallet payments (no order id) never collide on an empty string.
JobPostingPaymentSchema.index({ razorpay_order_id: 1 }, { unique: true, sparse: true });
JobPostingPaymentSchema.index({ razorpay_payment_id: 1 }, { unique: true, sparse: true });
JobPostingPaymentSchema.index({ job_id: 1, status: 1, createdAt: -1 });

export const JobPostingPayment = model('JobPostingPayment', JobPostingPaymentSchema);

export default JobPostingPayment;
