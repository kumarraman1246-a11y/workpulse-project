# Backend & API Architecture

WorkPulse uses two backend execution mechanisms:
1. **10 Next.js Route Handlers** under `src/app/api/` (for Auth.js, file uploads, public job queries, screenshot binary streaming, Socket token issuance, and Razorpay webhooks).
2. **19 Server Action Modules (`"use server"`)** under `src/lib/actions/` (for all authenticated mutations and private queries).
3. **Standalone Socket.IO Server** (`src/server/socket-standalone.ts`, `src/server/socket-handler.ts`) for real-time messaging, presence, and notifications.

*Note: `src/proxy.ts` does not match `/api/*`; every API route and Server Action must enforce its own authentication and authorization.*

---

## 1. API Endpoints Inventory (`src/app/api/`)

### 1.1 Auth.js Catch-All (`GET`, `POST /api/auth/[...nextauth]`)
- **File**: `src/app/api/auth/[...nextauth]/route.ts` -> `src/lib/auth.ts` (`handlers`).
- **Purpose**: Handles Google OAuth (`/api/auth/callback/google`), Credentials sign-in, session reads (`/api/auth/session`), and CSRF.
- **Auth**: Built-in Auth.js CSRF & OAuth state verification.
- **Database**: `User`, `Account` via `PrismaAdapter` + `jwt` callback DB check (`sessionVersion`).
- **Callers**: `Navbar.tsx`, `VerifyEmailView.tsx`, `ApplyProposalModal.tsx`, `JobDetailsView.tsx`, `GoogleSignInButton.tsx`.

### 1.2 Logout (`POST /api/auth/logout`)
- **File**: `src/app/api/auth/logout/route.ts`
- **Purpose**: Increments `User.sessionVersion`, expires 13 canonical + matching request auth cookies (`maxAge: 0`), and returns `303` redirect to `/`.
- **Auth**: Calls `getCurrentUser()` (gracefully clears cookies even if unauthenticated).
- **Database**: `prisma.user.update` (`sessionVersion: { increment: 1 }`).
- **Caller**: `Navbar.tsx` (hidden `<form method="POST" action="/api/auth/logout">`).
- **Issues**: Missing CSRF token verification on POST.

### 1.3 Screenshot Streaming (`GET /api/contracts/[id]/screenshots/[screenshotId]`)
- **File**: `src/app/api/contracts/[id]/screenshots/[screenshotId]/route.ts`
- **Purpose**: Streams private hourly work-diary screenshot binary images (`image/webp`).
- **Auth & Authorization**: `getCurrentUser()` (`401`); verifies `screenshot.contractId === contractId` (`404`) and `clientId === user.id || freelancerId === user.id` (`403`).
- **Database**: `prisma.timeScreenshot.findUnique` (including `contract.clientId`, `contract.freelancerId`).
- **External**: `getScreenshotImage()` (`src/lib/storage.ts`) from in-memory map or Cloudinary signed `private_download_url`.
- **Status Codes**: `200` (binary stream, `Cache-Control: private, max-age=86400, no-transform`), `401`, `403`, `404`, `500`.
- **Caller**: `ClientWorkDiaryView.tsx` (`<img src={s.imageUrl} />`).
- **Issues**: No ObjectId regex validation on `id` / `screenshotId` (malformed IDs return `500`); S3/R2 storage path in `src/lib/storage.ts` is unimplemented (memory-only).

### 1.4 Public Job Search (`GET /api/jobs`)
- **File**: `src/app/api/jobs/route.ts` -> `getJobs()` (`src/lib/jobs.ts`).
- **Purpose**: Paginated, filtered search of `OPEN`, non-expired jobs (or `SEED_JOBS` if `USE_MOCK_DATA === "true"`).
- **Auth**: Public.
- **Validation**: `JobQuerySchema` (Zod) on `search`, `category`, `type`, `experienceLevel`, `skill`, `skills`, `minBudget`, `maxBudget`, `sortBy`, `page`, `limit` (`1..50`), `includeFacets`.
- **Database**: `prisma.job.count`, `prisma.job.findMany`, plus 60s in-memory `cachedSkills` and `getJobFilterOptions()`.
- **Status Codes**: `200` (`Cache-Control: no-store`, `X-Data-Source`), `400` (`ZodError`), `500`.
- **Caller**: `JobsExplorer.tsx`.

### 1.5 Job Filter Facets (`GET /api/jobs/filters`)
- **File**: `src/app/api/jobs/filters/route.ts` -> `getJobFilterOptions()` (`src/lib/jobs.ts`).
- **Purpose**: Returns `{ facets: { categories, skills, budgetBounds } }` cached in-memory for 60s.
- **Auth**: Public.
- **Status Codes**: `200` (`Cache-Control: public, s-maxage=60, stale-while-revalidate=120`), `500`.
- **Caller**: `CategorySection.tsx`.
- **Issues**: `getJobFilterOptions()` catches DB errors and returns `SEED_JOBS` fallback facets with HTTP `200`; missing `{ expiresAt: { isSet: false } }` check compared to `getJobs()`.

### 1.6 Single Job Details (`GET /api/jobs/[id]`)
- **File**: `src/app/api/jobs/[id]/route.ts` -> `getJobById()` (`src/lib/jobs.ts`).
- **Purpose**: Fetches a single job and client company summary.
- **Auth**: Public for non-`DRAFT` jobs; `DRAFT` jobs dynamically call `getCurrentUser()` and return `404` unless `job.clientId === user.id`.
- **Validation**: `isValidObjectId(id)` (`/^[0-9a-fA-F]{24}$/`) -> `400`.
- **Database**: `prisma.job.findUnique` including client stats (`_count.jobs`, `_count.clientContracts`).
- **Status Codes**: `200`, `400`, `404`, `500`.
- **Caller**: `JobDetailsView.tsx`.

### 1.7 Milestone Deliverable Upload (`POST /api/milestones/upload`)
- **File**: `src/app/api/milestones/upload/route.ts`
- **Purpose**: Uploads deliverable attachments (PNG, JPEG, WEBP, PDF up to 10MB) to Cloudinary (`workpulse/deliverables`), falling back to base64 `data:` URI if Cloudinary is unconfigured/fails.
- **Auth**: `getCurrentUser()` (`401`). No role or contract ownership check.
- **Status Codes**: `200`, `400`, `401`, `500`.
- **Caller**: `MilestoneSubmissionModal.tsx`.
- **Issues**: Silent base64 fallback can bloat MongoDB `ContractMilestone.submissions` toward the 16MB document limit; duplicates upload boilerplate with `/api/profile/upload-image`.

### 1.8 Profile Avatar Upload (`POST /api/profile/upload-image`)
- **File**: `src/app/api/profile/upload-image/route.ts`
- **Purpose**: Uploads avatar image (PNG, JPEG, WEBP up to 5MB) to Cloudinary (`workpulse/avatars` with 400x400 face crop), updates `User.image`, and revalidates 13 paths.
- **Auth**: `getCurrentUser()` (`401`), updates `where: { id: user.id }`.
- **Status Codes**: `200`, `400`, `401`, `500`.
- **Caller**: `ProfilePhotoUpload.tsx`.
- **Issues**: If Cloudinary fails, writes multi-MB `dataUri` into `User.image`, which `src/lib/auth.ts` copies into the NextAuth JWT cookie, risking cookie overflow.

### 1.9 Socket Auth Token (`GET /api/socket/token`)
- **File**: `src/app/api/socket/token/route.ts`
- **Purpose**: Issues a 2-hour HMAC-SHA256 token via `generateSocketToken()` (`src/lib/socket/token.ts`) for Socket.IO handshake auth.
- **Auth**: `await connection()` + `getCurrentUser()` (`401`).
- **Status Codes**: `200`, `401`, `500`.
- **Caller**: `src/lib/socket/client.ts`.

### 1.10 Razorpay Webhook (`POST /api/webhooks/razorpay`)
- **File**: `src/app/api/webhooks/razorpay/route.ts`
- **Purpose**: Processes asynchronous `payment.captured`, `order.paid`, and `payment.failed` events from Razorpay.
- **Auth**: Verifies `x-razorpay-signature` against raw body using `verifyRazorpayWebhookSignature()` (`RAZORPAY_WEBHOOK_SECRET`). Fails closed (`500`) if unconfigured, `401` if invalid signature.
- **Database**: Idempotent check (`payment.status === SUCCESS`), amount subunit check, `$transaction` touching `contract`, updating `payment`, and marking `contractMilestone` or `timeEntry` records `isPaid: true`.
- **Status Codes**: `200`, `400`, `401`, `500`.
- **Issues**: Duplicates settlement logic from `verifyPaymentSignatureAction`; malformed JSON throws `500` instead of `400`.

---

## 2. Server Actions Overview (`src/lib/actions/`)

WorkPulse implements **19 Server Action modules** for mutations and authenticated reads:
- **Auth & Recovery**: `auth.ts`, `auth-recovery.ts`
- **Marketplace & Discovery**: `job.ts`, `job-recommendations.ts`, `savedJob.ts`, `saved-search.ts`, `freelancer-discovery.ts`, `client-discovery.ts`
- **Hiring Lifecycle**: `proposal.ts`, `invitation.ts`, `hiring-offer.ts`, `contract.ts`, `review.ts`
- **Time Tracking & Device Security**: `time-tracker.ts`, `billing-device.ts`
- **Payments, Messaging, Notifications, Profile**: `payment.ts`, `message.ts`, `notification.ts`, `profile.ts`

---

## 3. Standalone Socket.IO Server & Event Bus

- **`src/server/socket-standalone.ts`**: Runs HTTP + Socket.IO server (`PORT || SOCKET_SERVER_PORT || 3001`) exposing `GET /health` and `POST /api/socket/broadcast` (used by `src/lib/socket/broadcast.ts` to push Server Action notifications, messages, and contract updates to connected clients).
- **`src/server/socket-handler.ts`**:
  - Authenticates connections in `io.use()` via `verifySocketToken()`.
  - Joins `user:<userId>` for personal notifications/inbox updates and tracks online sockets in `userSocketsMap`.
  - Handles `conversation:join` (DB membership verified), `conversation:leave`, `contract:join`/`leave`, `message:send` (DB persisted + async `NEW_MESSAGE` notification), `typing:start`/`stop`, and `message:read` (`read_receipt` broadcast).
- **`src/lib/events/job-events.ts`**: Client-side same-browser cross-tab event bus using `BroadcastChannel`, `localStorage`, and `CustomEvent` to trigger `router.refresh()` on job/proposal/contract updates.
