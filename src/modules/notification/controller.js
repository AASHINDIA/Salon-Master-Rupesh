import { sendNotification, sendEventNotification, notificationTemplates } from './service.js';
import { validateBody } from '../../Middlewares/validate.js';
import { authenticate } from '../../core/auth.js';
import Joi from 'joi';
import { logger } from '../../core/logger.js';

const sendSchema = Joi.object({
  channel: Joi.string().valid('EMAIL', 'WHATSAPP').required(),
  template: Joi.string().valid(
    'TOPUP_SUCCESS',
    'TOPUP_FAILED',
    'DEBIT',
    'CREDIT',
    'TRANSFER_SENT',
    'TRANSFER_RECEIVED',
    'REFUND',
    'REVERSAL',
    'LOW_BALANCE',
    'SECURITY_ALERT',
    'TOPUP_SUCCESS_WHATSAPP',
    'TRANSFER_RECEIVED_WHATSAPP'
  ).required(),
  data: Joi.object().optional(),
});

/**
 * Send notification
 */
export const sendNotificationController = async (req, res) => {
  try {
    const { error, value } = sendSchema.validate(req.body);
    if (error) {
      return res.status(400).json({ success: false, error: { code: 400, message: error.details[0].message } });
    }

    const { channel, template, data } = value;
    const userId = req.user.id;

    const result = await sendNotification(userId, channel, template, data);
    
    if (!result.success) {
      return res.status(500).json({ success: false, error: { code: 500, message: result.error } });
    }

    res.json({ success: true, data: result });
  } catch (error) {
    logger.error({ err: error, requestId: req.id }, 'Send notification failed');
    res.status(500).json({ success: false, error: { code: 500, message: 'Internal Server Error' } });
  }
};

export default { sendNotificationController };