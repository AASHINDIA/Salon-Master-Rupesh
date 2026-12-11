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
| Helpers (access, cache, errors, http, purchase, video) | `src/Utils/training/` |
| Migration from old videos | `scripts/migrateTrainingVideos.js` |

## API

Public:

- `GET /api/v1/training/providers`
- `GET /api/v1/training/providers/:idOrSlug`
- `GET /api/v1/training/courses`
- `GET /api/v1/training/courses/:id`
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

Management (owner or super admin):

- `GET /api/v1/training/manage/providers?type=master|company` — filter by provider type; `?search=`, `?deleted=true` also work. The owner restriction is always applied for non-admins.
- `GET /api/v1/training/manage/courses?provider=<providerId>` — courses of one master/company; `?category=`, `?search=`, `?deleted=true` also work. The provider filter is combined with `$and`, so a company login cannot read another company's courses.
- `GET /api/v1/training/manage/courses/:id`
- `POST|PUT|DELETE /api/v1/training/providers[/:id]`, `PUT /api/v1/training/providers/:id/restore`
- `POST|PUT|DELETE /api/v1/training/courses[/:id]`, `/restore`, `/permanent`, `/publish`, `/unpublish`
- `POST /api/v1/training/courses/:courseId/lessons`, `PUT /api/v1/training/courses/:courseId/lessons/reorder`
- `PUT|DELETE /api/v1/training/lessons/:id`, `/restore`, `/publish`, `/unpublish`
- `POST /api/v1/training/upload/thumbnail` — multipart field `image` (max 5 MB, image only)
- `POST /api/v1/training/admin/purchases`, `PUT /api/v1/training/admin/purchases/:id/refund` (super admin)

Analytics (super admin; the per-course endpoint uses the normal owner check):

- `GET /api/v1/training/manage/engagement?from=&to=` — platform cards (providers, courses, purchases, revenue, learners, views, likes, comments, completed lessons) plus the top 5 courses by views and by revenue.
- `GET /api/v1/training/manage/courses/:id/engagement` — one course: views, purchases, revenue, learners, likes, comments, completion and per-lesson stats.
- `GET /api/v1/training/manage/purchases?status=paid|refunded&courseId=&search=&page=` — purchase list with user and course names.

`revenue` is the sum of `Purchase.amount` where `status = "paid"`; refunds stay in the
collection with `status = "refunded"` and revoke access, so use the sum instead of
`course.purchasesCount` when showing money.

## Admin UI

The admin panel (`salonmasterAdmin`) has the Training Academy screens under `/admin/training`:

- `/admin/training/providers` — masters and companies.
- `/admin/training/courses` — all courses, category tabs, provider filter, create course.
- `/admin/training/course/:id` — lectures, price/access, per-course engagement and purchases.
- `/admin/training/engagement` — platform revenue/engagement and the purchase list with refunds.

The screens live in `salonmasterAdmin/src/Component/Training/` and call
`<VITE_BASE_URL>/api/v1/training`. Access is super admin only, matching the backend
`requireAdmin` checks for provider creation and analytics.

## Videos and thumbnails

No video files are stored by this API. A lesson stores `video: { provider, videoId }`:

- `{ "provider": "youtube", "videoId": "https://youtu.be/XXXXXXXXXXX" }` — free/public lessons only (YouTube policy: paid lessons cannot embed YouTube).
- `{ "provider": "bunny", "videoId": "<Bunny Stream video guid>" }` — paid lessons. Requires `BUNNY_LIBRARY_ID` and `BUNNY_TOKEN_KEY` in `.env`, with embed view token authentication enabled on the Bunny library.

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
`TrainingProgress`, `TrainingView`, `TrainingCoursePurchase`.

`TrainingCoursePurchase` is deliberately not called `TrainingPurchase`, because
`src/Modal/SuperAdmin/BuyTraning.js` already registers that name.

## Migration

```bash
npm run migrate:training-videos          # preview counts only
npm run migrate:training-videos -- --apply
```

Free old videos become published courses with one lesson. Paid old videos stay in draft
because their YouTube video must be re-uploaded to Bunny. Old records are not modified.

## Redis cache (optional)

Set `REDIS_URL` to enable caching; without it the API reads MongoDB every time.
`ioredis` is imported lazily, so the package is only needed when `REDIS_URL` is set.
