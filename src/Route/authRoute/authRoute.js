import express from 'express';
import {
    register,
    googleAuth,
    verifyOtp,
    login,
    requestPasswordReset,
    resetPassword,
    refreshToken,
    resendOtp,
    getUserSubDomain,
    getBuyerProfile,
    adminSendOtp,
    adminVerifyOtp,
    sendLoginOtp,
    verifyLoginOtp
} from '../../Controller/AuthController/authController.js';
import { addUser } from '../../Controller/AddUser/AddUser.js';
import { protect, authorizeDomain } from '../../Middlewares/authMiddleware/auth.js';
import { otpSendLimiter, authLimiter, slowDown } from '../../Middlewares/rateLimit.js';
const router = express.Router();

// OTP send routes: soft slow-down then a generous IP backstop. Per-phone
// limits (4 / 5 min) and auto-expiring blocks are enforced in the service.
const otpSendGuard = [slowDown({ threshold: 8, maxDelayMs: 1500 }), otpSendLimiter];

// Public routes
router.post('/register-salonmaster', ...otpSendGuard, register);
router.post('/google-auth', googleAuth);

router.get('/getUserSubDomain', protect, getUserSubDomain);
router.get('/getBuyerProfile', protect, getBuyerProfile);

router.post('/addUser', protect, authorizeDomain('superadmin', 'admin'), addUser);
router.post('/verify-otp-salonmaster', authLimiter, verifyOtp);
router.post('/reset-password-salonmaster', authLimiter, resetPassword);
router.post('/resend-otp-salonmaster', ...otpSendGuard, resendOtp);
router.post('/login-salonmaster', authLimiter, login);
router.post('/request-password-reset', ...otpSendGuard, requestPasswordReset);
router.post('/refresh-token', refreshToken);

// Admin OTP login (seamless WhatsApp OTP)
router.post('/admin/send-otp', ...otpSendGuard, adminSendOtp);
router.post('/admin/verify-otp', authLimiter, adminVerifyOtp);

// OTP-only login for business listing owners (password-less placeholder accounts)
router.post('/otp/send', ...otpSendGuard, sendLoginOtp);
router.post('/otp/verify', authLimiter, verifyLoginOtp);

export default router;