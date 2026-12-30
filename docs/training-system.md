# Training system (courses, lessons, providers)

The course platform replaces the old `TrainingVideo` API. It is mounted at:

```
/api/v1/training
```

Old mounts `/api/v1/TraningVideos` and `/api/v1/tranging` are no longer registered in
`src/app.js`. Their files are still on disk because the paywall module and the admin
dashboard read `src/Modal/SuperAdmin/TraningVideos.js` directly.

## File paths

| Concern | Path |
| --- | --- |
| Controllers | `src/Controller/Training/{course,lesson,provider,engagement,analytics}.js` |
| Models | `src/Modal/Training/{Course,Lesson,Provider,Engagement}.js` |
| Routes | `src/Route/Training/training.routes.js` |
| Helpers (access, errors, http, purchase, video) | `src/Utils/training/` |
| Migration from old videos | `scripts/migrateTrainingVideos.js` |

## API

Public:

- `GET /api/v1/training/providers`
- `GET /api/v1/training/providers/:idOrSlug`
- `GET /api/v1/training/courses` — each item includes `lessonCount`: the number of live
  lessons on the course (draft, scheduled and deleted lessons are not counted). Supports
  `?format=series`, `?category=`, `?provider=`, `?search=`, `?sort=popular`.
- `GET /api/v1/training/courses/:id`
- `GET /api/v1/training/lessons/:id/preview` (free sample clip; no login or purchase needed)
- `GET /api/v1/training/lessons/:id/play` (the only endpoint that returns a player URL)
- `GET /api/v1/training/lessons/:id/comments`
- `GET /api/v1/training/comments/:id/replies`

Logged in:

- `PUT|DELETE /api/v1/training/lessons/:id/like`
- `POST /api/v1/training/lessons/:id/comments`
- `PUT /api/v1/training/lessons/:id/progress`
- `PATCH|DELETE /api/v1/training/comments/:id`, `PUT|DELETE /api/v1/training/comments/:id/like`
- `PUT /api/v1/training/comments/:id/pin`
- `GET /api/v1/training/me/continue-watching`
- `GET /api/v1/training/me/purchases`
- `POST /api/v1/training/courses/:id/purchase/wallet` — buy one course
- `POST /api/v1/training/lessons/:id/purchase/wallet` — buy one lecture
- `POST /api/v1/training/purchase/quote` and `POST /api/v1/training/purchase/wallet` —
  buy a mixed cart of courses and lectures; full request/response reference in
  [training-cart-purchase-api.md](./training-cart-purchase-api.md)
- `POST /api/v1/training/purchase/order`, `POST /api/v1/training/purchase/order/:id/verify`,
  `GET /api/v1/training/purchase/order/:id`, `POST /api/v1/training/purchase/order/:id/cancel`
  — hybrid wallet + Razorpay checkout: wallet part is held, Razorpay order is created for only
  the remaining amount; full guide in
  [training-hybrid-payment-integration.md](./training-hybrid-payment-integration.md)
- `POST /api/v1/training/purchase/webhook/razorpay` — Razorpay webhook (raw body, signature
  verified with `RAZORPAY_WEBHOOK_SECRET`)

Management (owner or super admin):

- `GET /api/v1/training/manage/providers?type=master|company` — filter by provider type; `?search=`, `?deleted=true` also work. The owner restriction is always applied for non-admins.
- `GET /api/v1/training/manage/courses?provider=<providerId>` — courses of one master/company; `?category=`, `?search=`, `?deleted=true` also work. The provider filter is combined with `$and`, so a company login cannot read another company's courses.
- `GET /api/v1/training/manage/courses/:id`
- `POST|PUT|DELETE /api/v1/training/providers[/:id]`, `PUT /api/v1/training/providers/:id/restore`
- `POST|PUT|DELETE /api/v1/training/courses[/:id]`, `/restore`, `/permanent`, `/publish`, `/unpublish`
- `POST /api/v1/training/courses/:courseId/lessons`, `PUT /api/v1/training/courses/:courseId/lessons/reorder`
- `PUT|DELETE /api/v1/training/lessons/:id`, `/restore`, `/publish`, `/unpublish`
- `POST /api/v1/training/upload/thumbnail` — multipart field `image` (max 5 MB, image only)
- `POST /api/v1/training/upload/video` — multipart field `video` (max 512 MB), uploads a lecture to Bunny Stream
- `POST /api/v1/training/admin/purchases`, `PUT /api/v1/training/admin/purchases/:id/refund` (super admin)

Analytics (super admin; the per-course endpoint uses the normal owner check):

- `GET /api/v1/training/manage/engagement?from=&to=` — platform cards (providers, courses, purchases, revenue, learners, views, likes, comments, completed lessons) plus the top 5 courses by views and by revenue.
- `GET /api/v1/training/manage/courses/:id/engagement` — one course: views, purchases, revenue, learners, likes, comments, completion and per-lesson stats.
- `GET /api/v1/training/manage/purchases?status=paid|refunded&courseId=&scope=course|lesson&search=&page=` — purchase list with user, course and lecture names, `scope`, plus `source` (wallet / razorpay / admin) from the training ledger.

`revenue` is the sum of `Purchase.amount` where `status = "paid"`; refunds stay in the
collection with `status = "refunded"` and revoke access, so use the sum instead of
`course.purchasesCount` when showing money.

## Pricing, purchases and previews

Courses are sold as a **bundle**, and each lecture can also be sold **on its own**:

- `course.price` — price of the whole course (all lectures).
- `lesson.price` — price of that one lecture; `0` means “only available with the course”.
- `lesson.isFree` — free preview lecture: plays without buying the course.
- `lesson.preview` — an optional **separate free sample clip** for the lecture. It is
  always public, even when the full lecture is paid.

A free preview clip never returns the full lecture's `videoId`; the preview endpoint
only builds a player for `lesson.preview`. If a lecture has no preview clip but is free
(`isFree`, or the whole course is free), its full video is used as the preview.

Access is decided in `src/Utils/training/access.js`:

| Course price | Lecture state | Access |
| --- | --- | --- |
| `0` (or `category = "free"`) | any | Whole course free. Every lecture plays; buying returns `400 FREE_COURSE`. |
| `> 0` | `isFree = true` | Free preview lecture: plays without buying. |
| `> 0` | course purchased | Every lecture plays. |
| `> 0` | lecture purchased | That lecture plays; the rest stay locked unless also bought. |
| `> 0` | neither | Paid: `402 PAYMENT_REQUIRED`; anonymous: `401 LOGIN_REQUIRED`. |

Changing the price changes access immediately, in both directions. Setting a priced
course to `0` unlocks all its lectures without touching the lessons. Buying the course
does **not** refund or credit lectures already bought separately. Refunding the course
revokes the bundle but keeps separately bought lectures.

YouTube and Bunny are both allowed for full lectures and preview clips, free or paid;
Bunny is recommended for paid content.

### Wallet purchase — whole course (atomic)

`POST /api/v1/training/courses/:id/purchase/wallet` (logged in)

```json
{ "expectedAmountPaise": 49900 }
```

`expectedAmountPaise` is optional. It protects against a price change while the paywall
is open; a mismatch returns `409 PRICE_CHANGED`.

The endpoint:

1. Rejects missing/draft courses (`404`), free courses (`400 FREE_COURSE`) and an
   already-active purchase (`200` with `alreadyPurchased: true`).
2. Checks `balance - heldBalance`; if it is short, returns `402 INSUFFICIENT_FUNDS`
   with `{ required, available, currency }`.
3. Debits the wallet and grants the purchase **inside one Mongo transaction** through
   `debit()` → `onDebit(session)` → `grantAccess({ session })`. Both commit or both roll
   back, so money can never leave without access.
4. Returns `{ purchase, wallet, transaction, idempotentReplay }`.

### Wallet purchase — one lecture (atomic)

`POST /api/v1/training/lessons/:id/purchase/wallet` (logged in)

```json
{ "expectedAmountPaise": 9900 }
```

Same atomic flow as the course purchase. The endpoint additionally rejects:

| Case | Response |
| --- | --- |
| Course is free | `400 FREE_COURSE` |
| Lecture is `isFree` | `400 FREE_LESSON` |
| `lesson.price = 0` (not sold separately) | `400 NOT_SOLD_SEPARATELY` |
| Full course already owned | `409 COURSE_ALREADY_OWNED` |
| Already bought this lecture | `200` with `alreadyPurchased: true` |

The lecture purchase only unlocks that lecture. Buying the course afterwards unlocks
every other lecture.

### Wallet purchase — a mixed cart of courses and lectures (atomic)

Price the cart first. No money moves:

`POST /api/v1/training/purchase/quote` (logged in)

```json
{
  "items": [
    { "type": "course", "id": "<courseId>" },
    { "type": "lesson", "id": "<lessonId>" },
    { "type": "lesson", "id": "<lessonId>" }
  ]
}
```

`{ "courseIds": [...], "lessonIds": [...] }` is accepted as an alias, and both shapes
may be mixed in one request. Duplicate targets are ignored; a cart holds at most 20
items. The response lists every item in request order with `payable`, `reason` and
`pricePaise`, plus:

```json
{
  "totalPaise": 57800,
  "currency": "INR",
  "wallet": { "balance": 100000, "heldBalance": 0 },
  "canPay": true,
  "shortfallPaise": 0
}
```

Then pay the whole cart:

`POST /api/v1/training/purchase/wallet` (logged in)

```json
{
  "items": [ "same shape as the quote" ],
  "expectedAmountPaise": 57800,
  "idempotencyKey": "optional"
}
```

1. One wallet debit for `totalPaise` (one `Transaction` row with
   `referenceType: TRAINING_CART`) and **one `Purchase` row per payable item**, all
   inside the same Mongo transaction. If any grant fails, the debit rolls back too.
2. Every item already covered → `200` with `alreadyPurchased: true` and no debit.
3. `409 PRICE_CHANGED` when `expectedAmountPaise` differs from the current total.
4. `402 INSUFFICIENT_FUNDS` with `{ required, available, currency }`.
5. Returns `{ purchases, skipped, totalPaise, wallet, transaction, idempotentReplay }`.

| Item in the cart | Charged | Result |
| --- | --- | --- |
| Live course, `price > 0`, not owned | `course.price` | bought |
| Live lecture, `price > 0`, not `isFree`, not owned | `lesson.price` | bought |
| Course already owned | — | `skipped: ALREADY_OWNED` |
| Lecture already owned | — | `skipped: ALREADY_OWNED` |
| Lecture whose course is also in the cart | — | `skipped: COVERED_BY_COURSE` |
| Lecture whose course the user already owns | — | `skipped: COURSE_ALREADY_OWNED` |
| Free course / `price = 0` | — | `400 CART_ITEMS_INVALID` (`FREE_COURSE`) |
| `isFree` lecture | — | `400 CART_ITEMS_INVALID` (`FREE_LESSON`) |
| Lecture with `price = 0` | — | `400 CART_ITEMS_INVALID` (`NOT_SOLD_SEPARATELY`) |
| Missing, draft or deleted target | — | `400 CART_ITEMS_INVALID` (`*_NOT_FOUND`) |

`CART_ITEMS_INVALID` lists the offending items in `details`, so the app can highlight
or remove them; nothing is charged. Skipped items are never charged. A cart writes
several normal `Purchase` rows, so `GET /me/purchases`, the access checks, the admin
purchase list and refunds keep working unchanged. Refunding one row returns only that
item's amount.

### Idempotency and duplicates

- The wallet uses the unique `(walletId, idempotencyKey)` index; a retry or a double
  tap replays the same debit instead of charging twice.
- Idempotency keys: `training-course:<courseId>:<userId>:<state>`,
  `training-lesson:<lessonId>:<userId>:<state>`, and
  `training-cart:<hash>` for a cart. The cart hash covers the user, every payable
  target with its price, and the previous row state, so a retry replays but a re-buy
  after a refund is a new charge. A client-supplied `idempotencyKey` replaces the hash
  (`training-cart:<idempotencyKey>`) and must change whenever the cart contents change.
- `Purchase` has a unique `(user, course, lesson)` index, so two rows are
  impossible for the same target. Course rows have `lesson = null`.
- `paymentIds` is unique and sparse, so a repeated payment/webhook cannot re-grant.
- A re-buy after a refund uses a new idempotency key and adds a new `paymentId`; the old
  purchase row is re-activated (`status = "paid"`), not duplicated.
- `course.purchasesCount` / `lesson.purchasesCount` are incremented only when the
  purchase row is first created.

### Purchase ledger

Every purchase and refund also writes one row to `TrainingLedgerEntry` in the same
transaction:

| Field | Meaning |
| --- | --- |
| `entryType` | `PURCHASE` or `REFUND` |
| `source` | `WALLET`, `RAZORPAY` or `ADMIN` |
| `scope` | `course` or `lesson` |
| `user`, `course`, `lesson`, `purchase` | references (`lesson = null` for a bundle) |
| `amount`, `currency` | rupees |
| `paymentId`, `walletTxnId` | gateway payment id or wallet transaction id |
| `createdBy` | admin user for manual grants/refunds |

The unique `key` makes each ledger row idempotent. The wallet's own `Transaction` +
`LedgerEntry` rows still hold the balance history; the training ledger is the business
history (who bought what, for how much, refunded or not). Wallet transactions use
`referenceType: TRAINING_COURSE`, `TRAINING_LESSON` or `TRAINING_CART`. The admin
purchase list shows this `source` and the purchase `scope`.

### Consumer flow

1. `GET /api/v1/training/courses/:id` returns the course `price`, `purchased`, and for
   every lecture `price`, `purchased`, `locked`, `hasPreview` and `previewProvider`.
2. A locked lecture returns `402 PAYMENT_REQUIRED` from
   `GET /api/v1/training/lessons/:id/play`.
3. Show two options: buy the lecture (`lesson.price`) or buy the full course
   (`course.price`). Show a free preview when `hasPreview` is true using
   `GET /api/v1/training/lessons/:id/preview`.
4. Call `POST /api/v1/training/lessons/:id/purchase/wallet` or
   `POST /api/v1/training/courses/:id/purchase/wallet`, then retry the play call.
5. To buy several courses and lectures together, collect the selected ids and call
   `POST /api/v1/training/purchase/quote` for the per-item status and total, then
   `POST /api/v1/training/purchase/wallet`.
6. Wallet amounts are paise (`GET /api/v1/wallet`); divide by 100 to display rupees.

### Manual grant and refund (super admin)

- `POST /api/v1/training/admin/purchases` — comp/support access, writes a `PURCHASE`
  ledger row with `source = "ADMIN"`. Send `courseId` to grant the whole course, or
  `courseId` + `lessonId` to grant one lecture. No wallet movement.
- `PUT /api/v1/training/admin/purchases/:id/refund` — sets `status = "refunded"`,
  which instantly blocks the paid content again, and writes a `REFUND` ledger row. A
  wallet purchase is credited back to the same wallet (a `REFUND` transaction + balance
  ledger entry) inside the same transaction. Admin grants never took money, and
  Razorpay refunds must be issued through the gateway, so neither moves wallet money.

### Wallet credit lock

`POST /api/v1/wallet/credit` mints money, so it is now admin-only. Normal users must
top up through a verified payment flow (Razorpay order → verify → credit). Never expose
an unverified credit route, or every course becomes free.

### Deployment requirement

`withTransaction` needs a **replica set** (Atlas, or `mongod --replSet`). On a standalone
MongoDB it logs a warning and runs the work without a transaction, which weakens the
ACID guarantee. Production must run a replica set.

## Admin UI

The admin panel (`salonmasterAdmin`) has the Training Academy screens under `/admin/training`:

- `/admin/training/providers` — masters and companies.
- `/admin/training/courses` — all courses, category tabs, provider filter, create course.
- `/admin/training/course/:id` — lectures, bundle and per-lecture prices, preview clips, access, per-course engagement, lesson sales and grants/refunds.
- `/admin/training/engagement` — platform revenue/engagement and the purchase list with refunds.

The screens live in `salonmasterAdmin/src/Component/Training/` and call
`<VITE_BASE_URL>/api/v1/training`. Access is super admin only, matching the backend
`requireAdmin` checks for provider creation and analytics.

## Videos and thumbnails

A lesson stores `video: { provider, videoId }` for the full lecture and an optional
`preview: { provider, videoId }` for the free sample clip. Both accept YouTube or Bunny.

- `{ "provider": "bunny", "videoId": "<guid>" }` — paid and free lectures. Recommended
  for paid content: no ads, token-protected playback, your own CDN.
- `{ "provider": "youtube", "videoId": "https://youtu.be/XXXXXXXXXXX" }` — paid and free
  lectures. Allowed for both, so admins can start on YouTube and move paid lectures to
  Bunny later. YouTube can show ads or become unavailable in a region; switch a paid
  lecture to Bunny if that becomes a problem. Duration is required for YouTube.

Existing lessons can switch host at any time by editing the lecture and pasting a Bunny
id/link (or uploading the file). The preview clip is independent of the full video, and
the preview endpoint never exposes the full lecture id.

Lectures can be added before the course is priced. While `price = 0` the whole course is
free, so every lecture plays without a purchase; setting a price makes the non-preview
lectures paid. A lecture price is never required to create or edit a lecture; leave it at
`0` to sell that lecture only as part of the course.

`videoId` for Bunny accepts a raw GUID or any normal embed/play link
(`iframe.mediadelivery.net/embed/<library>/<guid>`, `player.mediadelivery.net/...`,
`video.bunnycdn.com/play/<library>/<guid>`); the server stores just the GUID.

### Upload a lecture to Bunny

`POST /api/v1/training/upload/video` — logged in, owner or super admin.
Multipart fields:

| Field | Meaning |
| --- | --- |
| `video` | the file (MP4/MOV/WebM/MKV), up to **512 MB** |
| `courseId` | course that will own the lecture (ownership is checked) |
| `title` | optional Bunny video title |

The API creates the video in the Bunny library, streams the file straight to Bunny,
and returns:

```json
{
  "provider": "bunny",
  "videoId": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  "durationSeconds": 754,
  "status": 4,
  "ready": true,
  "thumbnail": "https://vz-xxxxx.b-cdn.net/<guid>/thumbnail.jpg"
}
```

Bunny encodes asynchronously. The endpoint waits ~25 seconds; if the video is still
processing it returns `ready: false` and `durationSeconds: null`. The lecture can be
saved immediately — duration is required only for YouTube, Bunny reports it later.
Files are written to the OS temp folder and deleted after the upload.

If a reverse proxy (nginx, a load balancer) sits in front of the API, raise its body
limit for `/api/v1/training/upload/video` (for example `client_max_body_size 512m;`).

Required `.env` for paid video (aliases `BUNNY_STREAM_*` also work):

| Variable | Use |
| --- | --- |
| `BUNNY_LIBRARY_ID` | Stream library id |
| `BUNNY_API_KEY` | server API key, for create/upload |
| `BUNNY_TOKEN_KEY` | signs playback URLs; enable token authentication on the library |
| `BUNNY_CDN_HOSTNAME` | optional, for Bunny's generated thumbnail |

Without a `BUNNY_TOKEN_KEY`, the player URL is returned without a token (works only when
token authentication is disabled on the library). Paid playback requires a library id.

### Capture / thumbnails

Thumbnails and covers are image URLs. `POST /api/v1/training/upload/thumbnail` uploads to
Cloudinary folder `training-thumbnails` (same folder as the old video system) and returns
`{ "url": "...", "publicId": "..." }`; save `url` in `course.thumbnail` / `lesson.thumbnail`
or `provider.profileImage`.

Send the image as multipart field `image` plus an optional `kind`:

| `kind` | Box kept on the server |
| --- | --- |
| `provider-photo` | 800×800 |
| `provider-cover` | 1600×600 |
| `course-thumbnail` | 1280×720 |
| `lesson-thumbnail` | 1280×720 |

The admin screens compress the file in the browser first (WebP, target **≤ 400 KB**, quality
then dimensions are lowered until it fits) and store the returned WebP URL. The same field
also accepts a pasted image URL, so no upload is required.

## Database names

New models are prefixed so they cannot collide with existing ones:

`TrainingProvider`, `TrainingCourse`, `TrainingLesson`, `TrainingLike`, `TrainingComment`,
`TrainingProgress`, `TrainingView`, `TrainingCoursePurchase`, `TrainingLedgerEntry`.

`TrainingCoursePurchase` is deliberately not called `TrainingPurchase`, because
`src/Modal/SuperAdmin/BuyTraning.js` already registers that name.

## Migration

```bash
npm run migrate:training-videos          # preview counts only
npm run migrate:training-videos -- --apply

npm run migrate:training-lesson-purchases          # preview counts only
npm run migrate:training-lesson-purchases -- --apply
```

Free old videos become published courses with one lesson. Paid old videos stay in draft
so an admin can confirm the price/access settings before publishing (they may stay on
YouTube or be re-uploaded to Bunny). Old records are not modified.

The lesson-purchase migration adds `scope = "course"` / `lesson = null` to old purchase
rows, sets `price = 0` on old lessons, drops the old unique `(user, course)` index and
syncs the new `(user, course, lesson)` index. Run it before enabling per-lecture sales in
production; without it the old index blocks the second purchase for the same course.
