import {
    startClaim,
    verifyClaim,
    cancelClaim,
    getClaimStatus as getClaimStatusService,
    submitClaimDocuments,
    getClaimsForUser,
    hashDocument,
    ClaimError,
} from '../../services/claimService.js';
import { uploadToCloudinary } from '../../Utils/imageUpload.js';

const respondWithError = (res, error, fallbackMessage) => {
    if (error instanceof ClaimError) {
        return res.status(error.status).json({
            success: false,
            code: error.code,
            message: error.message,
            ...(error.data ? { data: error.data } : {}),
        });
    }

    console.error(fallbackMessage, error);
    return res.status(500).json({
        success: false,
        message: fallbackMessage,
        error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
};

const readSalonRef = (source = {}) => ({
    salonId: source.salonId || source.salon_id,
    // Accept every spelling the clients have used: contactNo (public app),
    // contact_no (legacy body) and whatsapp_number (listing field).
    contactNo: source.contactNo || source.contact_no || source.whatsapp_number,
});

/**
 * POST /claim/send-otp
 * Body: { salonId | contact_no, claimToken?, deviceId? }
 */
export const sendClaimOtp = async (req, res) => {
    try {
        const { salonId, contactNo } = readSalonRef(req.body);
        const { claimToken, deviceId } = req.body;

        const result = await startClaim({
            salonId,
            contactNo,
            userId: req.user?._id || null,
            claimToken,
            deviceId,
            req,
        });

        return res.status(200).json({
            success: true,
            message: 'Claim OTP sent via WhatsApp',
            data: {
                salonId: result.claim.salon_id,
                salon_name: result.salon?.salon_name || '',
                claimId: result.claim._id,
                claimToken: result.claim.claim_token,
                whatsapp_number: result.maskedPhone,
                otpSent: true,
                expiresIn: 600,
            },
        });
    } catch (error) {
        return respondWithError(res, error, 'Unable to send claim OTP');
    }
};

// Resend is the same operation as send: it reuses the active claim and applies
// the resend cooldown / cap from the service.
export const resendClaimOtp = sendClaimOtp;

/**
 * POST /claim/verify-otp
 * Body: { claimId, claimToken, otp, password, name?, email? }
 * Legacy body: { salonId | contact_no, otp, password, name?, email? }
 */
export const verifyClaimOtp = async (req, res) => {
    try {
        const { salonId, contactNo } = readSalonRef(req.body);
        const { claimId, claimToken, otp, password, name, email } = req.body;

        const result = await verifyClaim({
            claimId,
            claimToken,
            salonId,
            contactNo,
            otp,
            password,
            name,
            email,
            userId: req.user?._id || null,
        });

        // OTP passed but the trust score requires document review.
        if (result.requiresDocuments) {
            return res.status(202).json({
                success: true,
                message: 'Phone verified. Documents are required to finish the claim.',
                data: {
                    requiresDocuments: true,
                    claimId: result.claim._id,
                    claimToken: result.claim.claim_token,
                    claimStatus: result.claim.status,
                    requiredDocs: result.claim.required_docs,
                    trustScore: result.trust?.score,
                    trustBreakdown: result.trust?.breakdown,
                },
            });
        }

        // Ownership transfer accepted; waiting out the cooling period.
        if (result.cooling) {
            return res.status(202).json({
                success: true,
                message: 'Transfer accepted. Ownership will move after the cooling period.',
                data: {
                    cooling: true,
                    coolingUntil: result.coolingUntil,
                    claimId: result.claim._id,
                    claimStatus: result.claim.status,
                },
            });
        }

        return res.status(200).json({
            success: true,
            message: 'Business claimed successfully',
            data: {
                accessToken: result.accessToken,
                refreshToken: result.refreshToken,
                user: {
                    id: result.user._id,
                    name: result.user.name,
                    email: result.user.email,
                    whatsapp_number: result.user.whatsapp_number,
                    domain_type: result.user.domain_type,
                },
                salon: {
                    id: result.salon._id,
                    salon_name: result.salon.salon_name,
                    brand_name: result.salon.brand_name,
                    is_claimed: result.salon.is_claimed,
                    claimed_at: result.salon.claimed_at,
                    claim_status: result.salon.claim_status,
                },
            },
        });
    } catch (error) {
        return respondWithError(res, error, 'Unable to verify claim OTP');
    }
};

/**
 * POST /claim/documents (multipart, field name: documents)
 * Body: { claimId, claimToken, note?, doc_type? }
 */
export const uploadClaimDocuments = async (req, res) => {
    try {
        const { claimId, claimToken, note, doc_type } = req.body;
        const files = Array.isArray(req.files) ? req.files : [];

        if (!claimId) {
            return res.status(422).json({
                success: false,
                code: 'CLAIM_ID_REQUIRED',
                message: 'claimId is required to upload documents.',
            });
        }

        if (!files.length) {
            return res.status(422).json({
                success: false,
                code: 'DOCUMENTS_REQUIRED',
                message: 'Upload at least one document.',
            });
        }

        const documents = [];

        for (const file of files) {
            if (!file.buffer) continue;

            const fileHash = hashDocument(file.buffer);
            const uploaded = await uploadToCloudinary(file.buffer, 'salon-claims');

            documents.push({
                doc_type: doc_type || 'OTHER',
                file_url: uploaded.secure_url || uploaded.url,
                file_hash: fileHash,
            });
        }

        const claim = await submitClaimDocuments({
            claimId,
            claimToken,
            userId: req.user?._id || null,
            documents,
            note,
            ip: req.ip,
        });

        return res.status(200).json({
            success: true,
            message: 'Documents submitted for review',
            data: {
                claimId: claim._id,
                status: claim.status,
                documents: claim.documents.length,
                submitted_at: claim.submitted_at,
            },
        });
    } catch (error) {
        return respondWithError(res, error, 'Unable to upload claim documents');
    }
};

/**
 * GET /claim/my
 */
export const getMyClaims = async (req, res) => {
    try {
        const data = await getClaimsForUser({
            userId: req.user?._id,
            page: req.query.page,
            limit: req.query.limit,
        });

        return res.status(200).json({ success: true, data });
    } catch (error) {
        return respondWithError(res, error, 'Unable to fetch your claims');
    }
};

/**
 * POST /claim/cancel
 * Body: { claimId, claimToken }
 */
export const cancelClaimRequest = async (req, res) => {
    try {
        const { claimId, claimToken } = req.body;

        if (!claimId) {
            return res.status(422).json({
                success: false,
                code: 'CLAIM_ID_REQUIRED',
                message: 'claimId is required to cancel a claim.',
            });
        }

        const claim = await cancelClaim({
            claimId,
            claimToken,
            userId: req.user?._id || null,
        });

        return res.status(200).json({
            success: true,
            message: 'Claim cancelled',
            data: { claimId: claim._id, status: claim.status },
        });
    } catch (error) {
        return respondWithError(res, error, 'Unable to cancel claim');
    }
};

/**
 * GET /claim/status?salonId=... | ?contact_no=...
 */
export const getClaimStatus = async (req, res) => {
    try {
        const { salonId, contactNo } = readSalonRef(req.query);

        const data = await getClaimStatusService({
            salonId,
            contactNo,
            userId: req.user?._id || null,
        });

        return res.status(200).json({ success: true, data });
    } catch (error) {
        return respondWithError(res, error, 'Unable to fetch claim status');
    }
};
