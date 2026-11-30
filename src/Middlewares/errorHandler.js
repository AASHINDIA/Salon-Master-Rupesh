import multer from 'multer';
import { validationResult } from 'express-validator';

export const errorHandler = (err, req, res, next) => {
  // Handle multer errors
  if (err instanceof multer.MulterError) {
    return res.status(400).json({
      error: {
        message: err.message,
        code: err.code
      }
    });
  }
  
  // Rejected by a multer fileFilter (custom Error, not a MulterError)
  if (err && /Only .* files are allowed/i.test(err.message || '')) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_FILE_TYPE',
      message: err.message,
    });
  }

  // Handle express-validator errors
  if (err && err.array) {
    const errors = err.array();
    return res.status(400).json({
      errors: errors.map(e => ({
        field: e.param,
        message: e.msg
      }))
    });
  } else if (err) {
    return res.status(500).json({
      error: {
        message: err.message
      }
    });
  }
  
  next();
};