import mongoose from 'mongoose';

/**
 * Fraud flags are intentionally generic: the same mechanism blocks a user, a
 * phone number, a device, an IP or a reused document hash.
 */
const fraudFlagSchema = new mongoose.Schema({
    entity_type: {
        type: String,
        enum: ['USER', 'SALON', 'PHONE', 'EMAIL', 'DEVICE', 'IP', 'DOC_HASH'],
        required: true,
    },
    entity_value: {
        type: String,
        required: true,
        index: true,
    },
    reason: {
        type: String,
        required: true,
    },
    severity: {
        type: String,
        enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'],
        default: 'MEDIUM',
    },
    active: {
        type: Boolean,
        default: true,
        index: true,
    },
    created_by: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    expires_at: {
        type: Date,
        default: null,
    },
}, {
    timestamps: true,
});

fraudFlagSchema.index({ entity_type: 1, entity_value: 1, active: 1 });
fraudFlagSchema.index({ createdAt: -1 });

const FraudFlag = mongoose.model('FraudFlag', fraudFlagSchema);

export default FraudFlag;
