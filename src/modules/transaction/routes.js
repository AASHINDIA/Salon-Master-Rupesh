import express from 'express';
import { createTransaction, getTransaction, getTransactions, reverseTransaction } from './controller.js';
import { authenticate } from '../../core/auth.js';
import { authorizeRole } from '../../core/auth.js';
import { validateBody, validateQuery } from '../../Middlewares/validate.js';
import Joi from 'joi';

const router = express.Router();

const listSchema = Joi.object({
  cursor: Joi.string().optional(),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

router.post('/', authenticate, createTransaction);
router.get('/', authenticate, validateQuery(listSchema), getTransactions);
router.get('/:id', authenticate, getTransaction);
router.post('/:id/reverse', authenticate, authorizeRole(['ADMIN']), reverseTransaction);

export default router;