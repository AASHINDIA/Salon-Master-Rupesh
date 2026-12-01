import express from 'express';
import { sendNotificationController } from './controller.js';
import { authenticate } from '../../core/auth.js';
import { validateBody } from '../../Middlewares/validate.js';

const router = express.Router();

router.post('/', authenticate, sendNotificationController);

export default router;