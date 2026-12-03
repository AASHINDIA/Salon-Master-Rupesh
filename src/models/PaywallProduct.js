import mongoose, { Schema, model } from 'mongoose';

/**
 * Price catalogue for paid resources (paywall products).
 *
 * Management can change a price here without a deploy. Individual resources
 * may still provide their own override (for example a training video linked to
 * a Plan, or a job posting with a custom unlock price).
 */
const PaywallProductSchema = new Schema(
  {
    code: { type: String, required: true, unique: true, trim: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true, maxlength: 500 },
    price_paise: { type: Number, required: true, min: 0, default: 0 },
    currency: { type: String, enum: ['INR'], default: 'INR' },
    is_active: { type: Boolean, default: true },
    meta: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

PaywallProductSchema.index({ is_active: 1, code: 1 });

export const PaywallProduct = model('PaywallProduct', PaywallProductSchema);
