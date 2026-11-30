import SalonClaim from '../Modal/Salon/SalonClaim.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const clamp = (value) => Math.max(0, Math.min(100, Math.round(value)));

const monthsSince = (date) => {
    if (!date) return null;
    const diff = Date.now() - new Date(date).getTime();
    return diff / (30 * DAY_MS);
};

/**
 * Four-signal trust score. Deliberately small so it can be explained to a
 * reviewer and tuned without a data science project.
 */
export const computeTrustScore = async ({ salon, claimant }) => {
    const breakdown = {};
    let score = 0;

    // The phone was just proven by OTP. This is the one signal every claim has.
    score += 10;
    breakdown.otpVerified = 10;

    const source =
        salon.phone_source || (salon.source === 'csv' ? 'IMPORT' : 'OWNER');

    if (source === 'OWNER' || source === 'FIELD_AGENT') {
        score += 40;
        breakdown.phoneSource = 40;
    } else if (source === 'CUSTOMER') {
        score += 25;
        breakdown.phoneSource = 25;
    } else {
        score += 10;
        breakdown.phoneSource = 10;
    }

    const phoneAgeMonths = monthsSince(salon.phone_updated_at || salon.createdAt);
    if (phoneAgeMonths !== null && phoneAgeMonths < 6) {
        score += 15;
        breakdown.phoneAge = 15;
    } else if (phoneAgeMonths !== null && phoneAgeMonths < 18) {
        score += 8;
        breakdown.phoneAge = 8;
    } else {
        breakdown.phoneAge = 0;
    }

    if (claimant?._id) {
        const accountAgeDays = claimant.createdAt
            ? (Date.now() - new Date(claimant.createdAt).getTime()) / DAY_MS
            : 0;

        if (accountAgeDays > 7) {
            score += 5;
            breakdown.accountAge = 5;
        } else {
            breakdown.accountAge = 0;
        }

        const since = new Date(Date.now() - 90 * DAY_MS);
        const rejected = await SalonClaim.countDocuments({
            claimant_id: claimant._id,
            status: 'REJECTED',
            updatedAt: { $gte: since },
        });

        if (rejected === 0) {
            score += 10;
            breakdown.history = 10;
        } else {
            const penalty = Math.min(30, rejected * 10);
            score -= penalty;
            breakdown.history = -penalty;
        }

        const lastDay = new Date(Date.now() - DAY_MS);
        const recentClaims = await SalonClaim.countDocuments({
            claimant_id: claimant._id,
            createdAt: { $gte: lastDay },
        });

        if (recentClaims > 5) {
            score -= 30;
            breakdown.velocity = -30;
        } else {
            breakdown.velocity = 0;
        }
    } else {
        breakdown.accountAge = 0;
        breakdown.history = 0;
        breakdown.velocity = 0;
    }

    if (salon.is_high_value) {
        score -= 20;
        breakdown.highValue = -20;
    } else {
        breakdown.highValue = 0;
    }

    const finalScore = clamp(score);
    const path =
        finalScore >= 70 ? 'AUTO' : finalScore >= 40 ? 'DOCS_1' : 'DOCS_2';

    return {
        score: finalScore,
        breakdown,
        path,
        requiredDocs: path === 'AUTO' ? 0 : path === 'DOCS_1' ? 1 : 2,
    };
};
