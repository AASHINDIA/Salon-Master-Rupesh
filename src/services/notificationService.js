import Notification from '../Modal/Notification/NotificationSchema.js';
import { sendNotificationToUsers } from '../Utils/sendNotification.js';

/**
 * In-app notification + best-effort push. Both sides are best-effort: a
 * notification failure must never roll back a claim or ownership change.
 */
export const notifyUser = async ({
    userId,
    title,
    message,
    type = 'info',
    link = null,
    data = {},
}) => {
    if (!userId) return;

    try {
        await Notification.create({
            user: userId,
            title,
            message,
            type,
            link,
            data,
        });
    } catch (error) {
        console.error('In-app notification failed:', error.message);
    }

    try {
        await sendNotificationToUsers(
            [String(userId)],
            { title, body: message },
            { ...data, notificationType: type }
        );
    } catch (error) {
        // Push is optional; missing device tokens are normal.
        if (process.env.NODE_ENV === 'development') {
            console.warn('Push notification failed:', error.message);
        }
    }
};

export const notifyClaimStarted = (claimantId, salon) =>
    notifyUser({
        userId: claimantId,
        title: 'Claim started',
        message: `Verify the phone number for ${salon?.salon_name || 'your business'} to continue.`,
        type: 'info',
        data: { salonId: String(salon?._id || ''), screen: 'claim' },
    });

export const notifyClaimApproved = (userId, salon) =>
    notifyUser({
        userId,
        title: 'Business claimed',
        message: `You now manage ${salon?.salon_name || 'your business'} on SalonMaster.`,
        type: 'success',
        data: { salonId: String(salon?._id || ''), screen: 'dashboard' },
    });

export const notifyClaimRejected = (userId, salon, reason) =>
    notifyUser({
        userId,
        title: 'Claim needs attention',
        message: reason || `Your claim for ${salon?.salon_name || 'the business'} was rejected.`,
        type: 'warning',
        data: { salonId: String(salon?._id || ''), screen: 'claim' },
    });

export const notifyDocsRequired = (userId, salon, requiredDocs) =>
    notifyUser({
        userId,
        title: 'Documents required',
        message: `Upload ${requiredDocs} document(s) to finish claiming ${salon?.salon_name || 'your business'}.`,
        type: 'info',
        data: { salonId: String(salon?._id || ''), requiredDocs, screen: 'claim-documents' },
    });

export const notifyDisputeOpened = (ownerId, salon) =>
    notifyUser({
        userId: ownerId,
        title: 'Ownership request',
        message: `Someone requested ownership of ${salon?.salon_name || 'your business'}. Please respond.`,
        type: 'warning',
        data: { salonId: String(salon?._id || ''), screen: 'disputes' },
    });

export const notifyDisputeResolved = (userId, salon, resolution) =>
    notifyUser({
        userId,
        title: 'Dispute resolved',
        message: `The ownership dispute for ${salon?.salon_name || 'the business'} was resolved: ${resolution}.`,
        type: 'info',
        data: { salonId: String(salon?._id || ''), resolution, screen: 'disputes' },
    });

export const notifyOwnershipTransferred = (oldOwnerId, salon) =>
    notifyUser({
        userId: oldOwnerId,
        title: 'Ownership changed',
        message: `Ownership of ${salon?.salon_name || 'the business'} was transferred. If this was not you, contact support.`,
        type: 'error',
        data: { salonId: String(salon?._id || ''), screen: 'support' },
    });

export const notifyMemberInvite = (userId, salon, role) =>
    notifyUser({
        userId,
        title: 'Team invitation',
        message: `You were invited to join ${salon?.salon_name || 'a business'} as ${role}.`,
        type: 'info',
        data: { salonId: String(salon?._id || ''), role, screen: 'team' },
    });
