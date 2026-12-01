import swaggerJSDoc from 'swagger-jsdoc';
import { config } from '../config/index.js';

const swaggerDefinition = {
  openapi: '3.0.0',
  info: {
    title: 'Salon Master Wallet API',
    version: '1.0.0',
    description: 'Production-grade wallet system with double-entry ledger, Razorpay integration, and background jobs',
    contact: {
      name: 'API Support',
      email: 'support@salonmaster.com',
    },
  },
  servers: [
    {
      url: `http://localhost:${config.port}/api/v1`,
      description: 'Development server',
    },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      Wallet: {
        type: 'object',
        properties: {
          _id: { type: 'string', format: 'objectid' },
          userId: { type: 'string', format: 'objectid' },
          balance: { type: 'integer', description: 'Balance in paise' },
          heldBalance: { type: 'integer', description: 'Held balance in paise' },
          currency: { type: 'string', default: 'INR' },
          status: { type: 'string', enum: ['ACTIVE', 'FROZEN', 'CLOSED'] },
          limits: {
            type: 'object',
            properties: {
              dailyMax: { type: 'integer' },
              perTxnMax: { type: 'integer' },
              maxBalance: { type: 'integer' },
            },
          },
        },
      },
      Transaction: {
        type: 'object',
        properties: {
          _id: { type: 'string', format: 'objectid' },
          txnId: { type: 'string' },
          walletId: { type: 'string', format: 'objectid' },
          type: { type: 'string', enum: ['TOPUP', 'DEBIT', 'CREDIT', 'TRANSFER', 'REFUND', 'REVERSAL', 'HOLD', 'RELEASE', 'CAPTURE'] },
          amount: { type: 'integer' },
          status: { type: 'string', enum: ['INITIATED', 'PENDING', 'SUCCESS', 'FAILED', 'REVERSED', 'PARTIALLY_REFUNDED', 'REFUNDED'] },
          referenceType: { type: 'string', enum: ['PAYMENT_ORDER', 'TRANSFER', 'REFUND', 'HOLD', 'MANUAL'] },
          referenceId: { type: 'string' },
          reversalOf: { type: 'string', format: 'objectid' },
          failureReason: { type: 'string' },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
        },
      },
      PaymentOrder: {
        type: 'object',
        properties: {
          _id: { type: 'string', format: 'objectid' },
          userId: { type: 'string', format: 'objectid' },
          walletId: { type: 'string', format: 'objectid' },
          razorpayOrderId: { type: 'string' },
          razorpayPaymentId: { type: 'string' },
          amount: { type: 'integer' },
          status: { type: 'string', enum: ['CREATED', 'PAID', 'FAILED', 'EXPIRED'] },
          refunds: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                refundId: { type: 'string' },
                amount: { type: 'integer' },
                status: { type: 'string', enum: ['PENDING', 'PROCESSING', 'SUCCESS', 'FAILED'] },
                razorpayRefundId: { type: 'string' },
              },
            },
          },
        },
      },
      Error: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: false },
          error: {
            type: 'object',
            properties: {
              code: { type: 'integer', example: 400 },
              message: { type: 'string', example: 'Validation failed' },
            },
          },
        },
      },
      Success: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: true },
          data: { type: 'object' },
        },
      },
      PaginatedResponse: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: true },
          data: { type: 'array', items: { type: 'object' } },
          hasMore: { type: 'boolean' },
          nextCursor: { type: 'string' },
        },
      },
    },
  },
  security: [
    {
      bearerAuth: [],
    },
  ],
  tags: [
    { name: 'Wallet', description: 'Wallet balance and transactions' },
    { name: 'Payment', description: 'Razorpay payment integration' },
    { name: 'Transactions', description: 'Transaction management' },
    { name: 'Notifications', description: 'Notification management' },
    { name: 'Admin', description: 'Admin operations' },
  ],
};

const options = {
  definition: swaggerDefinition,
  apis: [
    './src/modules/**/routes.js',
    './src/modules/**/controller.js',
  ],
};

export const swaggerSpec = swaggerJSDoc(options);