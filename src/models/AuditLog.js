import mongoose, { Schema, model } from 'mongoose';

const AuditLogSchema = new Schema({
  actor: { type: Schema.Types.ObjectId, ref: 'WalletUser', required: true },
  action: { type: String, required: true },
  entity: { type: String, required: true },
  before: { type: Schema.Types.Mixed },
  after: { type: Schema.Types.Mixed },
  ip: { type: String },
}, { timestamps: true });

// Indexes
AuditLogSchema.index({ actor: 1, createdAt: -1 });
AuditLogSchema.index({ entity: 1, createdAt: -1 });

// Namespaced to avoid clashing with the application's `AuditLog` model
// (src/Modal/Audit/AuditLog.js). The JS export stays `AuditLog` for callers.
export const AuditLog = model('WalletAuditLog', AuditLogSchema, 'wallet_audit_logs');