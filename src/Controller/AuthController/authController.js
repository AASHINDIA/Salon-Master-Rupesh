

import User from '../../Modal/Users/User.js';
import UserRegistration from '../../Modal/Users/UserRegistration.js';
import { sendOtpEmail } from '../../Utils/services/sendOtpEmail.js';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { generateOTP, setOtpExpiry } from '../../Utils/generateOtp.js';
import axios from 'axios';
import Company from '../../Modal/Compony/ComponyModal.js';
import Salon from '../../Modal/Salon/Salon.js';
import Candidate from '../../Modal/Candidate/Candidate.js';
import Skill from '../../Modal/skill/skill.js';
import { ensureOwnerMember } from '../../services/ownershipService.js';
import { verifyGoogleOwnership, verifyGoogleWebOwnership } from '../../Config/OAuth.js';
import { sendWhatsAppOtp } from '../../Utils/whatsapp.js';
import { sendOtpBlockedResponse } from '../../services/otpRateLimit.js';
import { getPremiumStatus } from '../../Utils/premium.js';
import { normalizePhone } from '../../services/jobPostingImport.service.js';
import { provisionUserWallet } from '../../services/walletProvisioning.js';
import TraningList from '../../Modal/traininginstitute/TraningList.js';
import FranchiseList from '../../Modal/franchise/FranchiseList.js';
import SellerListing from '../../Modal/sales/SellerListing.js';
import ListingInterest from '../../Modal/InterstedSchema/ListingInterestSchema.js';
import { loggers } from 'winston';

// Look up a user regardless of how the phone number was formatted
// (e.g. 9876543210, 09876543210, +919876543210).
const findUserByPhone = (number, projection) => {
    const variants = normalizePhone(number).variants;
    const found = variants.length
        ? User.findOne({ whatsapp_number: { $in: variants } })
        : User.findOne({ _id: null });
    return projection ? found.select(projection) : found;
};
const TEMPLATE = process.env.WHATSAPP_TEMPLATE_NAME
// Helper function to set OTP expiry (10 minutes from now)






export const googleAuth = async (req, res) => {
    try {
        const { idToken, accessToken, platform, domain_type } = req.body;

        if (!idToken && !accessToken) {
            return res.status(400).json({
                success: false,
                message: "Missing idToken or accessToken",
            });
        }

        // Step 1: Verify with Google — capture the return value
        let googleUser;
        try {
            if (accessToken) {
                googleUser = await verifyGoogleWebOwnership(accessToken); // ✅ Capture the return value
            }
            else if (idToken) {
                googleUser = await verifyGoogleOwnership(idToken); // ✅ Capture the return value
            }
        }
        catch (err) {
            console.error("Google verification error:", err);
            return res.status(401).json({
                success: false,
                message: "Google authentication failed",
            });
        }

        // Now googleUser will have the user data
        if (!googleUser.emailVerified) {
            return res.status(403).json({
                success: false,
                message: "Google email is not verified",
            });
        }

        // Step 2: Look up by provider_id first (stable), fall back to email
        let user = await User.findOne({
            $or: [
                { provider_id: googleUser.providerId, auth_provider: 'google' },
                { email: googleUser.email },
            ],
        });

        let isNewUser = false;

        if (user) {
            // ---- LOGIN PATH ----
            if (user.isSuspended) {
                return res.status(403).json({
                    success: false,
                    message: "This account has been suspended",
                });
            }

            // Link Google to an existing local account on first OAuth login
            if (user.auth_provider === 'local') {
                user.auth_provider = 'google';
                user.provider_id = googleUser.providerId;
            }
        } else {
            // ---- REGISTER PATH ----
            // domain_type is required for a brand-new account
            if (!domain_type) {
                return res.status(400).json({
                    success: false,
                    message: "domain_type is required to complete registration",
                });
            }

            isNewUser = true;

            user = new User({
                name: googleUser.name,
                email: googleUser.email,
                auth_provider: 'google',
                provider_id: googleUser.providerId,
                domain_type,
                email_verified_at: new Date(),
            });
        }

        // Step 3: Issue tokens
        const { accessToken: jwtAccessToken, refreshToken: jwtRefreshToken } = user.generateTokens();
        user.access_token = jwtAccessToken;
        user.refresh_token = jwtRefreshToken;
        await user.save();

        // Step 4: Create related profile records only on first-time registration
        if (isNewUser) {
            if (domain_type === 'company') {
                await new Company({ user_id: user._id, whatsapp_number: user.whatsapp_number }).save();
            } else if (domain_type === 'salon') {
                const salon = await new Salon({
                    user_id: user._id,
                    owner_id: user._id,
                    whatsapp_number: user.whatsapp_number,
                    is_claimed: true,
                    claimed_at: new Date(),
                    claim_status: 'VERIFIED',
                    listing_status: 'PUBLISHED',
                    source_type: 'OWNER_PROVIDED',
                    phone_source: 'OWNER',
                    source: 'app',
                }).save();
                await ensureOwnerMember(salon);
            } else if (domain_type === 'worker') {
                await new Candidate({ user_id: user._id, contact_no: user.whatsapp_number }).save();
            }
        }
        // Step 5: Ensure a wallet exists. Only brand-new accounts receive the
        // signup bonus; existing users are provisioned with a zero balance so
        // legacy accounts get a wallet without an unexpected windfall.
        let walletSummary = null;
        try {
            const provisioned = await provisionUserWallet({
                userId: user._id,
                name: user.name,
                email: user.email,
                phone: user.whatsapp_number,
                applySignupBonus: isNewUser,
            });
            walletSummary = {
                walletId: provisioned.wallet._id,
                balance: provisioned.wallet.balance,
                heldBalance: provisioned.wallet.heldBalance,
                currency: provisioned.wallet.currency,
                signupBonusPaise: provisioned.bonusPaise,
            };
        } catch (walletError) {
            // Wallet provisioning must never block login/registration.
            console.error('Wallet provisioning failed during Google auth:', walletError);
        }

        console.log("Google Auth Success:", {
            userId: user._id,
            name: user.name,
            email: user.email,
            domain_type: user.domain_type,
            isNewUser,
            accessToken: jwtAccessToken,
            refreshToken: jwtRefreshToken,
        });
        return res.status(isNewUser ? 201 : 200).json({
            success: true,
            message: isNewUser ? "Registered successfully via Google" : "Login successful",
            data: {
                userId: user._id,
                name: user.name,
                email: user.email,
                domain_type: user.domain_type,
                isNewUser,
                accessToken: jwtAccessToken,
                refreshToken: jwtRefreshToken,
                wallet: walletSummary,
            },
        });


    } catch (error) {
        console.error("Google auth error:", error);
        return res.status(500).json({
            success: false,
            message: "Internal server error",
            error: process.env.NODE_ENV === "development" ? error.message : undefined,
        });
    }
};


// Register User
export const register = async (req, res) => {
    try {
        const { name, password, domain_type, whatsapp_number, skills } = req.body;

        const { normalized: normalizedPhone, variants: phoneVariants } =
            normalizePhone(whatsapp_number);

        if (!normalizedPhone || !/^\d{10,15}$/.test(normalizedPhone)) {
            return res.status(422).json({
                success: false,
                message: "Invalid WhatsApp number",
            });
        }

        // Check if user exists
        const existingUser = await User.findOne({
            whatsapp_number: { $in: phoneVariants },
        });

        // An imported (CSV) salon profile can be claimed by signing up with the
        // phone number on file. Normal, verified accounts still cannot duplicate.
        if (existingUser && !(existingUser.imported && !existingUser.otp_verified)) {
            return res.status(400).json({
                success: false,
                message: "User already exists with this email or WhatsApp number",
            });
        }
        if (existingUser && !password) {
            return res.status(422).json({
                success: false,
                message: "Set a password to claim your existing business profile",
            });
        }

        // Validate worker skills up front so a bad payload fails before an OTP
        // is sent or a User/Candidate is persisted.
        let validSkillIds = [];
        if (domain_type === 'worker') {
            const rawSkills = skills == null ? [] : (Array.isArray(skills) ? skills : [skills]);
            const skillIds = [...new Set(
                rawSkills
                    .filter((id) => id !== null && id !== undefined)
                    .map((id) => String(id).trim())
                    .filter(Boolean)
            )];
            const malformed = skillIds.filter((id) => !mongoose.Types.ObjectId.isValid(id));
            if (malformed.length > 0) {
                return res.status(422).json({
                    success: false,
                    message: "Invalid skill id(s)",
                    invalid_skills: malformed,
                });
            }
            if (skillIds.length > 0) {
                const foundSkills = await Skill.find({ _id: { $in: skillIds } }).select('_id');
                if (foundSkills.length !== skillIds.length) {
                    const foundSet = new Set(foundSkills.map((s) => String(s._id)));
                    return res.status(422).json({
                        success: false,
                        message: "Some skill IDs are invalid",
                        invalid_skills: skillIds.filter((id) => !foundSet.has(id)),
                    });
                }
                validSkillIds = foundSkills.map((s) => s._id);
            }
        }

        const otp = generateOTP(4, "numeric");
        // Send OTP via WhatsApp
        console.log("Sending WhatsApp OTP...");
        const otpResponse = await sendWhatsAppOtp(normalizedPhone, otp, {
            req,
            purpose: "register",
        });

        if (otpResponse.blocked) {
            return sendOtpBlockedResponse(res, otpResponse);
        }

        console.log("OTP Response:", otpResponse.data);


        if (!otpResponse.success) {
            return res.status(400).json({
                success: false,
                message: "Otp Varification Filed",

            });
        }

        // Safely extract and handle UID
        const whatsappUid = otpResponse.uid;

        let user;

        if (existingUser) {
            // Claim the imported salon profile instead of creating a duplicate account.
            existingUser.name = name || existingUser.name;
            if (password) existingUser.password = password;
            if (domain_type) existingUser.domain_type = domain_type;
            existingUser.whatsapp_number = normalizedPhone;
            existingUser.whatsapp_uid = whatsappUid;
            existingUser.otp_code = otp;
            existingUser.otp_sent_at = new Date();
            existingUser.otp_expires_at = setOtpExpiry();
            existingUser.otp_verified = false;
            existingUser.otp_attempts = 0;
            user = await existingUser.save();
        } else {
            const newUser = new User({
                name,
                password,
                domain_type,
                whatsapp_number: normalizedPhone,
                whatsapp_uid: whatsappUid,
                otp_code: otp,
                otp_sent_at: new Date(),
                otp_expires_at: setOtpExpiry(),
                otp_verified: false,
            });

            user = await newUser.save();

            // Create the matching profile record for the user's domain
            if (domain_type === 'company') {
                await new Company({
                    user_id: user._id,
                    whatsapp_number: user.whatsapp_number,
                }).save();
            } else if (domain_type === 'salon') {
                const salon = await new Salon({
                    user_id: user._id,
                    owner_id: user._id,
                    whatsapp_number: user.whatsapp_number,
                    is_claimed: true,
                    claimed_at: new Date(),
                    claim_status: 'VERIFIED',
                    listing_status: 'PUBLISHED',
                    source_type: 'OWNER_PROVIDED',
                    phone_source: 'OWNER',
                    source: 'app',
                }).save();
                await ensureOwnerMember(salon);
            } else if (domain_type === 'worker') {
                await new Candidate({
                    user_id: user._id,
                    name: user.name,
                    contact_no: user.whatsapp_number,
                    skills: validSkillIds,
                }).save();
            }
        }

        // Provision the wallet as soon as the account exists. The signup bonus
        // is dynamic (env-configurable, 0–500 INR, default ₹50) and is credited
        // atomically with the wallet creation. Failures are logged but never
        // block registration; the wallet can be lazily created later.
        let walletSummary = null;
        try {
            const provisioned = await provisionUserWallet({
                userId: user._id,
                name: user.name,
                email: user.email,
                phone: user.whatsapp_number,
                applySignupBonus: true,
            });
            walletSummary = {
                walletId: provisioned.wallet._id,
                balance: provisioned.wallet.balance,
                heldBalance: provisioned.wallet.heldBalance,
                currency: provisioned.wallet.currency,
                signupBonusPaise: provisioned.bonusPaise,
            };
        } catch (walletError) {
            console.error('Wallet provisioning failed during registration:', walletError);
        }

        return res.status(201).json({
            success: true,
            message: existingUser
                ? "OTP sent to claim your existing business profile."
                : "User registered successfully. OTP sent via WhatsApp.",
            data: {
                userId: user._id,
                whatsapp_number: user.whatsapp_number,
                otpSent: true,
                requiresClaim: Boolean(existingUser),
                wallet: walletSummary,
            },
        });

    } catch (error) {
        console.error("Registration error:", error);

        return res.status(500).json({
            success: false,
            message: "Internal server error",
            error: process.env.NODE_ENV === "development" ? error.message : undefined
        });
    }
};

// Verify OTP
export const verifyOtp = async (req, res) => {
    try {
        const { whatsapp_number, otp } = req.body;

        // Validate inputs
        const { normalized: normalizedPhone } = normalizePhone(whatsapp_number);
        if (!normalizedPhone || !/^\d{10,15}$/.test(normalizedPhone)) {
            return res.status(422).json({ success: false, message: "Invalid WhatsApp number" });
        }
        if (!otp || !/^\d{4,6}$/.test(otp)) {
            return res.status(422).json({ success: false, message: "Invalid OTP format" });
        }

        // Find user
        const user = await findUserByPhone(whatsapp_number);
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }



        // Check OTP expiry
        if (!user.isOtpValid()) {
            return res.status(400).json({ success: false, message: "OTP expired. Request new one" });
        }
     // Check if we have a UID
      

        // Verify OTP from DB
        if (!user.otp_code || String(user.otp_code).trim() !== String(otp).trim()) {
            // Increment OTP attempts
            user.otp_attempts += 1;
            await user.save();

            return res.status(400).json({
                success: false,
                message: "Invalid OTP. Please check and try again",
                attempts: user.otp_attempts
            });
        }

        // OTP verified successfully
        user.otp_verified = true;
        user.otp_attempts = 0;
        user.otp_code = undefined;
        user.otp_expires_at = null;
        user.otp_sent_at = null;
        // Generate tokens
        const { accessToken, refreshToken } = user.generateTokens();
        user.access_token = accessToken;
        user.refresh_token = refreshToken;

        await user.save();

        // A verified signup for a salon owner also claims the existing business profile.
        if (user.imported) {
            user.imported = false;
            await user.save();
        }
        if (user.domain_type === 'salon') {
            const salon = await Salon.findOne({ user_id: user._id });
            if (salon && !salon.is_claimed) {
                salon.is_claimed = true;
                salon.claimed_at = new Date();
                salon.owner_id = user._id;
                salon.claim_status = 'VERIFIED';
                salon.source = salon.source || 'app';
                await salon.save();
            }
        }

        // A verified phone also verifies any classified listings owned by this
        // account, so their contact details can be revealed.
        await markOwnedListingsVerified(user._id);

        return res.status(200).json({
            success: true,
            message: "WhatsApp number verified successfully",
            data: {
                accessToken,
                refreshToken,
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    domain_type: user.domain_type,
                    email_verified_at: user.email_verified_at,
                    whatsapp_number: user.whatsapp_number
                }
            }
        });

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "OTP verification failed",
            error: process.env.NODE_ENV === "development" ? (error?.response?.data || error.message) : undefined,
        });
    }
};

// ---------------------------------------------------------------------------
// OTP-only login for business listing owners
//
// Listings created by staff resolve the owner account from the business phone
// number. When no account exists one is created as a password-less, OTP-only
// placeholder. These endpoints let that owner sign in without a password and
// immediately access every listing (and lead) tied to the number.
// ---------------------------------------------------------------------------

// Mark every classified listing owned by this account as verified. Used both
// by the OTP-only login and the standard OTP verification flow, since both
// prove that the account owns the phone number.
const markOwnedListingsVerified = async (userId) => {
    const update = { $set: { verificationStatus: "verified", verifiedAt: new Date() } };
    const filter = { userId, verificationStatus: { $ne: "verified" } };

    const [training, franchise, seller] = await Promise.all([
        TraningList.updateMany(filter, update),
        FranchiseList.updateMany(filter, update),
        SellerListing.updateMany(filter, update),
    ]);

    return (
        (training.modifiedCount || 0) +
        (franchise.modifiedCount || 0) +
        (seller.modifiedCount || 0)
    );
};

export const sendLoginOtp = async (req, res) => {
    try {
        const { whatsapp_number } = req.body || {};

        const { normalized: normalizedPhone } = normalizePhone(whatsapp_number);
        if (!normalizedPhone || !/^\d{10,15}$/.test(normalizedPhone)) {
            return res.status(422).json({ success: false, message: "Invalid WhatsApp number" });
        }

        const user = await findUserByPhone(whatsapp_number);
        if (!user) {
            return res.status(404).json({
                success: false,
                code: "NO_ACCOUNT",
                message: "No account found for this number. Create a listing first.",
            });
        }

        if (user.isSuspended) {
            return res.status(403).json({ success: false, message: "This account has been suspended" });
        }

        // Prevent OTP spam.
        const recentOtpTime = new Date(Date.now() - 2 * 60 * 1000);
        if (user.otp_sent_at && user.otp_sent_at > recentOtpTime && user.otp_expires_at) {
            return res.status(429).json({
                success: false,
                message: "OTP already sent recently. Please wait before requesting another.",
            });
        }

        const otp = generateOTP(4, "numeric");
        const otpResponse = await sendWhatsAppOtp(user.whatsapp_number || normalizedPhone, otp, {
            req,
            userId: user._id,
            purpose: "login_otp",
        });

        if (otpResponse?.blocked) {
            return sendOtpBlockedResponse(res, otpResponse);
        }

        if (!otpResponse?.success) {
            console.error("WhatsApp OTP failed for listing owner:", otpResponse?.error);
            return res.status(502).json({
                success: false,
                message: "Failed to send OTP via WhatsApp",
            });
        }

        if (otpResponse.uid) user.whatsapp_uid = otpResponse.uid;
        user.otp_code = otp;
        user.otp_sent_at = new Date();
        user.otp_expires_at = setOtpExpiry();
        user.otp_attempts = 0;
        await user.save();

        const [trainingCount, franchiseCount, sellerCount] = await Promise.all([
            TraningList.countDocuments({ userId: user._id }),
            FranchiseList.countDocuments({ userId: user._id }),
            SellerListing.countDocuments({ userId: user._id }),
        ]);

        return res.status(200).json({
            success: true,
            message: "OTP sent successfully via WhatsApp",
            data: {
                whatsapp_number: user.whatsapp_number,
                otpSent: true,
                listingsCount: trainingCount + franchiseCount + sellerCount,
            },
        });
    } catch (error) {
        console.error("Send login OTP error:", error);
        return res.status(500).json({ success: false, message: "Internal server error" });
    }
};

export const verifyLoginOtp = async (req, res) => {
    try {
        const { whatsapp_number, otp } = req.body || {};

        const { normalized: normalizedPhone } = normalizePhone(whatsapp_number);
        if (!normalizedPhone || !/^\d{10,15}$/.test(normalizedPhone)) {
            return res.status(422).json({ success: false, message: "Invalid WhatsApp number" });
        }
        if (!otp || !/^\d{4,6}$/.test(otp)) {
            return res.status(422).json({ success: false, message: "Invalid OTP format" });
        }

        const user = await findUserByPhone(whatsapp_number);
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        if (user.isSuspended) {
            return res.status(403).json({ success: false, message: "This account has been suspended" });
        }

        if (!user.isOtpValid()) {
            return res.status(400).json({ success: false, message: "OTP expired. Request a new one" });
        }

        if (!user.otp_code || String(user.otp_code).trim() !== String(otp).trim()) {
            user.otp_attempts += 1;
            await user.save();
            return res.status(400).json({
                success: false,
                message: "Invalid OTP. Please check and try again",
                attempts: user.otp_attempts,
            });
        }

        const wasVerified = Boolean(user.otp_verified);

        user.otp_verified = true;
        user.otp_attempts = 0;
        user.otp_code = undefined;
        user.otp_expires_at = null;
        user.otp_sent_at = null;
        user.imported = false;
        // Password-less listing owners keep using OTP. Existing password
        // accounts are unaffected.
        if (!user.password) user.otp_only = true;

        const { accessToken, refreshToken } = user.generateTokens();
        user.access_token = accessToken;
        user.refresh_token = refreshToken;
        await user.save();

        // The phone is proven to belong to this account: verify every listing
        // it owns so contact details can be revealed.
        const [listingsVerified, leadsCount] = await Promise.all([
            markOwnedListingsVerified(user._id),
            ListingInterest.countDocuments({ adUserId: user._id }),
        ]);

        return res.status(200).json({
            success: true,
            message: wasVerified ? "Login successful" : "WhatsApp number verified successfully",
            data: {
                accessToken,
                refreshToken,
                isNewlyVerified: !wasVerified,
                listingsVerified,
                leadsCount,
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    domain_type: user.domain_type,
                    whatsapp_number: user.whatsapp_number,
                    otp_only: user.otp_only,
                },
            },
        });
    } catch (error) {
        console.error("Verify login OTP error:", error);
        return res.status(500).json({ success: false, message: "OTP verification failed" });
    }
};

// Request Password Reset
export const requestPasswordReset = async (req, res) => {
    try {
        const { whatsapp_number } = req.body;

        // Find user by WhatsApp number
        const user = await findUserByPhone(whatsapp_number);
        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found",
            });
        }

        // Prevent spam - if OTP sent within last 2 minutes
        const recentOtpTime = new Date(Date.now() - 2 * 60 * 1000);
        if (user.otp_sent_at && user.otp_sent_at > recentOtpTime) {
            return res.status(429).json({
                success: false,
                message: "OTP already sent recently. Please wait before requesting another.",
            });
        }

        // Send OTP via WhatsApp
        const otp = generateOTP(4, "numeric");
        const otpResponse = await sendWhatsAppOtp(user.whatsapp_number, otp, {
            req,
            userId: user._id,
            purpose: "password_reset",
        });

        if (otpResponse.blocked) {
            return sendOtpBlockedResponse(res, otpResponse);
        }

        if (!otpResponse.success) {
            console.error("WhatsApp OTP failed:", otpResponse.error);
            return res.status(500).json({
                success: false,
                message: "Failed to send OTP via WhatsApp",
                error: process.env.NODE_ENV === "development" ? otpResponse.error : undefined
            });
        }

        // Safely extract and handle UID
        const whatsappUid = otpResponse.uid;

        // Update user with new WhatsApp UID and OTP info
        user.whatsapp_uid = whatsappUid;
        user.otp_code = otp;
        user.otp_sent_at = new Date();
        user.otp_expires_at = setOtpExpiry();
        user.otp_verified = false;
        user.otp_attempts = 0;
        await user.save();

        return res.status(200).json({
            success: true,
            message: "OTP sent successfully for password reset via WhatsApp",
            data: {
                userId: user._id,
                whatsapp_number,
                otpSent: true
            },
        });
    } catch (error) {
        console.error("Password reset request error:", error);

        if (error.message && error.message.includes('truncated')) {
            return res.status(500).json({
                success: false,
                message: "Database storage error. Please contact support.",
            });
        }

        return res.status(500).json({
            success: false,
            message: "Internal server error",
        });
    }
};

// Reset Password (verify OTP + update password)
const MAX_OTP_ATTEMPTS = 5;

export const resetPassword = async (req, res) => {
    try {
        const { whatsapp_number, otp, newPassword } = req.body || {};

        const { normalized: normalizedPhone } = normalizePhone(whatsapp_number);
        if (!normalizedPhone || !/^\d{10,15}$/.test(normalizedPhone)) {
            return res.status(422).json({
                success: false,
                message: "Invalid WhatsApp number",
            });
        }

        const otpCode = otp === undefined || otp === null ? "" : String(otp).trim();
        if (!/^\d{4,6}$/.test(otpCode)) {
            return res.status(422).json({
                success: false,
                message: "Invalid OTP format",
            });
        }

        if (typeof newPassword !== "string" || newPassword.length < 6) {
            return res.status(422).json({
                success: false,
                message: "Password must be at least 6 characters long",
            });
        }

        // Find user
        const user = await findUserByPhone(whatsapp_number);
        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found",
            });
        }

        if (user.isSuspended) {
            return res.status(403).json({
                success: false,
                message: "This account has been suspended",
            });
        }

        if (user.otp_attempts >= MAX_OTP_ATTEMPTS) {
            return res.status(429).json({
                success: false,
                message: "Too many invalid OTP attempts. Please request a new OTP.",
            });
        }

        // Check OTP expiry
        if (!user.isOtpValid()) {
            return res.status(400).json({
                success: false,
                message: "OTP expired. Request new one",
            });
        }

        // Verify against the OTP stored when the reset was requested. The
        // WhatsApp verification API uses a separate UID namespace from the send
        // API, so it rejected every valid code. Other OTP flows already verify
        // against the stored code.
        if (!user.otp_code || String(user.otp_code).trim() !== otpCode) {
            // Increment OTP attempts
            user.otp_attempts += 1;
            await user.save();

            return res.status(400).json({
                success: false,
                message: "Invalid OTP. Please check and try again",
                attempts: user.otp_attempts
            });
        }

        // OTP is valid → reset password
        user.password = newPassword;
        user.otp_verified = true;
        user.otp_attempts = 0;
        user.otp_code = undefined;
        user.otp_expires_at = null;
        user.otp_sent_at = null;
        await user.save();

        return res.status(200).json({
            success: true,
            message: "Password reset successfully",
        });
    } catch (error) {
        console.error("Password reset error:", error);
        return res.status(500).json({
            success: false,
            message: "Internal server error",
        });
    }
};


// Resend OTP
export const resendOtp = async (req, res) => {
    try {
        const { whatsapp_number } = req.body;

        // ✅ Find user
        const user = await findUserByPhone(whatsapp_number);
        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found"
            });
        }

        const name = user.name;
        const otp = generateOTP(4, "numeric");

        // ✅ Send OTP via WhatsApp
        const otpResponse = await sendWhatsAppOtp(user.whatsapp_number, otp, {
            req,
            userId: user._id,
            purpose: "resend_otp",
        });

        if (otpResponse?.blocked) {
            return sendOtpBlockedResponse(res, otpResponse);
        }

        if (!otpResponse?.success) {
            return res.status(500).json({
                success: false,
                message: "Failed to send OTP via WhatsApp"
            });
        }


        // ✅ Save new OTP + UID
        if (otpResponse.uid) {
            user.whatsapp_uid = otpResponse.uid;  // 🔹 store provider UID
        }
        user.otp_code = otp;                          // keep OTP for internal checks if needed
        user.otp_sent_at = new Date();
        user.otp_expires_at = setOtpExpiry();
        user.otp_attempts = 0;
        await user.save();

        return res.status(200).json({
            success: true,
            message: "OTP resent successfully",
            data: {
                email: user.email,
                otpSent: true
            }
        });
    } catch (error) {
        console.error("Resend OTP error:", error);
        return res.status(500).json({
            success: false,
            message: "Internal server error",
            error: error.message
        });
    }
};


export const getUserSubDomain = async (req, res) => {
    try {

        const userId = req.user._id;
        const user = await User.findById(userId).select('sub_domain_type');
        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'User not found'
            });
        }

        res.status(200).json({
            success: true,
            data: user
        });
    } catch (error) {
        console.error('Get user profile error:', error);
        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message
        });
    }
};

export const getBuyerProfile = async (req, res) => {
    try {

        const userId = req.user._id;
        const user = await User.findById(userId).select(' sub_domain_type , whatsapp_number , name , email , domain_type , createdAt');
        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'User not found'
            });
        }

        const premium = await getPremiumStatus(userId);

        res.status(200).json({
            success: true,
            data: {
                ...user.toObject(),
                isPremium: premium.isPremium,
                premiumExpiry: premium.expiresAt || null,
            }
        });
    } catch (error) {
        console.error('Get user profile error:', error);
        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message
        });
    }
};

// Login user
export const login = async (req, res) => {
    try {
        const { whatsapp_number, password, deviceToken } = req.body;

        // Validate required fields
        if (!whatsapp_number || !password) {
            return res.status(400).json({
                success: false,
                message: 'WhatsApp number and password are required'
            });
        }

        // Find user with password
        const user = await findUserByPhone(whatsapp_number, '+password');

        if (!user) {
            return res.status(401).json({
                success: false,
                message: 'Invalid credentials'
            });
        }

        // Imported salon profiles must be claimed before they can log in
        if (user.imported && !user.otp_verified) {
            const salon = await Salon.findOne({ user_id: user._id }).select('_id salon_name is_claimed');
            return res.status(403).json({
                success: false,
                message: 'This business profile has not been claimed yet. Please claim it with OTP.',
                data: {
                    requiresClaim: true,
                    salonId: salon?._id,
                    salon_name: salon?.salon_name,
                },
            });
        }

        if (!user.password) {
            return res.status(401).json({
                success: false,
                message: 'Invalid credentials',
            });
        }

        // Check password
        const isMatch = await user.matchPassword(password);
        if (!isMatch) {
            return res.status(401).json({
                success: false,
                message: 'Invalid credentials'
            });
        }

        // Handle OTP verification if not verified
        if (!user.otp_verified) {
            try {
                const otp = generateOTP(4, "numeric");
                const otpResponse = await sendWhatsAppOtp(user.whatsapp_number, otp, {
                    req,
                    userId: user._id,
                    purpose: "login_unverified",
                });

                if (otpResponse?.blocked) {
                    return sendOtpBlockedResponse(res, otpResponse);
                }

                if (!otpResponse?.success) {
                    return res.status(500).json({
                        success: false,
                        message: 'Account not verified. Failed to resend OTP.'
                    });
                }

                if (otpResponse.uid) {
                    user.whatsapp_uid = otpResponse.uid;
                }
                user.otp_code = otp;
                user.otp_expires_at = setOtpExpiry();
                user.otp_attempts = 0;
                await user.save();

                return res.status(403).json({
                    success: false,
                    message: 'Account not verified. New OTP sent to your WhatsApp.',
                    data: {
                        requiresOtpVerification: true,
                        userId: user._id,
                        whatsapp_number: user.whatsapp_number
                    }
                });
            } catch (otpError) {
                console.error('OTP sending error:', otpError);
                return res.status(500).json({
                    success: false,
                    message: 'Error during OTP verification process'
                });
            }
        }

        // Update device token if provided
        if (deviceToken) {
            user.devicetoken = deviceToken; // Ensure this matches your schema
            await user.save();
        }

        // Generate tokens
        const { accessToken, refreshToken } = user.generateTokens();

        // Update tokens in user document
        user.access_token = accessToken;
        user.refresh_token = refreshToken;
        await user.save();

        // Prepare response
        const userData = {
            id: user._id,
            name: user.name,
            email: user.email,
            whatsapp_number: user.whatsapp_number,
            domain_type: user.domain_type,
        };

        return res.status(200).json({
            success: true,
            message: 'Login successful',
            data: {
                accessToken,
                refreshToken,
                user: userData
            }
        });

    } catch (error) {
        console.error('Login error:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message
        });
    }
};

// Admin OTP Login - Send OTP
export const adminSendOtp = async (req, res) => {
    try {
        const { whatsapp_number } = req.body;

        const { normalized: normalizedPhone } = normalizePhone(whatsapp_number);
        if (!normalizedPhone || !/^\d{10,15}$/.test(normalizedPhone)) {
            return res.status(422).json({ success: false, message: "Invalid WhatsApp number" });
        }

        const user = await findUserByPhone(whatsapp_number);
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        if (!["superadmin", "admin"].includes(user.domain_type)) {
            return res.status(403).json({ success: false, message: "Access denied. Admin only." });
        }

        // Prevent spam - if OTP sent within last 2 minutes
        const recentOtpTime = new Date(Date.now() - 2 * 60 * 1000);
        if (user.otp_sent_at && user.otp_sent_at > recentOtpTime) {
            return res.status(429).json({
                success: false,
                message: "OTP already sent recently. Please wait before requesting another."
            });
        }



        // Generate OTP
        const otp = generateOTP(4, "numeric");

        const otpResponse = await sendWhatsAppOtp(user.whatsapp_number, otp, {
            req,
            userId: user._id,
            purpose: "admin_login",
        });

        if (otpResponse.blocked) {
            return sendOtpBlockedResponse(res, otpResponse);
        }

        if (!otpResponse.success || !otpResponse.uid) {
            console.error("WhatsApp OTP failed:", otpResponse.error);
            return res.status(500).json({
                success: false,
                message: "Failed to send OTP via WhatsApp"
            });
        }

        user.whatsapp_uid = otpResponse.uid;
        user.otp_code = otp;
        user.otp_sent_at = new Date();
        user.otp_expires_at = setOtpExpiry();
        user.otp_verified = false;
        user.otp_attempts = 0;
        await user.save();

        return res.status(200).json({
            success: true,
            message: "OTP sent successfully via WhatsApp",
            data: { whatsapp_number, otpSent: true }
        });
    } catch (error) {
        console.error("Admin OTP send error:", error);
        return res.status(500).json({ success: false, message: "Internal server error" });
    }
};

// Admin OTP Login - Verify OTP & Issue Tokens
export const adminVerifyOtp = async (req, res) => {
    try {
        const { whatsapp_number, otp } = req.body;

        const { normalized: normalizedPhone } = normalizePhone(whatsapp_number);
        if (!normalizedPhone || !/^\d{10,15}$/.test(normalizedPhone)) {
            return res.status(422).json({ success: false, message: "Invalid WhatsApp number" });
        }
        if (!otp || !/^\d{4,6}$/.test(otp)) {
            return res.status(422).json({ success: false, message: "Invalid OTP format" });
        }

        const user = await findUserByPhone(whatsapp_number);
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        if (!["superadmin", "admin"].includes(user.domain_type)) {
            return res.status(403).json({ success: false, message: "Access denied. Admin only." });
        }

        if (!user.isOtpValid()) {
            return res.status(400).json({ success: false, message: "OTP expired. Request a new one" });
        }

        if (user.otp_attempts >= MAX_OTP_ATTEMPTS) {
            return res.status(429).json({
                success: false,
                message: "Too many invalid OTP attempts. Please request a new OTP.",
            });
        }

        // Verify against the OTP stored in the database. No external WhatsApp
        // verify API is used: the verify provider uses a different UID namespace
        // from the send provider and rejects valid codes.
        if (!user.otp_code || String(user.otp_code).trim() !== String(otp).trim()) {
            user.otp_attempts += 1;
            await user.save();
            return res.status(400).json({
                success: false,
                message: "Invalid OTP. Please check and try again",
                attempts: user.otp_attempts
            });
        }

        // OTP verified successfully
        user.otp_verified = true;
        user.otp_attempts = 0;
        user.otp_code = undefined;
        user.otp_expires_at = null;
        user.otp_sent_at = null;

        const { accessToken, refreshToken } = user.generateTokens();
        user.access_token = accessToken;
        user.refresh_token = refreshToken;

        await user.save();

        return res.status(200).json({
            success: true,
            message: "Admin login successful",
            data: {
                accessToken,
                refreshToken,
                user: {
                    id: user._id,
                    name: user.name,
                    email: user.email,
                    domain_type: user.domain_type,
                    whatsapp_number: user.whatsapp_number
                }
            }
        });
    } catch (error) {
        console.error("Admin OTP verify error:", error);
        return res.status(500).json({
            success: false,
            message: "OTP verification failed",
            error: process.env.NODE_ENV === "development" ? error.message : undefined
        });
    }
};
export const refreshToken = async (req, res) => {
    try {
        const { refresh_token } = req.body;

        if (!refresh_token) {
            return res.status(400).json({
                success: false,
                message: 'Refresh token is required'
            });
        }

        // Verify refresh token
        const decoded = jwt.verify(refresh_token, process.env.JWT_REFRESH_SECRET);

        // Find user
        const user = await User.findById(decoded.id);
        if (!user || user.refresh_token !== refresh_token) {
            return res.status(401).json({
                success: false,
                message: 'Invalid refresh token'
            });
        }

        // Generate new tokens
        const { accessToken, refreshToken } = user.generateTokens();

        // Update user with new tokens
        user.access_token = accessToken;
        user.refresh_token = refreshToken;
        await user.save();

        res.status(200).json({
            success: true,
            message: 'Token refreshed successfully',
            data: {
                accessToken,
                refreshToken
            }
        });
    } catch (error) {
        console.error('Token refresh error:', error);
        if (error.name === 'JsonWebTokenError') {
            return res.status(401).json({
                success: false,
                message: 'Invalid refresh token'
            });
        }
        res.status(500).json({
            success: false,
            message: 'Internal server error',
            error: error.message
        });
    }
};


