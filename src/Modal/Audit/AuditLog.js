import mongoose from 'mongoose';

/**
 * Append-only record of every sensitive action. Application code only inserts;
 * never update or delete audit rows.
 */
const auditLogSchema = new mongoose.Schema({
    actor_type: {
        type: String,
        enum: ['USER', 'ADMIN', 'SYSTEM'],
        default: 'SYSTEM',
    },
    actor_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    action: {
        type: String,
        required: true,
        index: true,
    },
    entity_type: {
        type: String,
        default: null,
    },
    entity_id: {
        type: mongoose.Schema.Types.ObjectId,
        default: null,
    },
    metadata: {
        type: mongoose.Schema.Types.Mixed,
        default: {},
    },
    ip: {
        type: String,
        default: null,
    },
    createdAt: {
        type: Date,
        default: Date.now,
    },
}, {
    timestamps: { createdAt: true, updatedAt: false },
});

auditLogSchema.index({ entity_type: 1, entity_id: 1, createdAt: -1 });
auditLogSchema.index({ actor_id: 1, createdAt: -1 });
auditLogSchema.index({ createdAt: -1 });

const AuditLog = mongoose.model('AuditLog', auditLogSchema);

export default AuditLog;
