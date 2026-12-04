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
import { authenticate } from '../../core/auth.js';
import { authorizeRole } from '../../core/auth.js';

const router = express.Router();

// Static paths must be declared before `/:walletId` so "stats" is not treated
// as an id.
router.get('/transactions', authenticate, authorizeRole(['ADMIN']), getAllTransactions);
router.get('/wallets', authenticate, authorizeRole(['ADMIN']), getAllWallets);
router.get('/wallets/stats', authenticate, authorizeRole(['ADMIN']), getWalletStats);
router.get('/wallets/:walletId', authenticate, authorizeRole(['ADMIN']), getWalletById);
router.get(
  '/wallets/:walletId/transactions',
  authenticate,
  authorizeRole(['ADMIN']),
  getWalletTransactions
);
router.post('/wallets/:walletId/adjust', authenticate, authorizeRole(['ADMIN']), adjustWalletBalance);
router.post('/wallets/:walletId/freeze-unfreeze', authenticate, authorizeRole(['ADMIN']), freezeUnfreezeWallet);
router.post('/wallets/:walletId/reconcile', authenticate, authorizeRole(['ADMIN']), reconcileWallet);

export default router;