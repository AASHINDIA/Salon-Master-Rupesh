import nodemailer from 'nodemailer';
import { config } from '../Config/index.js';
import { logger } from '../core/logger.js';

let transporter = null;

const getTransporter = async () => {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: config.email.host,
      port: config.email.port,
      secure: config.email.port === 465,
      auth: {
        user: config.email.user,
        pass: config.email.pass,
      },
    });
  }
  return transporter;
};

export const sendEmail = async ({ to, subject, template, data }) => {
  try {
    const transporter = await getTransporter();
    
    const html = renderTemplate(template, data);
    
    const info = await transporter.sendMail({
      from: config.email.from || 'no-reply@salonmaster.com',
      to,
      subject,
      html,
    });
    
    return { success: true, messageId: info.messageId };
  } catch (error) {
    logger.error({ err: error }, 'Send email failed');
    return { success: false, error: error.message };
  }
};

const templates = {
  TOPUP_SUCCESS: (data) => `
    <h1>Top-up Successful</h1>
    <p>Dear ${data.name},</p>
    <p>Your wallet has been topped up with ₹${(data.amount / 100).toFixed(2)}.</p>
    <p>New balance: ₹${(data.balance / 100).toFixed(2)}</p>
    <p>Transaction ID: ${data.txnId}</p>
  `,
  TOPUP_FAILED: (data) => `
    <h1>Top-up Failed</h1>
    <p>Dear ${data.name},</p>
    <p>Your wallet top-up of ₹${(data.amount / 100).toFixed(2)} has failed.</p>
    <p>Reason: ${data.reason}</p>
    <p>Transaction ID: ${data.txnId}</p>
  `,
  DEBIT: (data) => `
    <h1>Wallet Debited</h1>
    <p>Dear ${data.name},</p>
    <p>₹${(data.amount / 100).toFixed(2)} has been debited from your wallet.</p>
    <p>New balance: ₹${(data.balance / 100).toFixed(2)}</p>
    <p>Transaction ID: ${data.txnId}</p>
  `,
  CREDIT: (data) => `
    <h1>Wallet Credited</h1>
    <p>Dear ${data.name},</p>
    <p>₹${(data.amount / 100).toFixed(2)} has been credited to your wallet.</p>
    <p>New balance: ₹${(data.balance / 100).toFixed(2)}</p>
    <p>Transaction ID: ${data.txnId}</p>
  `,
  TRANSFER_SENT: (data) => `
    <h1>Transfer Sent</h1>
    <p>Dear ${data.name},</p>
    <p>You have transferred ₹${(data.amount / 100).toFixed(2)} to ${data.recipientName}.</p>
    <p>New balance: ₹${(data.balance / 100).toFixed(2)}</p>
    <p>Transaction ID: ${data.txnId}</p>
  `,
  TRANSFER_RECEIVED: (data) => `
    <h1>Transfer Received</h1>
    <p>Dear ${data.name},</p>
    <p>You have received ₹${(data.amount / 100).toFixed(2)} from ${data.senderName}.</p>
    <p>New balance: ₹${(data.balance / 100).toFixed(2)}</p>
    <p>Transaction ID: ${data.txnId}</p>
  `,
  REFUND: (data) => `
    <h1>Refund Processed</h1>
    <p>Dear ${data.name},</p>
    <p>A refund of ₹${(data.amount / 100).toFixed(2)} has been processed to your wallet.</p>
    <p>New balance: ₹${(data.balance / 100).toFixed(2)}</p>
    <p>Transaction ID: ${data.txnId}</p>
  `,
  REVERSAL: (data) => `
    <h1>Transaction Reversed</h1>
    <p>Dear ${data.name},</p>
    <p>A transaction has been reversed. ₹${(data.amount / 100).toFixed(2)} has been ${data.direction === 'DEBIT' ? 'credited' : 'debited'}.</p>
    <p>New balance: ₹${(data.balance / 100).toFixed(2)}</p>
    <p>Transaction ID: ${data.txnId}</p>
  `,
  LOW_BALANCE: (data) => `
    <h1>Low Balance Alert</h1>
    <p>Dear ${data.name},</p>
    <p>Your wallet balance is low: ₹${(data.balance / 100).toFixed(2)}.</p>
    <p>Please top up your wallet to continue using our services.</p>
  `,
  SECURITY_ALERT: (data) => `
    <h1>Security Alert</h1>
    <p>Dear ${data.name},</p>
    <p>Suspicious activity detected on your account.</p>
    <p>Details: ${data.details}</p>
    <p>If this was you, please ignore. Otherwise, contact support immediately.</p>
  `,
};

const renderTemplate = (templateName, data) => {
  const template = templates[templateName];
  if (!template) {
    throw new Error(`Template not found: ${templateName}`);
  }
  return template(data);
};

export { templates };