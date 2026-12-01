import { logger } from './logger.js';

export class AppError extends Error {
  constructor(code, message, data = {}) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.data = data;
    Error.captureStackTrace(this, this.constructor);
  }
}

const isHttpStatus = (code) => Number.isInteger(code) && code >= 400 && code <= 599;

export const errorHandler = (err, req, res, next) => {
  const status = err instanceof AppError && isHttpStatus(err.code) ? err.code : 500;
  const isServerError = status >= 500;

  if (isServerError) {
    logger.error({ err, requestId: req.id }, 'Unhandled error');
  } else {
    logger.warn({ code: status, message: err.message, requestId: req.id }, 'Request failed');
  }

  const body = {
    success: false,
    error: {
      code: status,
      message: isServerError ? 'Internal Server Error' : err.message,
    },
  };

  if (!isServerError && err instanceof AppError && Object.keys(err.data).length > 0) {
    body.data = err.data;
  }

  res.status(status).json(body);
};
