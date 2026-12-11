// Central error handling for everything that happens outside a controller.
// Unknown URL.
export const notFound = (req, res) => res.status(404).json({ message: 'Route not found' });

// Bad JSON, auth or rate limit errors and so on. Must have 4 arguments.
export const errorHandler = (err, req, res, next) => {
    if (res.headersSent) return next(err);
    // Multer (upload) failures are client errors, not server errors.
    const status = err.status || err.statusCode || (err.name === 'MulterError' ? 400 : 500);
    if (status >= 500) console.error(req.method, req.originalUrl, err);
    const message = err.name === 'MulterError' ? `Upload failed: ${err.message}` : err.message;
    res.status(status).json({ message: status >= 500 ? 'Server error' : message });
};
