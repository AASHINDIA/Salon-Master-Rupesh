import mongoose from 'mongoose';

/**
 * Every ownership change is written here, independent of the audit log, so the
 * "who owned this salon and when" question has a single readable timeline.
 */
const ownershipHistorySchema = new mongoose.Schema({
    salon_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Salon',
        required: true,
        index: true,
    },
    from_user_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    to_user_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    reason: {
        type: String,
        enum: [
            'CLAIM_APPROVED',
            'DISPUTE_TRANSFER',
            'VOLUNTARY_TRANSFER',
            'ADMIN_OVERRIDE',
            'SALE',
            'RELEASE',
        ],
        required: true,
    },
    claim_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'SalonClaim',
        default: null,
    },
    dispute_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Dispute',
        default: null,
    },
    decided_by: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    createdAt: {
        type: Date,
        default: Date.now,
    },
}, {
    timestamps: { createdAt: true, updatedAt: false },
});

ownershipHistorySchema.index({ salon_id: 1, createdAt: -1 });

const OwnershipHistory = mongoose.model('OwnershipHistory', ownershipHistorySchema);

export default OwnershipHistory;
