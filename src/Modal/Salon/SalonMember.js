import mongoose from 'mongoose';

/**
 * Membership is the authorization source of truth for a salon.
 * `Salon.owner_id` points at the primary owner; this collection carries the
 * full team (owner / manager / staff) and their lifecycle.
 */
const salonMemberSchema = new mongoose.Schema({
    salon_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Salon',
        required: true,
    },
    user_id: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
    },
    role: {
        type: String,
        enum: ['OWNER', 'MANAGER', 'STAFF'],
        required: true,
    },
    is_primary: {
        type: Boolean,
        default: false,
    },
    status: {
        type: String,
        enum: ['ACTIVE', 'REVOKED', 'PENDING_INVITE'],
        default: 'ACTIVE',
    },
    // Mirrors status === 'ACTIVE'. Used by the partial unique indexes because
    // MongoDB partial filters cannot express "status != REVOKED" portably.
    active: {
        type: Boolean,
        default: true,
    },
    added_by: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
    },
    revoked_at: {
        type: Date,
        default: null,
    },
}, {
    timestamps: true,
});

// One active membership per user per salon.
salonMemberSchema.index(
    { salon_id: 1, user_id: 1 },
    {
        name: 'uniq_active_member_per_salon',
        unique: true,
        partialFilterExpression: { active: true },
    }
);

// Exactly one active primary owner per salon.
salonMemberSchema.index(
    { salon_id: 1 },
    {
        name: 'uniq_primary_owner_per_salon',
        unique: true,
        partialFilterExpression: { role: 'OWNER', is_primary: true, active: true },
    }
);

salonMemberSchema.index({ user_id: 1, active: 1 });
salonMemberSchema.index({ salon_id: 1, role: 1, active: 1 });

const SalonMember = mongoose.model('SalonMember', salonMemberSchema);

export default SalonMember;
