import mongoose, { Schema, model } from 'mongoose';

const OutboxSchema = new Schema({
  eventType: { type: String, required: true },
  payload: { type: Schema.Types.Mixed, required: true },
  channels: [{ type: String }],
  status: { type: String, enum: ['PENDING', 'SENT', 'FAILED'], default: 'PENDING' },
  attempts: { type: Number, default: 0 },
  nextRetryAt: { type: Date },
}, { timestamps: true });

// Indexes
OutboxSchema.index({ status: 1, nextRetryAt: 1 });
OutboxSchema.index({ eventType: 1 });

export const Outbox = model('Outbox', OutboxSchema);