import express from 'express';
import { getAllTransactions, freezeUnfreezeWallet, reconcileWallet } from './controller.js';
import { authenticate } from '../../core/auth.js';
import { authorizeRole } from '../../core/auth.js';

const router = express.Router();

router.get('/transactions', authenticate, authorizeRole(['ADMIN']), getAllTransactions);
router.post('/wallets/:walletId/freeze-unfreeze', authenticate, authorizeRole(['ADMIN']), freezeUnfreezeWallet);
router.post('/wallets/:walletId/reconcile', authenticate, authorizeRole(['ADMIN']), reconcileWallet);

export default router;