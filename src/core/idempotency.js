import { Transaction } from '../models/index.js';
import { v4 as uuidv4 } from 'uuid';

export const createIdempotencyKey = (userId, keyPrefix) => {
  // Generate a UUID if no key is provided, or use the provided key
  return keyPrefix ? `${keyPrefix}:${uuidv4()}` : uuidv4();
};

export const idempotencyMW = (keyPrefix) => {
  return async (req, res, next) => {
    const { userId } = req.user; // Assuming user is attached from auth
    const idempotencyKey = createIdempotencyKey(userId, keyPrefix);

    // Check if this request has been processed before
    const existingTxn = await Transaction.findOne({ 
      idempotencyKey, 
      walletId: req.user.walletId 
    }).lean();

    if (existingTxn) {
      // Return the original result
      return res.status(200).json({
        success: true,
        data: existingTxn,
      });
    }

    // Create a new transaction with PENDING status
    req.idempotencyKey = idempotencyKey;
    req.idempotencyKeyPrefix = keyPrefix;
    next();
  };
};