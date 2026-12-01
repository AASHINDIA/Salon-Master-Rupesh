import app from './app.js';
import { connectDB } from './Config/db.js';
import { disconnectDB } from './Config/db.js';
import { startAllJobs } from './jobs/index.js';
import { logger } from './core/logger.js';

const PORT = process.env.PORT || 3000;

// Start server
const startServer = async () => {
  try {
    await connectDB();
    
    // Start background jobs
    await startAllJobs();
    
    logger.info('Server starting...');
    
    app.listen(PORT, () => {
      logger.info(`Server running on port ${PORT}`);
    });
  } catch (error) {
    logger.error({ err: error }, 'Failed to start server');
    process.exit(1);
  }
};

startServer();

// Graceful shutdown
process.on('SIGTERM', async () => {
  logger.info('SIGTERM received, shutting down...');
  await disconnectDB();
  logger.info('Shutdown complete');
  process.exit(0);
});

process.on('unhandledRejection', (reason, promise) => {
  logger.error({ err: reason }, 'Unhandled Rejection');
  process.exit(1);
});