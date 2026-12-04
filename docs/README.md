# Salon Master Wallet System - Documentation Index

## 📚 Documentation Overview

| Document | Description | Audience |
|----------|-------------|----------|
| [API_DOCUMENTATION.md](API_DOCUMENTATION.md) | Complete REST API reference with examples | Backend/Frontend Developers |
| [FRONTEND_INTEGRATION.md](FRONTEND_INTEGRATION.md) | React/TypeScript integration guide with hooks & components | Frontend Developers |
| [ADMIN_PANEL_INTEGRATION.md](ADMIN_PANEL_INTEGRATION.md) | Admin dashboard implementation guide | Frontend/Full-stack Developers |
| [HLD.md](HLD.md) | High-Level Design with Mermaid architecture diagrams | Architects/Tech Leads |
| [LLD.md](LLD.md) | Low-Level Design with detailed component specs | Backend Developers |
| [PHASE_0_SECURITY.md](PHASE_0_SECURITY.md) | Security architecture & threat model | Security Engineers |
| [PHASE_1_CLAIM_CORE.md](PHASE_1_CLAIM_CORE.md) | Phase 1 implementation details | Backend Developers |
| [PHASE_2_DOCUMENT_REVIEW.md](PHASE_2_DOCUMENT_REVIEW.md) | Phase 2 review & decisions | Team |
| [PHASE_3_DISPUTES_TRANSFER.md](PHASE_3_DISPUTES_TRANSFER.md) | Dispute & transfer handling | Backend Developers |
| [PHASE_4_SCALE.md](PHASE_4_SCALE.md) | Scaling strategy | Architects |

---

## 🚀 Quick Start

### For Backend Developers
1. Read [API_DOCUMENTATION.md](API_DOCUMENTATION.md) for endpoint reference
2. Review [HLD.md](HLD.md) for architecture understanding
3. Check [LLD.md](LLD.md) for implementation details

### For Frontend Developers
1. Start with [FRONTEND_INTEGRATION.md](FRONTEND_INTEGRATION.md)
2. Use the provided React hooks and components
3. Reference [API_DOCUMENTATION.md](API_DOCUMENTATION.md) for request/response formats

### For Admin Panel Development
1. Read [ADMIN_PANEL_INTEGRATION.md](ADMIN_PANEL_INTEGRATION.md)
2. Implement the admin routes and components
3. Extend admin API endpoints as needed

---

## 🏗 System Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                        Client Apps                               │
│  (Web App, Mobile App, Admin Panel, Third-party)                │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                     API Gateway (Express)                        │
│  • JWT Auth  • Rate Limiting  • Validation  • Error Handling   │
└─────────────────────────────────────────────────────────────────┘
                              │
        ┌─────────────────────┼─────────────────────┐
        ▼                     ▼                     ▼
┌───────────────┐    ┌───────────────┐    ┌───────────────┐
│ Wallet Module │    │Payment Module │    │ Admin Module  │
│ • Credit      │    │• Razorpay     │    │• Reconcile    │
│ • Debit       │    │• Webhooks     │    │• Freeze       │
│ • Transfer    │    │• Refunds      │    │• Analytics    │
│ • Hold/Release│    │• Orders       │    │• Reports      │
└───────────────┘    └───────────────┘    └───────────────┘
        │                     │                     │
        └─────────────────────┼─────────────────────┘
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                    MongoDB (Replica Set)                         │
│  • Wallet (projection)  • Transaction (immutable)               │
│  • LedgerEntry (double-entry)  • PaymentOrder                   │
│  • Outbox (notifications)  • IdempotencyKey  • WebhookEvent     │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────────┐
│                  Background Jobs (No Redis)                      │
│  • Outbox Processor (5s)  • Reconciliation (daily 2AM)          │
│  • Hold Expiry (5min)  • Compensation (1min)                    │
└─────────────────────────────────────────────────────────────────┘
```

---

## 🔑 Key Features

| Feature | Implementation |
|---------|----------------|
| **Double-Entry Ledger** | Every transaction = balanced DEBIT + CREDIT LedgerEntry |
| **Integer Currency** | All amounts in paise (INR) - no floating point errors |
| **Idempotency** | Unique index on `userId + idempotencyKey` |
| **Transaction States** | INITIATED → PENDING → SUCCESS/FAILED → REVERSED/REFUNDED |
| **Outbox Pattern** | Notifications written in same MongoDB transaction |
| **Razorpay Integration** | Orders, webhooks, signature verification, refunds |
| **Background Jobs** | In-memory (setInterval/node-cron) - no Redis required |
| **Reconciliation** | Daily cron compares wallet.balance vs ledger sum |
| **Admin Tools** | Freeze/unfreeze, bulk reconcile, analytics |

---

## 📦 Project Structure

```
src/
├── app.js                    # Express app with all routes
├── server.js                 # Entry point + job initialization
├── config/                   # Config, DB, Razorpay, Email, WhatsApp
├── core/                     # Auth, logger, validator, error handling
├── middlewares/              # Rate limiting, validation, raw body
├── models/                   # 9 Mongoose models
├── modules/
│   ├── wallet/               # Wallet CRUD + core service
│   ├── payment/              # Razorpay integration
│   ├── transaction/          # Transaction logic + reversal
│   ├── notification/         # Email + WhatsApp providers
│   └── admin/                # Admin operations
├── jobs/                     # Background jobs
├── monitoring/               # Prometheus metrics
├── docs/                     # Swagger/OpenAPI
├── providers/                # External service providers
├── workers/                  # Notification workers
└── utils/                    # Utility functions
```

---

## 🧪 Testing

```bash
# Run all tests
npm test

# Run specific test suites
npm run test:unit        # Unit tests only
npm run test:integration # Integration tests only

# Test coverage
npm run test:coverage
```

### Test Structure
```
tests/
├── setup.js              # Jest + mongodb-memory-server replica set
├── basic.test.js         # Basic sanity checks
├── wallet.test.js        # Wallet service unit tests (7 tests)
└── integration.test.js   # API integration tests (14 tests)
```

---

## 🐳 Deployment

### Docker
```bash
# Build
docker build -t salon-master-wallet .

# Run with docker-compose
docker-compose up -d
```

### Environment Variables
```env
NODE_ENV=production
PORT=3000
MONGODB_URI=mongodb://localhost:27017/salon_master
JWT_SECRET=your_strong_secret
RAZORPAY_KEY_ID=rzp_live_xxx
RAZORPAY_KEY_SECRET=xxx
RAZORPAY_WEBHOOK_SECRET=xxx
EMAIL_HOST=smtp.provider.com
EMAIL_PORT=587
EMAIL_USER=xxx
EMAIL_PASS=xxx
WHATSAPP_TOKEN=xxx
WHATSAPP_PHONE_ID=xxx
LOG_LEVEL=info
```

---

## 📊 Monitoring

### Prometheus Metrics
```
GET /api/monitoring/metrics
```

Key metrics:
- `http_request_duration_seconds` - Request latency
- `http_requests_total` - Request count by status
- `wallet_balance_paise` - Current wallet balances
- `wallet_operations_total` - Operations by type/status
- `payment_orders_total` - Payment orders by status
- `outbox_queue_size` - Pending notifications
- `reconciliation_errors_total` - Reconciliation mismatches

### Health Checks
```
GET /healthz           # Liveness
GET /api/monitoring/ready  # Readiness (DB connection)
```

---

## 🔐 Security

- JWT authentication with role-based access (USER/ADMIN)
- Rate limiting: 100 req/15min (general), 100 req/min (wallet)
- Idempotency keys prevent duplicate charges
- MongoDB transactions with retry on transient errors
- Webhook signature verification (Razorpay)
- Input validation on all endpoints (Joi)
- Helmet.js for security headers
- CORS configured for specific origins

---

## 📈 Scaling Considerations

| Component | Current | Scale Strategy |
|-----------|---------|----------------|
| API | Single Node.js | Horizontal (stateless) |
| MongoDB | Replica Set | Sharding by walletId |
| Background Jobs | In-memory intervals | Move to BullMQ/Redis when needed |
| Notifications | Outbox + workers | Separate worker service |
| File Storage | Local | S3-compatible |

---

## 🤝 Contributing

1. Follow existing code patterns (ES6 modules, async/await)
2. Add tests for new features
3. Update relevant documentation
4. Run `npm test` before committing
5. Follow conventional commits

---

## 📄 License

Proprietary - Salon Master Wallet System

<!-- AUTO-DOCS:START -->

## 🧾 Generated Code Reference

Auto-generated from the source tree. Re-run `npm run docs:sync` after changes.

- [Models Reference](generated/MODELS.md) — 70 model file(s)
- [Routes Reference](generated/ROUTES.md) — 319 endpoint(s)
- [Controllers Reference](generated/CONTROLLERS.md) — 81 controller/module file(s)
- [Services & Modules](generated/SERVICES.md) — 45 service/module file(s)
- [Source File Inventory](generated/FILES.md) — 274 file(s)
- [Documentation Gaps](generated/DOCS_GAPS.md)
- [api-endpoints.json](generated/api-endpoints.json)

<!-- AUTO-DOCS:END -->
