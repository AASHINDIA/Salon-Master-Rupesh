import { AppError } from '../core/errorHandler.js';
import { logger } from '../core/logger.js';

export const errorHandler = (err, req, res, next) => {
  if (err instanceof AppError) {
    return res.status(err.code === 400 ? 400 : 500).json({
      success: false,
      data: err.data,
      error: { code: err.code, message: err.message },
    });
  }

  logger.error({ err, requestId: req.id }, 'Unhandled error');
  res.status(500).json({
    success: false,
    error: { code: 500, message: 'Internal Server Error' },
  });
};