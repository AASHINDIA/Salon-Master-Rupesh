import mongoose, { Schema, model } from 'mongoose';

/**
 * One row per paid unlock/purchase of any resource.
 *
 * `(owner_id, resource_type, resource_id, resource_use_id)` is unique so the
 * database prevents double-charge for the same resource+job combination.
 */
const EntitlementSchema = new Schema(
  {
    owner_id: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    resource_type: { type: String, required: true, trim: true },
    resource_id: { type: String, required: true, trim: true },
    resource_use_id: { type: String, trim: true, default: '' },

    price_paise: { type: Number, required: true, min: 0, default: 0 },
    wallet_txn_id: { type: String },
    // Gateway payment id (e.g. Razorpay `pay_xxx`) for direct payments.
    external_txn_id: { type: String },
    granted_via: {
      type: String,
      enum: ['WALLET', 'RAZORPAY', 'HIRED', 'FREE', 'ADMIN', 'PREMIUM'],
      default: 'WALLET',
    },
    status: {
      type: String,
      enum: ['ACTIVE', 'REFUNDED', 'REVOKED', 'EXPIRED'],
      default: 'ACTIVE',
    },
    expires_at: { type: Date, default: null },
    meta: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

EntitlementSchema.index(
  { owner_id: 1, resource_type: 1, resource_id: 1, resource_use_id: 1 },
  { unique: true }
);
EntitlementSchema.index({ resource_type: 1, resource_id: 1 });
EntitlementSchema.index({ status: 1, createdAt: -1 });
EntitlementSchema.index({ wallet_txn_id: 1 });

EntitlementSchema.methods.isActive = function isActive() {
  if (this.status !== 'ACTIVE') return false;
  return !this.expires_at || this.expires_at > new Date();
};

export const Entitlement = model('Entitlement', EntitlementSchema);
