import AuditLog from '../Modal/Audit/AuditLog.js';

/**
 * Write an audit row. Auditing must never break the caller's transaction, so
 * failures are logged and swallowed.
 */
export const logAudit = async ({
    actorType = 'SYSTEM',
    actorId = null,
    action,
    entityType = null,
    entityId = null,
    metadata = {},
    ip = null,
}) => {
    try {
        await AuditLog.create({
            actor_type: actorType,
            actor_id: actorId,
            action,
            entity_type: entityType,
            entity_id: entityId,
            metadata,
            ip,
        });
    } catch (error) {
        console.error('Audit write failed:', action, error.message);
    }
};

export const actorFromRequest = (req) => {
    if (!req?.user) return { actorType: 'SYSTEM', actorId: null };
    const isAdmin = ['admin', 'superadmin'].includes(req.user.domain_type);
    return {
        actorType: isAdmin ? 'ADMIN' : 'USER',
        actorId: req.user._id,
    };
};
