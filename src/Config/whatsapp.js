import { config } from './index.js';
import { logger } from '../core/logger.js';

// WhatsApp Cloud API configuration
export const whatsappConfig = {
  phoneId: config.whatsapp.phoneId,
  token: config.whatsapp.token,
  groupId: config.whatsapp.groupId,
};

export default whatsappConfig;