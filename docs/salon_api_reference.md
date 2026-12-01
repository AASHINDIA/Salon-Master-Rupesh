# Salon API Reference

## Overview

All salon-related endpoints are under `/api/v1/salon`. This document provides detailed information about all endpoints, request/response formats, error codes, and usage guidelines.

## Base URL

All salon endpoints: `https://api.yourdomain.com/api/v1/salon`

## Authentication

Most endpoints require authentication. Authentication methods:

- **Optional Auth**: `optionalAuth` middleware - claim endpoints (no login required)
- **Required Auth**: `protect` middleware - owner/team/transfer/dispute endpoints (user must be logged in)

## Error Responses

All responses follow this format:

```json
{
  "success": false,
  "code": "ERROR_CODE",
  "message": "Error description",
  "data": { ... }
}
```

## Error Codes

| Code | HTTP Status | Description |
|------|-------------|-------------|
| `SALON_NOT_FOUND` | 404 | Salon does not exist |
| `ALREADY_CLAIMED` | 409 | Business already claimed |
| `CLAIM_IN_PROGRESS` | 409 | Someone else is claiming this business |
| `NO_PHONE` | 422 | Listing has no phone number |
| `OTP_COOLDOWN` | 429 | 60-second cooldown period active |
| `RESEND_LIMIT` | 429 | 3 resend attempts used |
| `OTP_RATE_LIMIT` | 429 | Too many OTP requests per phone/IP |
| `INVALID_OTP_FORMAT` | 422 | OTP not 4-6 digits |
| `INVALID_CLAIM_TOKEN` | 403 | Claim token mismatch |
| `CLAIM_NOT_FOUND` | 404 | No active claim found |
| `CLAIM_NOT_ACTIVE` | 410 | Claim is no longer active |
| `OTP_EXPIRED` | 410 | OTP expired (10 minutes) |
| `TOO_MANY_ATTEMPTS` | 429 | 5+ invalid OTP attempts |
| `INVALID_OTP` | 400 | Wrong OTP code |
| `LOGIN_REQUIRED` | 409 | Verified account exists for phone |
| `PASSWORD_REQUIRED` | 422 | Password required for new/import accounts |
| `DOCUMENTS_REQUIRED` | 422 | Must upload documents for review |
| `CLAIM_NOT_FOUND` | 404 | Claim not found |
| `CLAIM_NOT_ACTIVE` | 409 | Claim is closed |
| `FORBIDDEN` | 403 | User cannot modify claim |

## Endpoint Details

### 1. Get Salon Details by ID

**Endpoint**: `GET /api/v1/salon/:salonId`

**Auth**: Optional (anyone can view public salon details)

**Path Parameters**:
- `salonId` (string, required) - The MongoDB ObjectId of the salon

**Responses**:
- `200 OK`: Salon details returned successfully
- `404 Not Found`: Salon not found

**200 Response Example**:
```json
{
  "success": true,
  "data": {
    "_id": "65f4bc7f1234567890abcdef",
    "salon_name": "Glow Beauty Salon",
    "brand_name": "Glow",
    "owner_id": "65f4a1234567890abcdef0",
    "user_id": "65f4a1234567890abcdef0",
    "whatsapp_number": "********3210",
    "is_claimed": true,
    "claim_status": "VERIFIED",
    "claimed_at": "2026-11-20T10:00:00.000Z",
    "phone_source": "OWNER",
    "listing_status": "PUBLISHED",
    "source_type": "OWNER_PROVIDED",
    "createdAt": "2026-11-15T08:30:00.000Z"
  }
}
```

### 2. Claim Flow (Public Access)

#### 2.1 Send Claim OTP

**Endpoint**: `POST /api/v1/salon/claim/send-otp`

**Auth**: Optional

**Body**:
```json
{
  "salonId": "65f4bc7f1234567890abcdef",
  "deviceId": "optional-device-id"
}
```

**Responses**:
- `200 OK`: OTP sent successfully
- `400 Bad Request`: Missing salonId or contactNo
- `404 Not Found`: Salon not found
- `409 Conflict`: Already claimed or in progress
- `502 Bad Gateway`: OTP service failure

**200 Response Example**:
```json
{
  "success": true,
  "message": "Claim OTP sent via WhatsApp",
  "data": {
    "salonId": "65f4bc7f1234567890abcdef",
    "salon_name": "Glow Beauty Salon",
    "claimId": "66a1234567890abcdef0",
    "claimToken": "8f3c7890abcdef01234567890abcdef",
    "whatsapp_number": "********3210",
    "otpSent": true,
    "expiresIn": 600
  }
}
```

#### 2.2 Resend OTP

**Endpoint**: `POST /api/v1/salon/claim/resend-otp`

**Auth**: Optional

**Body**:
```json
{
  "claimId": "66a1234567890abcdef0",
  "claimToken": "8f3c7890abcdef01234567890abcdef",
  "deviceId": "optional-device-id"
}
```

**Responses**:
- `200 OK`: OTP resent successfully
- `429 Too Many Requests`: 60-second cooldown period active
- `429 Too Many Requests`: 3 resend attempts used
- `502 Bad Gateway`: OTP service failure

### 2.3 Verify OTP

**Endpoint**: `POST /api/v1/salon/claim/verify-otp`

**Auth**: Optional

**Body**:
```json
{
  "claimId": "66a1234567890abcdef0",
  "claimToken": "8f3c7890abcdef01234567890abcdef",
  "otp": "123456",
  "password": "optional-password",
  "name": "optional-name",
  "email": "optional-email"
}
```

**Responses**:
- `200 OK`: Ownership granted, tokens returned
- `202 Accepted { requiresDocuments: true }`: Documents required for review
- `202 Accepted { cooling: true }`: Transfer cooling period active
- `409 Conflict`: Already claimed or invalid token

**200 Response Example (Ownership Granted)**:
```json
{
  "success": true,
  "message": "Business claimed successfully",
  "data": {
    "accessToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
    "refreshToken": "eyJhbGciOiJIUzI1NiJ9...",
    "user": {
      "id": "65f4a1234567890abcdef0",
      "name": "John Doe",
      "email": "john@example.com",
      "whatsapp_number": "********3210",
      "domain_type": "salon"
    },
    "salon": {
      "id": "65f4bc7f1234567890abcdef",
      "salon_name": "Glow Beauty Salon",
      "brand_name": "Glow",
      "is_claimed": true,
      "claimed_at": "2026-11-20T10:00:00.000Z",
      "claim_status": "VERIFIED"
    }
  }
}
```

### 2.3 Upload Claim Documents

**Endpoint**: `POST /api/v1/salon/claim/documents`

**Auth**: Optional

**Content-Type**: `multipart/form-data`

**Body**:
```json
{
  "claimId": "66a1234567890abcdef0",
  "claimToken": "8f3c7890abcdef01234567890abcdef",
  "documents": [
    {
      "file": "file1.pdf",
      "note": "GST Certificate"
    },
    {
      "file": "file2.jpg",
      "doc_type": "LICENSE"
    }
  ],
  "note": "Additional documentation",
  "doc_type": "GST" // Optional - applies to all files
}
```

**Responses**:
- `200 OK`: Documents submitted successfully
- `422 Unprocessable Entity`: No documents uploaded
- `429 Too Many Requests`: Rate limit exceeded
- `500 Internal Server Error`: Server error

**200 Response Example**:
```json
{
  "success": true,
  "message": "Documents submitted for review",
  "data": {
    "claimId": "66a1234567890abcdef0",
    "status": "UNDER_REVIEW",
    "documents": 2,
    "submitted_at": "2026-11-28T10:00:00.000Z"
  }
}
```

### 2.4 Cancel Claim

**Endpoint**: `POST /api/v1/salon/claim/cancel`

**Auth**: Optional

**Body**:
```json
{
  "claimId": "66a1234567890abcdef0",
  "claimToken": "8f3c7890abcdef01234567890abcdef"
}
```

**Responses**:
- `200 OK`: Claim cancelled successfully
- `404 Not Found`: Claim not found
- `409 Conflict`: Claim not active
- `403 Forbidden`: User cannot cancel this claim

**200 Response Example**:
```json
{
  "success": true,
  "message": "Claim cancelled",
  "data": {
    "claimId": "66a1234567890abcdef0",
    "status": "CANCELLED"
  }
}
```

### 2.5 Get Claim Status

**Endpoint**: `GET /api/v1/salon/claim/status`

**Auth**: Optional

**Query Parameters**:
- `salonId`: Salon ID to check status
- `contactNo`: Contact number to check status

**Responses**:
- `200 OK`: Claim status returned
- `404 Not Found`: Salon not found

### 2.6 Get My Claims

**Endpoint**: `GET /api/v1/salon/claim/my`

**Auth**: Required

**Query Parameters**:
- `page`: Page number (default: 1)
- `limit`: Items per page (default: 20)

**Responses**:
- `200 OK`: List of claims for authenticated user

### 3. Team Management (Owner/Manager Only)

#### 3.1 List Team Members

**Endpoint**: `GET /api/v1/salon/team`

**Auth**: Required

**Responses**:
- `200 OK`: List of active team members

#### 3.2 Add Team Member

**Endpoint**: `POST /api/v1/salon/team`

**Auth**: Required

**Body**:
```json
{
  "phone": "********3210",
  "name": "John Smith",
  "role": "MANAGER" // OWNER, MANAGER, STAFF
}
```

**Responses**:
- `201 Created`: Member added
- `403 Forbidden`: User not owner/manager
- `409 Conflict`: Member already exists

### 4. Voluntary Ownership Transfer

#### 4.1 Start Transfer

**Endpoint**: `POST /api/v1/salon/transfer`

**Auth**: Required

**Body**:
```json
{
  "salonId": "65f4bc7f1234567890abcdef",
  "newPhone": "********3210",
  "name": "John Smith",
  "email": "john@example.com"
}
```

**Responses**:
- `202 Accepted`: OTP sent to new phone
- `403 Forbidden`: Not owner
- `409 Conflict`: Already has active claim/transfer

**202 Response Example**:
```json
{
  "success": true,
  "message": "Transfer initiated. OTP sent to new phone.",
  "data": {
    "claimId": "66a1234567890abcdef0",
    "claimToken": "8f3c7890abcdef01234567890abcdef",
    "coolingUntil": "2026-11-28T10:00:00.000Z"
  }
}
```

#### 4.2 Verify Transfer OTP

**Endpoint**: `POST /api/v1/salon/claim/verify-otp` (same as regular claim verification)

**Responses**:
- `202 Accepted { cooling: true }`: Transfer accepted, waiting for cooling period
- `200 OK`: Ownership transferred immediately

### 5. Ownership Disputes

#### 5.1 Open Dispute

**Endpoint**: `POST /api/v1/salon/disputes`

**Auth**: Required

**Body**:
```json
{
  "salonId": "65f4bc7f1234567890abcdef",
  "reason_code": "I_AM_OWNER",
  "claimant_statement": "I believe I own this business",
  "owner_statement": "This is my business"
}
```

**Responses**:
- `201 Created`: Dispute opened
- `403 Forbidden`: User not owner
- `409 Conflict`: Already has an open dispute

#### 5.2 Respond to Dispute

**Endpoint**: `POST /api/v1/salon/disputes/:disputeId/respond`

**Auth**: Required

**Body**:
```json
{
  "decision": "ACCEPT" // OWNER_RETAINED, OWNERSHIP_TRANSFERRED, CO_OWNERSHIP, REJECTED_AS_ABUSE
}
```

**Responses**:
- `200 OK`: Decision processed
- `409 Conflict`: Owner needs to respond within 3 days
- `404 Not Found`: Dispute not found

### 6. Admin Endpoints (Admin Only)

**All admin endpoints require `domain_type: admin` or `superadmin`**

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/admin/claims` | List claims pending review |
| `GET` | `/api/v1/admin/claims/:claimId` | Full claim detail |
| `POST` | `/api/v1/admin/claims/:claimId/review` | `{ decision: "APPROVE" \| "REJECT" \| "MORE_INFO", reason?: string }` |
| `GET` | `/api/v1/admin/disputes` | List all disputes |
| `POST` | `/api/v1/admin/disputes/:disputeId/resolve` | `{ resolution: "OWNER_RETAINED" \| "OWNERSHIP_TRANSFERRED" \| ... }` |

## Field Verification API

**Endpoint**: `POST /api/v1/admin/verifications`

**Auth**: Required (admin)

**Body**:
```json
{
  "salonId": "65f4bc7f1234567890abcdef",
  "agentId": "65f4a1234567890abcdef0",
  "location": { "lat": 12.345, "lng": 67.890 },
  "notes": "Site visit completed - business verified"
}
```

**Responses**:
- `201 Created`: Verification assigned
- `200 OK`: Verification completed

## High-Value Listing Flag

**Endpoint**: `POST /api/v1/admin/salons/:salonId/high-value`

**Auth**: Required (admin)

**Body**:
```json
{
  "isHighValue": true
}
```

**Effect**: Reduces trust score by 20 points, forcing document review.

## Duplicate Listing Merge

**Endpoint**: `POST /api/v1/admin/salons/merge`

**Auth**: Required (admin)

**Body**:
```json
{
  "primaryId": "65f4bc7f1234567890abcdef",
  "duplicateId": "65f4bc7f1234567890abcde1"
}
```

**Effect**: Moves active members, job postings, and marks duplicate as merged.

## Fraud Flagging

**Endpoint**: `POST /api/v1/admin/fraud-flags`

**Auth**: Required (admin)

**Body**:
```json
{
  "entity_type": "USER",
  "entity_value": "65f4a1234567890abcdef0",
  "reason": "Multiple claims per day",
  "severity": "HIGH"
}
```

**Responses**:
- `201 Created`: Flag created
- `400 Bad Request`: Invalid parameters
- `404 Not Found`: Entity not found

## API Summary

### Public Endpoints (Optional Auth)

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/` | Get current user's salon profile |
| `POST` | `/` | Create or update salon profile |
| `GET` | `/:salonId` | Get salon by ID |
| `POST` | `/claim/send-otp` | Start claim, send OTP |
| `POST` | `/claim/resend-otp` | Resend OTP |
| `POST` | `/claim/verify-otp` | Verify OTP, grant ownership |
| `POST` | `/claim/documents` | Upload claim documents |
| `POST` | `/claim/cancel` | Cancel claim |
| `GET` | `/claim/status` | Get claim status |
| `GET` | `/claim/my` | List user's claims |

### Protected Endpoints (Required Auth)

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/team` | List team members |
| `POST` | `/team` | Add manager/staff member |
| `PATCH` | `/team/:userId` | Update member role |
| `DELETE` | `/team/:userId` | Remove member |
| `POST` | `/transfer` | Start ownership transfer |
| `POST` | `/transfer/resend` | Resend transfer OTP |
| `POST` | `/transfer/cancel` | Cancel transfer |
| `GET` | `/transfer` | List transfer history |
| `POST` | `/disputes` | Open ownership dispute |
| `GET` | `/disputes` | List disputes for salon |
| `GET` | `/disputes/:disputeId` | Get dispute detail |
| `POST` | `/disputes/:disputeId/respond` | Owner responds to dispute |
| `POST` | `/disputes/:disputeId/withdraw` | Claimant withdraws dispute |

### Admin Endpoints (Admin Only)

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/admin/claims` | List claims pending review |
| `GET` | `/api/v1/admin/claims/:claimId` | Full claim detail |
| `POST` | `/api/v1/admin/claims/:claimId/review` | `APPROVE`/`REJECT`/`MORE_INFO` |
| `GET` | `/api/v1/admin/disputes` | List all disputes |
| `POST` | `/api/v1/admin/disputes/:disputeId/resolve` | Admin resolves dispute |
| `POST` | `/api/v1/admin/salons/:salonId/high-value` | Flag high-value listing |
| `POST` | `/api/v1/admin/salons/merge` | Merge duplicate listings |
| `POST` | `/api/v1/admin/fraud-flags` | Create fraud flag |
| `POST` | `/api/v1/admin/fraud-flags/:flagId/resolve` | Resolve fraud flag |

## Operational Notes

1. **Migration Required**: Run `npm run migrate:claims -- --apply` before deploying new code
2. **JWT Expiry**: All sessions expire when JWT expires (7 days)
3. **Rate Limits**: Per-process limits; multi-instance deployments need shared store
4. **OTP Security**: HMAC-SHA256 hashing, constant-time comparison, 6-digit OTP
5. **Cooling Periods**: 2 days for transfers, 3 days for sensitive edit cooling
6. **Document Review**: Trust score 0-100 determines document requirements

---

**Note**: This API reference is complete and covers all endpoints, request/response formats, error codes, and usage guidelines. All documentation files are located in the `docs/` directory.