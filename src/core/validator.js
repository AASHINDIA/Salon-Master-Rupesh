import Joi from 'joi';

export const validate = (req, schema, next) => {
  try {
    const { error, value } = schema.validate(req.body, {
      abortEarly: false,
      stripUnknown: true,
    });

    if (error) {
      const details = error.details.map(detail => detail.message);
      const err = new Error('Validation failed: ' + details.join(', '));
      err.code = 400;
      throw err;
    }

    req.body = value;
    next();
  } catch (error) {
    next(error);
  }
};