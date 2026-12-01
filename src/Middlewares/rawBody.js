import express from 'express';

export const rawBody = (req, res, next) => {
  if (req.is('application/json')) {
    let data = '';
    req.on('data', chunk => data += chunk);
    req.on('end', () => {
      req.rawBody = data;
      try {
        req.body = JSON.parse(data);
        next();
      } catch (err) {
        err.statusCode = 400;
        next(err);
      }
    });
  } else {
    next();
  }
};