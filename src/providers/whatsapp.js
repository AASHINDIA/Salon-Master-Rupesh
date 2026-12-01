import { config } from '../Config/index.js';
import { logger } from '../core/logger.js';

/**
 * Send WhatsApp template message via WhatsApp Cloud API
 */
export const sendWhatsAppTemplate = async ({ to, templateName, variables = {} }) => {
  try {
    const url = `https://graph.facebook.com/v18.0/${config.whatsapp.phoneId}/messages`;
    const accessToken = config.whatsapp.token;
    
    // Build template parameters
    const components = [{
      type: 'body',
      parameters: Object.entries(variables).map(([key, value]) => ({
        type: 'text',
        text: String(value),
      })),
    }];

    const body = {
      messaging_product: 'whatsapp',
      to: to.replace('whatsapp:', ''),
      type: 'template',
      template: {
        name: templateName,
        language: { code: 'en' },
        components,
      },
    };

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    const result = await response.json();
    
    if (!response.ok) {
      throw new Error(result.error?.message || 'WhatsApp API error');
    }

    return { success: true, messageId: result.messages?.[0]?.id };
  } catch (error) {
    logger.error({ err: error, requestId: 'whatsapp' }, 'Send WhatsApp template failed');
    return { success: false, error: error.message };
  }
};

export default { sendWhatsAppTemplate };