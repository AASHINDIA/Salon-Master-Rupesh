import { Outbox, NotificationLog } from '../models/index.js';
import { sendEmail } from '../providers/email.js';
import { sendWhatsAppTemplate } from '../providers/whatsapp.js';
import { logger } from '../core/logger.js';

const MAX_RETRIES = 5;
const RETRY_DELAYS = [1000, 5000, 30000, 60000, 300000]; // 1s, 5s, 30s, 1m, 5m
const BATCH_SIZE = 10;

/**
 * Process a single outbox entry
 */
const processOutboxEntry = async (outboxEntry) => {
  let allSuccess = true;
  
  for (const channel of outboxEntry.channels) {
    let result;
    
    if (channel === 'EMAIL') {
      result = await sendEmail({
        to: payload.email,
        subject: payload.subject,
        template: payload.template,
        data: payload.data,
      });
    } else if (channel === 'WHATSAPP') {
      result = await sendWhatsAppTemplate({
        to: payload.phone,
        templateName: payload.template,
        variables: payload.data,
      });
    }
    
    if (!result.success) {
      allSuccess = false;
      throw new Error(`Failed to send ${channel}: ${result.error}`);
    }
  }
  
  return allSuccess;
};

/**
 * Process pending outbox entries
 */
export const processOutbox = async () => {
  try {
    const pendingEntries = await Outbox.find({
      status: 'PENDING',
      nextRetryAt: { $lte: new Date() },
      attempts: { $lt: MAX_RETRIES },
    })
      .sort({ nextRetryAt: 1 })
      .limit(BATCH_SIZE);
    
    for (const entry of pendingEntries) {
      try {
        // Update attempt count
        entry.attempts += 1;
        entry.nextRetryAt = new Date(Date.now() + RETRY_DELAYS[Math.min(entry.attempts - 1, RETRY_DELAYS.length - 1)]);
        
        const { eventType, payload, channels } = entry;
        
        let allSuccess = true;
        
        for (const channel of channels) {
          let result;
          
          if (channel === 'EMAIL') {
            result = await sendEmail({
              to: payload.email,
              subject: payload.subject,
              template: payload.template,
              data: payload.data,
            });
          } else if (channel === 'WHATSAPP') {
            result = await sendWhatsAppTemplate({
              to: payload.phone,
              templateName: payload.template,
              variables: payload.data,
            });
          }
          
          if (!result.success) {
            allSuccess = false;
            throw new Error(`Failed to send ${channel}: ${result.error}`);
          }
        }
        
        if (allSuccess) {
          entry.status = 'SENT';
        } else {
          entry.status = 'PENDING';
        }
        
        await entry.save();
        
        logger.info({ 
          entryId: entry._id, 
          eventType, 
          attempts: entry.attempts,
          status: entry.status 
        }, 'Outbox entry processed');
      } catch (error) {
        entry.status = entry.attempts >= MAX_RETRIES ? 'FAILED' : 'PENDING';
        await entry.save();
        
        logger.error({ 
          entryId: entry._id, 
          err: error, 
          attempts: entry.attempts,
          status: entry.status 
        }, 'Outbox entry processing failed');
      }
    }
  } catch (error) {
    logger.error({ err: error }, 'Outbox processing error');
  }
};

/**
 * Start outbox processor (runs every 30 seconds)
 */
export const startOutboxProcessor = () => {
  // Run every 30 seconds
  setInterval(() => {
    processOutbox().catch(err => {
      logger.error({ err }, 'Outbox interval error');
    });
  }, 30000);
  
  // Also run immediately on start
  setTimeout(() => processOutbox(), 1000);
  
  logger.info('Outbox processor started (in-memory)');
};

/**
 * Add notification to outbox (called from wallet/payment services within transaction)
 */
export const addToOutbox = async (eventType, payload, channels, session = null) => {
  const outbox = new Outbox({
    eventType,
    payload,
    channels,
    status: 'PENDING',
    attempts: 0,
    nextRetryAt: new Date(),
  });
  
  if (session) {
    await outbox.save({ session });
  } else {
    await outbox.save();
  }
  
  return outbox._id;
};

export default { processOutbox, startOutboxProcessor, addToOutbox };