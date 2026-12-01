import mongoose, { Schema, model } from 'mongoose';

const WebhookEventSchema = new Schema({
  eventId: { type: String, required: true, unique: true },
  type: { type: String, required: true },
  payload: { type: Schema.Types.Mixed, required: true },
  processedAt: { type: Date },
  status: { type: String, enum: ['PENDING', 'PROCESSED', 'FAILED'], default: 'PENDING' },
}, { timestamps: true });

// Indexes
WebhookEventSchema.index({ type: 1, processedAt: -1 });

export const WebhookEvent = model('WebhookEvent', WebhookEventSchema);