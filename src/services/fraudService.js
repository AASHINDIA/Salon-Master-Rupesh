import FraudFlag from '../Modal/Fraud/FraudFlag.js';
import SalonClaim from '../Modal/Salon/SalonClaim.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export const flagEntity = async ({
    entityType,
    entityValue,
    reason,
    severity = 'MEDIUM',
    createdBy = null,
    expiresAt = null,
}) => {
    if (!entityType || !entityValue) return null;

    try {
        return await FraudFlag.findOneAndUpdate(
            { entity_type: entityType, entity_value: String(entityValue), active: true },
            {
                $setOnInsert: {
                    entity_type: entityType,
                    entity_value: String(entityValue),
                    reason,
                    severity,
                    created_by: createdBy,
                    expires_at: expiresAt,
                },
            },
            { upsert: true, new: true }
        );
    } catch (error) {
        console.error('Fraud flag write failed:', error.message);
        return null;
    }
};

export const isFlagged = async ({ entityType, entityValue }) => {
    if (!entityValue) return false;

    const flag = await FraudFlag.findOne({
        entity_type: entityType,
        entity_value: String(entityValue),
        active: true,
        $or: [{ expires_at: null }, { expires_at: { $gt: new Date() } }],
    }).lean();

    return Boolean(flag);
};

export const flagDuplicateDocument = async ({ fileHash, claimId, userId = null }) => {
    if (!fileHash) return null;

    const existing = await SalonClaim.findOne({
        _id: { $ne: claimId },
        'documents.file_hash': fileHash,
    })
        .select('_id claimant_id')
        .lean();

    if (!existing) return null;

    await flagEntity({
        entityType: 'DOC_HASH',
        entityValue: fileHash,
        reason: `Document reused in claim ${existing._id}`,
        severity: 'HIGH',
    });

    if (userId) {
        await flagEntity({
            entityType: 'USER',
            entityValue: String(userId),
            reason: `Reused document hash ${fileHash}`,
            severity: 'HIGH',
        });
    }

    return existing;
};

export const detectClaimAbuse = async ({ userId, ip }) => {
    const since = new Date(Date.now() - DAY_MS);

    if (userId) {
        const count = await SalonClaim.countDocuments({
            claimant_id: userId,
            createdAt: { $gte: since },
        });

        if (count > 5) {
            await flagEntity({
                entityType: 'USER',
                entityValue: String(userId),
                reason: `${count} claims in 24h`,
                severity: 'MEDIUM',
            });
        }
    }

    if (ip) {
        const count = await SalonClaim.countDocuments({
            ip,
            createdAt: { $gte: since },
        });

        if (count > 20) {
            await flagEntity({
                entityType: 'IP',
                entityValue: String(ip),
                reason: `${count} claims in 24h`,
                severity: 'MEDIUM',
            });
        }
    }
};
