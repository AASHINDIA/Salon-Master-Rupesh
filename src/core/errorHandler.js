import pino from 'pino';
import { config } from '../Config/index.js';

const logger = pino({
  level: config.logging.level,
  transport: config.nodeEnv !== 'production' ? {
    target: 'pino-pretty',
    options: { colorize: true, translateTime: 'SYS:standard' },
  } : undefined,
});

export class AppError extends Error {
  constructor(code, message, data = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.data = data;
    Error.captureStackTrace(this, this.constructor);
  }
}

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