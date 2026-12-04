import express from 'express';
import {
  getAllTransactions,
  freezeUnfreezeWallet,
  reconcileWallet,
  getAllWallets,
  getWalletStats,
  getWalletById,
  getWalletTransactions,
  adjustWalletBalance,
} from './controller.js';
import { protect, authorizeDomain } from '../../Middlewares/authMiddleware/auth.js';

const router = express.Router();

// Use the same auth pattern as the rest of the admin surface: `protect` loads
// the user document (so `req.user.domain_type` is available) and
// `authorizeDomain` accepts both admins and superadmins.
const adminOnly = [protect, authorizeDomain('admin', 'superadmin')];

// Static paths must be declared before `/:walletId` so "stats" is not treated
// as an id.
router.get('/transactions', ...adminOnly, getAllTransactions);
router.get('/wallets', ...adminOnly, getAllWallets);
router.get('/wallets/stats', ...adminOnly, getWalletStats);
router.get('/wallets/:walletId', ...adminOnly, getWalletById);
router.get('/wallets/:walletId/transactions', ...adminOnly, getWalletTransactions);
router.post('/wallets/:walletId/adjust', ...adminOnly, adjustWalletBalance);
router.post('/wallets/:walletId/freeze-unfreeze', ...adminOnly, freezeUnfreezeWallet);
router.post('/wallets/:walletId/reconcile', ...adminOnly, reconcileWallet);

export default router;