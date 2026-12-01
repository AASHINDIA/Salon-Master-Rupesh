import nodemailer from 'nodemailer';
import { config } from './index.js';
import { logger } from '../core/logger.js';

let transporter = null;

export const getTransporter = async () => {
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

    transporter.on('error', (err) => {
      logger.error({ err }, 'Email transporter error');
    });

    await transporter.verify();
  }
  return transporter;
};

export default {
  sendMail: async (mailOptions) => {
    const transporter = await getTransporter();
    return transporter.sendMail(mailOptions);
  },
};