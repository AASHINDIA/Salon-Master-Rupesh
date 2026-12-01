# Salon Master Wallet System

Production-grade wallet system with double-entry ledger, Razorpay integration, and BullMQ notifications.

## Setup

1. Copy `.env.example` to `.env` and fill in values
2. Run `npm install`
3. Start MongoDB and Redis
4. Run `npm run dev`

## API Endpoints

All endpoints are prefixed with `/api/v1`

### Wallet
- `GET /wallet` - Get wallet balance
- `POST /wallet/debit` - Debit wallet
- `POST /wallet/credit` - Credit wallet
- `POST /wallet/transfer` - Transfer between wallets
- `POST /wallet/hold` - Hold amount
- `POST /wallet/hold/:id/release` - Release hold
- `POST /wallet/hold/:id/capture` - Capture hold
- `GET /wallet/transactions` - Get transaction history
- `GET /wallet/transactions/:id` - Get transaction by ID

### Payment
- `POST /payment/orders` - Create Razorpay order
- `POST /payment/verify` - Verify payment signature
- `POST /webhooks/razorpay` - Handle Razorpay webhooks

### Transactions
- `POST /transactions` - Create transaction (DEBIT, CREDIT, TRANSFER, HOLD, RELEASE, CAPTURE)
- `GET /transactions` - Get transaction history
- `GET /transactions/:id` - Get transaction by ID
- `POST /transactions/:id/reverse` - Reverse transaction (admin only)

### Notifications
- `POST /notifications` - Send notification

### Admin
- `GET /admin/transactions` - Get all transactions
- `POST /admin/wallets/:walletId/freeze-unfreeze` - Freeze/unfreeze wallet
- `POST /admin/wallets/:walletId/reconcile` - Reconcile wallet

## Architecture

- Express.js with ES6 modules
- MongoDB with Mongoose and transactions
- Redis for queues and rate limiting
- BullMQ for background jobs
- Razorpay for payments
- Email (Nodemailer) and WhatsApp (WhatsApp Cloud API) notifications

## Key Features

- **Double-entry ledger**: Every transaction creates balanced DEBIT/CREDIT entries
- **Atomic operations**: All money movements use MongoDB transactions with conditional updates
- **Idempotency**: All money APIs require idempotency keys to prevent duplicate processing
- **State machine**: Transactions follow strict state transitions (INITIATED → PENDING → SUCCESS/FAILED → REVERSED/REFUNDED)
- **Outbox pattern**: Notifications are written in the same DB transaction as money changes
- **Reconciliation**: Daily cron job verifies ledger balance matches wallet balance
- **Hold/Release/Capture**: Support for authorization holds with auto-expiry

## Testing

Run `npm test` for unit tests

## License

MIT