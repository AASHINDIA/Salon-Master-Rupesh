import { User, Wallet } from '../../models/index.js';
import { sendEmail } from '../../providers/email.js';
import { sendWhatsAppTemplate } from '../../providers/whatsapp.js';
import { NotificationLog } from '../../models/index.js';
import { logger } from '../../core/logger.js';

/**
 * Send notification
 */
export const sendNotification = async (userId, channel, template, data = {}) => {
  try {
    const user = await User.findById(userId);
    if (!user) {
      logger.warn({ userId, channel, template }, 'User not found for notification');
      return { success: false, error: 'User not found' };
    }

    let result;
    let providerId = null;
    
    if (channel === 'EMAIL') {
      const { success, error } = await sendEmail({
        to: user.email,
        subject: template,
        data,
      });
      
      if (!success) {
        result = { success: false, error };
      } else {
        result = { success: true };
        providerId = 'EMAIL';
      }
    } else if (channel === 'WHATSAPP') {
      if (!user.whatsappOptIn) {
        logger.warn({ userId, channel, template }, 'User not opted in for WhatsApp');
        return { success: false, error: 'User not opted in for WhatsApp' };
      }
      
      const { success, error } = await sendWhatsAppTemplate({
        to: user.phone,
        templateName: template,
        variables: data,
      });
      
      if (!success) {
        result = { success: false, error };
      } else {
        result = { success: true };
        providerId = 'WHATSAPP';
      }
    } else {
      return { success: false, error: 'Invalid channel' };
    }

    // Log notification attempt
    await NotificationLog.create({
      userId,
      channel,
      template,
      data,
      providerId,
      status: result.success ? 'SUCCESS' : 'FAILED',
      error: result.error,
    });

    return result;
  } catch (error) {
    logger.error({ err: error }, 'Send notification failed');
    return { success: false, error: error.message };
  }
};

/**
 * Notification types with templates
 */
export const notificationTemplates = {
  TOPUP_SUCCESS: {
    channel: 'EMAIL',
    template: 'TOPUP_SUCCESS',
    data: (txn, wallet) => ({
      name: txn.user?.name || 'User',
      amount: txn.amount,
      balance: wallet.balance,
      txnId: txn.txnId,
    }),
  },
  TOPUP_FAILED: {
    channel: 'EMAIL',
    template: 'TOPUP_FAILED',
    data: (txn) => ({
      name: txn.user?.name || 'User',
      amount: txn.amount,
      reason: txn.failureReason || 'Unknown error',
      txnId: txn.txnId,
    }),
  },
  DEBIT: {
    channel: 'EMAIL',
    template: 'DEBIT',
    data: (txn, wallet) => ({
      name: txn.user?.name || 'User',
      amount: txn.amount,
      balance: wallet.balance,
      txnId: txn.txnId,
    }),
  },
  CREDIT: {
    channel: 'EMAIL',
    template: 'CREDIT',
    data: (txn, wallet) => ({
      name: txn.user?.name || 'User',
      amount: txn.amount,
      balance: wallet.balance,
      txnId: txn.txnId,
    }),
  },
  TRANSFER_SENT: {
    channel: 'EMAIL',
    template: 'TRANSFER_SENT',
    data: (txn, wallet) => ({
      name: txn.user?.name || 'User',
      amount: txn.amount,
      balance: wallet.balance,
      txnId: txn.txnId,
      recipientName: txn.recipientName || 'Unknown',
    }),
  },
  TRANSFER_RECEIVED: {
    channel: 'EMAIL',
    template: 'TRANSFER_RECEIVED',
    data: (txn, wallet) => ({
      name: txn.user?.name || 'User',
      amount: txn.amount,
      balance: wallet.balance,
      txnId: txn.txnId,
      senderName: txn.senderName || 'Unknown',
    }),
  },
  REFUND: {
    channel: 'EMAIL',
    template: 'REFUND',
    data: (txn, wallet) => ({
      name: txn.user?.name || 'User',
      amount: txn.amount,
      balance: wallet.balance,
      txnId: txn.txnId,
    }),
  },
  REVERSAL: {
    channel: 'EMAIL',
    template: 'REVERSAL',
    data: (txn, wallet) => ({
      name: txn.user?.name || 'User',
      amount: txn.amount,
      direction: txn.type === 'DEBIT' ? 'CREDIT' : 'DEBIT',
      balance: wallet.balance,
      txnId: txn.txnId,
    }),
  },
  LOW_BALANCE: {
    channel: 'EMAIL',
    template: 'LOW_BALANCE',
    data: (wallet) => ({
      name: wallet.user?.name || 'User',
      balance: wallet.balance,
    }),
  },
  SECURITY_ALERT: {
    channel: 'EMAIL',
    template: 'SECURITY_ALERT',
    data: (txn) => ({
      name: txn.user?.name || 'User',
      details: txn.details || 'Suspicious activity detected',
    }),
  },
  // WhatsApp templates
  TOPUP_SUCCESS_WHATSAPP: {
    channel: 'WHATSAPP',
    template: 'TOPUP_SUCCESS',
    data: (txn, wallet) => ({
      name: txn.user?.name || 'User',
      amount: txn.amount,
      balance: wallet.balance,
      txnId: txn.txnId,
    }),
  },
  TRANSFER_RECEIVED_WHATSAPP: {
    channel: 'WHATSAPP',
    template: 'TRANSFER_RECEIVED',
    data: (txn, wallet) => ({
      name: txn.user?.name || 'User',
      amount: txn.amount,
      senderName: txn.senderName || 'Unknown',
    }),
  },
};

/**
 * Send notification based on event type
 */
export const sendEventNotification = async (eventType, txn, wallet) => {
  const templateConfig = notificationTemplates[eventType];
  if (!templateConfig) {
    logger.warn({ eventType }, 'No template config for event type');
    return;
  }

  const { channel, template, data: dataFn } = templateConfig;
  const data = dataFn(txn, wallet);
  
  // Find user ID
  const userId = wallet.userId;
  
  return sendNotification(userId, channel, template, data);
};