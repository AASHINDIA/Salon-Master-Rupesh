import Salon from '../../Modal/Salon/Salon.js';
import User from '../../Modal/Users/User.js';
import SalonMember from '../../Modal/Salon/SalonMember.js';
import { normalizePhone } from '../../services/jobPostingImport.service.js';
import {
    getMembers,
    revokeMember,
    upsertMember,
} from '../../services/ownershipService.js';
import { ClaimError } from '../../services/claimError.js';
import { logAudit } from '../../services/auditService.js';
import { notifyMemberInvite } from '../../services/notificationService.js';

const resolveSalon = async (salonId, userId) => {
    const salon = salonId
        ? await Salon.findById(salonId)
        : await Salon.findOne({ owner_id: userId }).sort({ createdAt: 1 });

    if (!salon) {
        throw new ClaimError('SALON_NOT_FOUND', 'Salon not found', 404);
    }

    return salon;
};

const requireOwner = async (salon, userId) => {
    const owner =
        (salon.owner_id && String(salon.owner_id) === String(userId)) ||
        (salon.user_id && String(salon.user_id) === String(userId));

    if (!owner) {
        const member = await SalonMember.findOne({
            salon_id: salon._id,
            user_id: userId,
            role: { $in: ['OWNER', 'MANAGER'] },
            active: true,
        });

        if (!member) {
            throw new ClaimError('FORBIDDEN', 'Only the salon owner or a manager can manage the team.', 403);
        }
    }
};

const respond = (res, error, fallback) => {
    if (error instanceof ClaimError) {
        return res.status(error.status).json({
            success: false,
            code: error.code,
            message: error.message,
            ...(error.data ? { data: error.data } : {}),
        });
    }

    console.error(fallback, error);
    return res.status(500).json({
        success: false,
        message: fallback,
        error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
};

export const listTeam = async (req, res) => {
    try {
        const salon = await resolveSalon(req.query.salonId, req.user._id);
        await requireOwner(salon, req.user._id);

        const members = await getMembers(salon._id);

        return res.status(200).json({
            success: true,
            data: {
                salonId: salon._id,
                owner_id: salon.owner_id,
                members,
            },
        });
    } catch (error) {
        return respond(res, error, 'Unable to load team');
    }
};

export const addTeamMember = async (req, res) => {
    try {
        const { salonId, phone, name, role } = req.body;

        if (!['MANAGER', 'STAFF'].includes(role)) {
            return res.status(422).json({
                success: false,
                code: 'INVALID_ROLE',
                message: 'Role must be MANAGER or STAFF.',
            });
        }

        const salon = await resolveSalon(salonId, req.user._id);
        await requireOwner(salon, req.user._id);

        const normalized = normalizePhone(phone);
        if (!normalized.normalized) {
            return res.status(422).json({
                success: false,
                code: 'INVALID_PHONE',
                message: 'Enter a valid WhatsApp number.',
            });
        }

        let user = await User.findOne({
            whatsapp_number: { $in: normalized.variants },
        });

        let invited = false;

        if (!user) {
            user = await User.create({
                name: name && String(name).trim() ? String(name).trim() : 'Salon Team Member',
                whatsapp_number: normalized.normalized,
                domain_type: 'salon',
                auth_provider: 'local',
                imported: true,
                otp_verified: false,
            });
            invited = true;
        }

        const member = await upsertMember({
            salonId: salon._id,
            userId: user._id,
            role,
            isPrimary: false,
            status: invited ? 'PENDING_INVITE' : 'ACTIVE',
            addedBy: req.user._id,
        });

        await logAudit({
            actorType: 'USER',
            actorId: req.user._id,
            action: invited ? 'MEMBER_INVITED' : 'MEMBER_ADDED',
            entityType: 'SalonMember',
            entityId: member._id,
            metadata: { salonId: String(salon._id), userId: String(user._id), role },
            ip: req.ip,
        });

        await notifyMemberInvite(user._id, salon, role);

        return res.status(201).json({
            success: true,
            message: invited ? 'Invitation created' : 'Team member added',
            data: {
                memberId: member._id,
                userId: user._id,
                role: member.role,
                status: member.status,
                invited,
            },
        });
    } catch (error) {
        if (error?.code === 11000) {
            return res.status(409).json({
                success: false,
                code: 'MEMBER_EXISTS',
                message: 'This person is already on the team.',
            });
        }
        return respond(res, error, 'Unable to add team member');
    }
};

export const updateTeamMemberRole = async (req, res) => {
    try {
        const { userId } = req.params;
        const { role, salonId } = req.body;

        if (!['MANAGER', 'STAFF'].includes(role)) {
            return res.status(422).json({
                success: false,
                code: 'INVALID_ROLE',
                message: 'Role must be MANAGER or STAFF.',
            });
        }

        const salon = await resolveSalon(salonId, req.user._id);
        await requireOwner(salon, req.user._id);

        const member = await SalonMember.findOne({
            salon_id: salon._id,
            user_id: userId,
            active: true,
        });

        if (!member) {
            return res.status(404).json({
                success: false,
                code: 'MEMBER_NOT_FOUND',
                message: 'Team member not found.',
            });
        }

        if (member.role === 'OWNER') {
            return res.status(409).json({
                success: false,
                code: 'CANNOT_CHANGE_OWNER',
                message: 'Transfer ownership to change the owner role.',
            });
        }

        member.role = role;
        await member.save();

        await logAudit({
            actorType: 'USER',
            actorId: req.user._id,
            action: 'MEMBER_ROLE_UPDATED',
            entityType: 'SalonMember',
            entityId: member._id,
            metadata: { salonId: String(salon._id), userId: String(userId), role },
            ip: req.ip,
        });

        return res.status(200).json({ success: true, data: member });
    } catch (error) {
        return respond(res, error, 'Unable to update team member');
    }
};

export const removeTeamMember = async (req, res) => {
    try {
        const { userId } = req.params;
        const salon = await resolveSalon(req.query.salonId || req.body.salonId, req.user._id);
        await requireOwner(salon, req.user._id);

        if (String(userId) === String(req.user._id)) {
            return res.status(409).json({
                success: false,
                code: 'CANNOT_REMOVE_SELF',
                message: 'You cannot remove yourself. Transfer ownership instead.',
            });
        }

        const member = await revokeMember({
            salonId: salon._id,
            userId,
            actorId: req.user._id,
        });

        return res.status(200).json({
            success: true,
            message: 'Team member removed',
            data: { memberId: member._id },
        });
    } catch (error) {
        return respond(res, error, 'Unable to remove team member');
    }
};
