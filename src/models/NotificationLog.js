import mongoose, { Schema, model } from 'mongoose';

const NotificationLogSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'WalletUser', required: true },
  channel: { type: String, enum: ['EMAIL', 'WHATSAPP'], required: true },
  template: { type: String, required: true },
  status: { type: String, enum: ['SUCCESS', 'FAILED'], required: true },
  providerId: { type: String },
  error: { type: String },
  createdAt: { type: Date, default: Date.now },
});

export const NotificationLog = model('NotificationLog', NotificationLogSchema);