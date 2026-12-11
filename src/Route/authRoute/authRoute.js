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
const router = express.Router();

// Public routes
router.post('/register-salonmaster', register);
router.post('/google-auth', googleAuth);

router.get('/getUserSubDomain', protect, getUserSubDomain);
router.get('/getBuyerProfile', protect, getBuyerProfile);

router.post('/addUser', protect, authorizeDomain('superadmin', 'admin'), addUser);
router.post('/verify-otp-salonmaster', verifyOtp);
router.post('/reset-password-salonmaster', resetPassword);
router.post('/resend-otp-salonmaster', resendOtp);
router.post('/login-salonmaster', login);
router.post('/request-password-reset', requestPasswordReset);
router.post('/refresh-token', refreshToken);

// Admin OTP login (seamless WhatsApp OTP)
router.post('/admin/send-otp', adminSendOtp);
router.post('/admin/verify-otp', adminVerifyOtp);

// OTP-only login for business listing owners (password-less placeholder accounts)
router.post('/otp/send', sendLoginOtp);
router.post('/otp/verify', verifyLoginOtp);

export default router;