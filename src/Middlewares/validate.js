import { validate } from '../core/validator.js';

export const validateBody = (schema) => {
  return (req, res, next) => {
    validate(req, schema, next);
  };
};

export const validateQuery = (schema) => {
  return (req, res, next) => {
    const originalBody = req.body;
    req.body = req.query;
    validate(req, schema, (err) => {
      req.body = originalBody;
      if (err) return next(err);
      next();
    });
  };
};

export const validateParams = (schema) => {
  return (req, res, next) => {
    const originalBody = req.body;
    req.body = req.params;
    validate(req, schema, (err) => {
      req.body = originalBody;
      if (err) return next(err);
      next();
    });
  };
};