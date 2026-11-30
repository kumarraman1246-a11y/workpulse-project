# Technical Interview Preparation Guide (Based on WorkPulse)

All questions, answers, file paths, and symbol names below reflect the **actual WorkPulse implementation**.

---

## Section 1: 50 Project-Specific Interview Questions

### Beginner Level (1–15)
1. **What is WorkPulse and what tech stack does it use?**
   - *Answer*: A full-stack freelance marketplace built with Next.js 16 (App Router, Turbopack), React 19, TypeScript, MongoDB with Prisma ORM 6, Auth.js v5, Redux Toolkit, Socket.IO, Razorpay, Cloudinary, and Nodemailer/Resend (`package.json`).
   - *Follow-up*: Why choose Prisma with MongoDB over raw Mongoose? (Unified TypeScript types, `$transaction` support, and schema-first modeling in `prisma/schema.prisma`.)
2. **How are routes organized in Next.js App Router?**
   - *Answer*: Every URL maps to a `page.tsx` under `src/app/` (e.g., `src/app/jobs/[id]/page.tsx`, `src/app/contracts/[id]/page.tsx`), sharing `src/app/layout.tsx`.
3. **Why are there two separate dashboard hierarchies (`/dashboard/client` and `/dashboard/freelancer`)?**
   - *Answer*: Clients and freelancers have distinct workflows (posting/hiring vs applying/time tracking/payouts), enforced by `src/proxy.ts` and `requireRole()` in `src/lib/session.ts`.
4. **How does `RootLayout` (`src/app/layout.tsx`) provide global UI elements?**
   - *Answer*: It wraps `{children}` with `StoreProvider`, `<Suspense><NavbarServer /></Suspense>`, `Footer`, `ToastProvider`, and lazily loads Razorpay Checkout (`next/script`).
5. **What is the difference between `src/app/profile/freelancer/page.tsx` and `src/app/freelancers/[id]/page.tsx`?**
   - *Answer*: `/profile/freelancer` is the private settings editor (`requireRole(Role.FREELANCER)`), while `/freelancers/[id]` is the public profile view (`getFreelancerPublicProfile()`).
6. **How does job bookmarking work?**
   - *Answer*: `SaveJobButton.tsx` calls `toggleSaveJobAction` (`src/lib/actions/savedJob.ts`), which upserts or deletes a `SavedJob` document (`@@unique([userId, jobId])`).
7. **How are user avatars rendered and what happens if a user has no uploaded image?**
   - *Answer*: `src/components/ui/Avatar.tsx` falls back to `getDeterministicAvatar()` (`src/lib/avatar-map.ts`) or user initials (`getInitials()`).
8. **How does WorkPulse seed development data?**
   - *Answer*: `prisma/seed.ts` runs `seedDevelopmentData()` from `scripts/seed-dev.ts`, creating 8 clients, 12 freelancers, and 24 `OPEN` jobs.
9. **Where are form inputs validated?**
   - *Answer*: Zod schemas in `src/lib/validations/*.ts` validate inputs inside Server Actions and API routes, while client forms use lightweight HTML5/state checks and helper functions like `isSafeHttpUrl`.
10. **What are the two contract types supported in `prisma/schema.prisma`?**
    - *Answer*: `PaymentType.FIXED` (milestone-driven via `ContractMilestone`) and `PaymentType.HOURLY` (timer-driven via `TimeEntry` and `TimeScreenshot`).
11. **How does WorkPulse prevent duplicate proposals on the same job?**
    - *Answer*: `Proposal` has `@@unique([jobId, freelancerId])` in `prisma/schema.prisma` and `submitProposalAction` checks for existing proposals inside a transaction.
12. **How are notifications displayed live without refreshing?**
    - *Answer*: `NotificationBell.tsx` listens for Socket.IO `notification:new` events (with polling fallback), updates Redux `notificationsSlice`, and triggers `react-toastify` toasts.
13. **Where does the app store client-side shared state?**
    - *Answer*: Redux Toolkit in `src/lib/store/store.ts` with 5 slices: `auth`, `jobs`, `messaging`, `notifications`, and `ui`.
14. **How does `src/app/api/jobs/route.ts` support pagination and filtering?**
    - *Answer*: It passes query params to `getJobs()` (`src/lib/jobs.ts`), which validates them with `JobQuerySchema` (`limit <= 50`) and runs `prisma.job.count` + `prisma.job.findMany`.
15. **What happens when a client clicks "Sign Out"?**
    - *Answer*: `Navbar.tsx` disconnects Socket.IO (`disconnectSocket()`), clears Redux auth, and submits a hidden POST form to `/api/auth/logout` to bump `sessionVersion` and expire cookies.

### Intermediate Level (16–35)
16. **How does `src/proxy.ts` protect routes in Next.js 16?**
    - *Answer*: `proxy.ts` wraps `auth()` (`handleRouteProtection`) over matched routes (`/dashboard/*`, `/contracts/*`, `/messages/*`, `/profile/*`, `/jobs/new`, `/jobs/saved`, `/onboarding/role`) to redirect unauthenticated users and enforce role dashboards.
17. **How does WorkPulse invalidate JWT sessions immediately on logout or password reset?**
    - *Answer*: `User.sessionVersion` is incremented in MongoDB (`auth.ts`, `auth-recovery.ts`, `/api/auth/logout`). The `jwt` callback in `src/lib/auth.ts` queries `User.sessionVersion` and clears `token.id` if it mismatches.
18. **How does Google OAuth onboarding determine a new user's role?**
    - *Answer*: `customAdapter.createUser` in `src/lib/auth.ts` sets `roleSelected: false`. `requireUser` / `requireRole` (`src/lib/session.ts`) redirects to `/onboarding/role`, where `selectRoleAction` sets the role once.
19. **Why do dynamic Server Component pages call `await connection()` inside `<Suspense>`?**
    - *Answer*: `next.config.ts` enables `cacheComponents: true`. Calling `await connection()` (`next/server`) signals request-time dynamic rendering before accessing `auth()` or `searchParams`.
20. **How do pre-hire chats differ from contract chats?**
    - *Answer*: `Conversation.type` is `PRE_HIRE` (scoped by `[jobId, freelancerId]` or direct outreach) vs `CONTRACT` (scoped by `contractId @unique`).
21. **Explain how `sendMessageAction` (`src/lib/actions/message.ts`) delivers messages in real time.**
    - *Answer*: It persists the `Message` in MongoDB, creates a `NEW_MESSAGE` notification (`createNotificationSafe`), and calls `broadcastMessageToSocketServer()` (`src/lib/socket/broadcast.ts`) to POST to the Socket.IO server's `/api/socket/broadcast`.
22. **How does the client obtain a Socket.IO authentication token?**
    - *Answer*: `src/lib/socket/client.ts` fetches `GET /api/socket/token`, which verifies `getCurrentUser()` and signs a 2-hour HMAC-SHA256 payload via `generateSocketToken()` (`src/lib/socket/token.ts`).
23. **How does `src/lib/events/job-events.ts` sync multiple open browser tabs?**
    - *Answer*: It broadcasts JSON payloads via `BroadcastChannel`, `localStorage`, and `window.CustomEvent` so other open tabs on the same browser call `router.refresh()`.
24. **How are milestone deliverables uploaded and stored?**
    - *Answer*: `MilestoneSubmissionModal.tsx` posts `FormData` to `POST /api/milestones/upload` (validated <=10MB PNG/JPEG/WEBP/PDF -> Cloudinary `workpulse/deliverables`), then passes returned metadata to `submitMilestoneAction`, which appends a `MilestoneSubmission` embedded document.
25. **How does email delivery handle SMTP failures?**
    - *Answer*: `src/lib/email.ts` tries Nodemailer SMTP (IPv4-forced, 3.5s/8s timeouts) and automatically falls back to the Resend HTTPS API (`api.resend.com/emails`) on connectivity errors.
26. **How does rate limiting work across single vs multi-instance deployments?**
    - *Answer*: `checkRateLimit()` (`src/lib/rate-limit.ts`) uses an atomic Upstash Redis REST pipeline (`ZREMRANGEBYSCORE`, `ZADD`, `ZCARD`, `EXPIRE`) when configured, falling back to an in-memory sliding-window `Map`.
27. **How does `FreelancerTimeTrackerWidget.tsx` capture screenshots?**
    - *Answer*: It requests `navigator.mediaDevices.getDisplayMedia()`, renders frames from a persistent hidden `<video>` (with `ImageCapture` and offscreen `<video>` fallbacks) onto a `<canvas>` every 600s (`10` min), and sends the WebP data URL to `recordWorkSnapshotAction`.
28. **How are hourly screenshots protected from unauthorized public access?**
    - *Answer*: `processScreenshotStorage` uploads to Cloudinary as `type: "authenticated"` and saves `/api/contracts/[id]/screenshots/[screenshotId]`. That API route verifies `getCurrentUser()` and contract participation before streaming via signed `private_download_url`.
29. **How is the activity score calculated for a work snapshot?**
    - *Answer*: Server-side in `recordWorkSnapshotAction` (`src/lib/actions/time-tracker.ts`): `Math.min(100, Math.max(0, Math.round(((keystrokes + mouseEvents) / 200) * 100)))`.
30. **How does WorkPulse prevent open redirects on login?**
    - *Answer*: `sanitizeRedirectPath()` (`src/lib/validations/auth.ts`) rejects non-`/` prefixes, `//`, `/\`, backslashes, and URLs whose parsed origin differs from `http://localhost`.
31. **How does `applyProposalModal` handle unverified freelancers?**
    - *Answer*: If `submitProposalAction` fails due to unverified email, `ApplyProposalModal.tsx` displays an inline 6-digit OTP flow calling `sendEmailVerificationOtpAction` and `verifyEmailOtpAction`.
32. **How does `getContractWorkDiaryAction` compute live vs stopped session totals?**
    - *Answer*: For `RECORDING`/`PAUSED` entries, it computes elapsed active seconds up to `now`; for `STOPPED` entries, it aggregates `durationSeconds` and `billableAmount` grouped by `reviewStatus` (`DRAFT/SUBMITTED`, `APPROVED`, `DISPUTED`).
33. **How does `SavedJobsView` support job alerts?**
    - *Answer*: Freelancers save search criteria into `User.savedSearches` (`SavedSearch[]`). When a client publishes an `OPEN` job (`createJobAction`), `matchJobAlertsForPublishedJob()` matches enabled alerts and sends `JOB_ALERT` notifications.
34. **What happens when a client approves a milestone vs requests changes?**
    - *Answer*: `approveMilestoneAction` updates `ContractMilestone.status` to `APPROVED`; `requestMilestoneChangesAction` sets `REVISION_REQUESTED` and stores `revisionFeedback` on the latest `MilestoneSubmission`.
35. **How does `ContractReviewSection` ensure one review per participant?**
    - *Answer*: `Review` has `@@unique([contractId, reviewerId])` and `submitReviewAction` enforces `ContractStatus.COMPLETED` and contract participation.

### Advanced Level (36–50)
36. **How does WorkPulse prevent a freelancer from running two simultaneous timers across different browser tabs or servers?**
    - *Answer*: `startTimeTrackingAction` combines an in-memory `acquireActiveTimerLock()` (`src/lib/timer-mutex.ts`) with a MongoDB `ActiveTimerReservation` collection (`freelancerId @unique`) inside `prisma.$transaction`, touching `tx.contract.update` and `tx.user.update` as write locks.
37. **How does the Single-Device Billing Security feature identify a device without invasive fingerprinting?**
    - *Answer*: `src/lib/billing-device/client-crypto.ts` generates a non-extractable ECDSA P-256 key pair via Web Crypto API and stores the `CryptoKey` in browser IndexedDB (`workpulse_billing_security`). The server stores only the SPKI public key and verifies signatures over single-use 2-minute nonces (`BillingDeviceChallenge`).
38. **How does WorkPulse guarantee at most ONE active billing device per freelancer at the database level in MongoDB?**
    - *Answer*: `RegisteredBillingDevice.activeKey` has `@unique`. Active devices set `activeKey = freelancerId`; revoked devices set `activeKey = "revoked:" + oldDev.id`, preventing MongoDB duplicate-`null` index issues while enforcing uniqueness atomically during `replaceBillingDeviceAction`.
39. **How is the private key preserved if a user cancels or fails device replacement?**
    - *Answer*: `generateAndStorePendingReplacementKeyPair()` stores the candidate key under `pending_replacement_ecdsa_p256` and only calls `promotePendingReplacementKey()` to overwrite `primary_ecdsa_p256` after `replaceBillingDeviceAction` succeeds.
40. **How does `extractTrustedIpFromHeaders` (`src/lib/billing-device/ip.ts`) prevent `X-Forwarded-For` spoofing across Vercel and Render?**
    - *Answer*: It only trusts `x-vercel-forwarded-for` when `VERCEL=1`, `cf-connecting-ip` when `TRUSTED_PROXY_PLATFORM=cloudflare`, and otherwise selects the rightmost `TRUSTED_PROXY_HOPS` entry from `x-forwarded-for`, ignoring client-prepended leftmost IPs.
41. **Why is IP-change OTP bound to `verification.targetIp` in `verifyIpChangeOtpAction`?**
    - *Answer*: It prevents an OTP issued on Network A from being used to approve Network B if the client's IP shifts mid-flow, and it still requires **both** the OTP and a valid cryptographic signature from the registered device.
42. **How does WorkPulse prevent Razorpay payment double-settlement between client verification and async webhooks?**
    - *Answer*: `verifyPaymentSignatureAction` and `POST /api/webhooks/razorpay` both check `payment.status === PaymentStatus.SUCCESS` idempotently inside `prisma.$transaction` with a `tx.contract.update` write lock, backed by a partial unique index on `payments.razorpayPaymentId` (`ensurePaymentCollectionIndexes` in `src/lib/razorpay.ts`).
43. **Why does `contract.ts` use `lifecycleVersion` CAS (`updateMany` with `where: { id, lifecycleVersion }`)?**
    - *Answer*: To prevent lost updates when two concurrent requests try to transition the same contract or milestone simultaneously.
44. **What happens if `verifyBillingDeviceForWork` blocks an already-running hourly timer because the freelancer's IP changed?**
    - *Answer*: `startTimeTrackingAction`, `resumeTimeTrackingAction`, and `recordWorkSnapshotAction` are blocked, but `pauseTimeTrackingAction` and `stopTimeTrackingAction` remain accessible so the running session and accumulated hours are never lost or corrupted.
45. **What security vulnerabilities were uncovered by the read-only codebase audit?**
    - *Answer*: See `10_CODE_QUALITY_AND_IMPROVEMENTS.md` — notably: unauthenticated `/api/socket/broadcast` when `secret` is omitted (`socket-standalone.ts`), hardcoded Socket token secrets (`token.ts`), missing `payerId` check in `verifyPaymentSignatureAction` (`payment.ts`), caller-supplied `currentUserId` in `getContractReviewsData` (`review.ts`), and exposed internal `"use server"` helpers (`createNotificationSafe`, `matchJobAlertsForPublishedJob`).
46. **Why does `makeStore()` in `src/lib/store/store.ts` temporarily stub `Math.random` during SSR?**
    - *Answer*: With Next.js 16 `cacheComponents: true` / PPR, calling `Math.random` during SSR store setup triggers a Next.js prerender error; stubbing it deterministically during `configureStore()` avoids false-positive prerender failures.
47. **How does `ChatRoom.tsx` achieve reliability even if the Socket.IO server is temporarily unreachable?**
    - *Answer*: If a Socket.IO `message:send` ack does not arrive within 5 seconds, it falls back to `sendMessageAction` (HTTP Server Action) and runs a 2.5s polling reconcile loop while disconnected.
48. **Why does `src/lib/actions/message.ts` run `ensureSparseContractIndex` via `$runCommandRaw`?**
    - *Answer*: MongoDB unique indexes on nullable fields (`contractId`) reject multiple `null` documents unless the index is sparse/partial; `$runCommandRaw` inspects and repairs the index dynamically.
49. **What is the trade-off of storing `MilestoneSubmission` and `PortfolioProject` as MongoDB embedded composite types instead of separate collections?**
    - *Answer*: Single-document atomic reads/writes without joins, at the cost of MongoDB's 16MB document size limit (which becomes risky if `/api/milestones/upload` falls back to base64 `data:` URIs).
50. **How does `Notification` avoid duplicate alerts on retries or concurrent triggers?**
    - *Answer*: `createNotificationSafe()` accepts an `idempotencyKey` and checks `prisma.notification.findFirst({ where: { userId, idempotencyKey } })` before creating.

---

## Section 2: 25 Next.js Questions (Applied to WorkPulse)
1. **App Router vs Pages Router**: WorkPulse uses `src/app/` with `page.tsx` and `layout.tsx` (`RootLayout`).
2. **Server Components vs Client Components**: All 30 `page.tsx` files are Server Components; `"use client"` is pushed down to leaf interactive views (`JobsExplorer`, `ContractDetailsView`, `ChatRoom`).
3. **`cacheComponents: true` & `await connection()`**: Used in `next.config.ts` and dynamic pages (`src/app/jobs/page.tsx`, `NavbarServer.tsx`) to opt dynamic sections into request-time rendering.
4. **Dynamic Routes & Async `params`/`searchParams`**: `src/app/jobs/[id]/page.tsx` and `src/app/contracts/[id]/page.tsx` await `params: Promise<{ id: string }>`.
5. **Next.js 16 `proxy.ts` vs `middleware.ts`**: WorkPulse uses `src/proxy.ts` exporting `proxy` and `config.matcher` for edge/request route protection.
6. **Server Actions (`"use server"`)**: 19 modules under `src/lib/actions/` replace boilerplate REST endpoints for mutations; every exported function in a `"use server"` file is a public HTTP endpoint and must validate auth.
7. **Route Handlers (`route.ts`)**: Used in `src/app/api/` where HTTP semantics are needed (OAuth callbacks, `FormData` binary uploads, raw-body webhooks, binary image streaming, `303` cookie-clearing logout).
8. **`revalidatePath` vs `router.refresh()`**: Server Actions call `revalidatePath()` to purge server cache; Client Components call `router.refresh()` to re-fetch the current route's RSC payload.
9. **`<Suspense>` Streaming & Skeletons**: `RootLayout` wraps `NavbarServer` in `<Suspense fallback={<NavbarSkeleton />}>`; pages wrap async content instead of using `loading.tsx`.
10. **Error Boundaries (`error.tsx`)**: Client Components in `src/app/error.tsx`, `src/app/clients/error.tsx`, and `src/app/freelancers/error.tsx` catch runtime errors and expose `reset()`.
11. **`next/dynamic` with `{ ssr: false }`**: Used in `ContractDetailsView.tsx` (`FreelancerTimeTrackerWidget`, `ClientWorkDiaryView`) and `ClientProposalReview.tsx` for browser-only/heavy modals.
12. **`next/image` & `remotePatterns`**: Configured in `next.config.ts` for `lh3.googleusercontent.com`, `*.googleusercontent.com`, and `res.cloudinary.com`.
13. **`next/script` Strategy**: `RootLayout` loads Razorpay Checkout with `strategy="lazyOnload"`.
14. **Security Headers in `next.config.ts`**: Configures CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, and `Strict-Transport-Security`.
15. **`notFound()` & `redirect()`**: Used in Server Components (`src/app/jobs/[id]/page.tsx`, `src/app/profile/page.tsx`); note `redirect()` throws a `NEXT_REDIRECT` error internally, which is why `src/lib/session.ts` re-throws `NEXT_*` digest errors.
16. **Cookies in Server Actions vs Route Handlers**: `cookies()` from `next/headers` is used in `src/lib/actions/auth.ts`; `NextResponse.redirect` sets `Set-Cookie` headers directly in `/api/auth/logout`.
17. **Turbopack Configuration**: `next.config.ts` configures `turbopack.rules` for `@tailwindcss/turbopack`.
18. **`Cache-Control` Headers**: `/api/jobs` uses `no-store`; `/api/jobs/filters` uses `public, s-maxage=60, stale-while-revalidate=120`; `/api/contracts/[id]/screenshots/[screenshotId]` uses `private, max-age=86400, no-transform`.
19. **Why `Navbar.tsx` uses a hidden `<form method="POST" action="/api/auth/logout">`**: Guarantees a single full-page HTTP roundtrip that clears cookies and flushes the Next.js Router Cache.
20. **Handling `searchParams` in Client vs Server**: `JobsExplorer.tsx` reads `useSearchParams()` and updates URL via `router.push`, whereas `FreelancerDiscoveryView.tsx` uses `window.history.pushState` + `popstate` + Server Actions.
21. **Why `useTransition` is used around Server Actions**: Keeps UI responsive (`isPending`) during async mutations (`PostJobForm`, `FreelancerTimeTrackerWidget`, `BillingDeviceSecuritySection`).
22. **Client-Side Session Sync**: `Navbar.tsx` fetches `/api/auth/session` with `{ cache: "no-store" }` to keep Redux `authSlice` synchronized.
23. **Standalone Socket.IO vs Next.js Serverless**: Next.js serverless routes cannot hold long-lived WebSocket connections, so Socket.IO runs in `src/server/socket-standalone.ts`.
24. **Font Optimization**: `src/app/layout.tsx` loads `Geist` and `Geist_Mono` via `next/font/google`.
25. **Why `src/lib/prisma.ts` uses `globalThis`**: Prevents Next.js dev HMR from creating new `PrismaClient` instances on every file save.

---

## Section 3: 25 MongoDB & Prisma Questions (Applied to WorkPulse)
1. **ObjectId Mapping**: `@id @default(auto()) @map("_id") @db.ObjectId` across all 25 models.
2. **Embedded Documents (`type`) vs Referenced Collections (`model`)**: `PortfolioProject`, `EmploymentHistory`, `MilestoneSubmission`, and `NegotiationRound` are embedded; `Proposal`, `Contract`, `Message`, and `TimeEntry` are separate collections.
3. **16MB Document Size Limit**: Risked if embedded `MilestoneSubmissionAttachment.fileUrl` stores base64 fallback data URIs.
4. **Unique Constraints on Nullable Fields**: MongoDB indexes `null` as a value; WorkPulse works around this using `activeKey` (`"revoked:<id>"`) on `RegisteredBillingDevice` and `ensureSparseContractIndex` on `Conversation`.
5. **Partial Unique Index**: Created via `$runCommandRaw` (`createIndexes`) for `payments.razorpayPaymentId` in `src/lib/razorpay.ts`.
6. **Multi-Document Transactions (`$transaction`)**: Requires a MongoDB replica set; used in `contract.ts`, `payment.ts`, `proposal.ts`, `time-tracker.ts`, `billing-device.ts`, and `auth-recovery.ts`.
7. **Write Locks in MongoDB Transactions**: `tx.contract.update` and `tx.user.update` force document-level write conflicts (`P2034`) to serialize concurrent transactions.
8. **Optimistic Concurrency (CAS)**: `Contract.lifecycleVersion` and `ContractMilestone.lifecycleVersion` checked via `updateMany`.
9. **Compound Indexes**: `[status, createdAt]` on `Job`, `[conversationId, createdAt]` on `Message`, `[userId, read, createdAt]` on `Notification`.
10. **Unique Composite Keys**: `@@unique([jobId, freelancerId])` on `Proposal` and `InterviewInvitation`, `@@unique([userId, jobId])` on `SavedJob`, `@@unique([contractId, reviewerId])` on `Review`.
11. **Cascade vs Restrict Deletes**: `Contract -> TimeEntry` and `Contract -> Payment` use `onDelete: Restrict` to protect financial records; `TimeEntry -> TimeScreenshot` uses `onDelete: Cascade`.
12. **Prisma `groupBy` & `aggregate`**: Used in `client-discovery.ts` (`job.groupBy`), `freelancer-discovery.ts` (`review.groupBy`), and `review.ts` (`review.aggregate`).
13. **Pagination**: Offset pagination (`skip` / `take`) in `getJobs`, `searchFreelancersAction`, `searchClientsAction`, and `getFreelancerPaymentsAction`; cursor-like `lt` pagination in `getMessagesAction`.
14. **MongoDB `isSet: false` vs `null`**: Missing fields vs explicit `null` behave differently in MongoDB queries (`getJobs` checks both `{ expiresAt: null }` and `{ expiresAt: { isSet: false } }`).
15. **Atomic Counters**: `{ increment: 1 }` on `User.sessionVersion`, `Job.proposalsCount`, and `BillingDeviceVerification.attempts`.
16. **Atomic Single-Use Consumption**: `updateMany` with `where: { usedAt: null, expiresAt: { gt: now } }` in `consumeAndVerifyBillingChallenge` and `verifyIpChangeOtpAction`.
17. **Singleton `PrismaClient`**: Cached on `globalThis` in `src/lib/prisma.ts`.
18. **`P2002` & `P2034` Error Codes**: Handled in `startTimeTrackingAction` (`P2002` unique violation, `P2034` write conflict) and `replaceBillingDeviceAction`.
19. **N+1 Query Pitfalls**: Observed in `getConversationsAction` (`consolidateConversationsForUser`) and `updateProposalStatusAction` (sequential `createNotificationSafe` loop).
20. **In-Memory vs DB Sorting**: `searchFreelancersAction` (`rating`) and `searchClientsAction` (`jobs_desc`) sort only the fetched page in JS rather than globally in MongoDB.
21. **ObjectId Format Validation**: `/^[0-9a-fA-F]{24}$/` prevents Prisma `P2023` errors on invalid IDs.
22. **Upserts**: Used in `saveJobAction` (`savedJob.upsert`) and `seed-dev.ts` (`user.upsert`).
23. **`select` vs `include`**: `getActiveTimeEntryAction` uses narrow `select`; `getJobs()` omits `select` and fetches full `Job` documents.
24. **Raw Commands (`$runCommandRaw`)**: Used for index management (`razorpay.ts`, `message.ts`) and backfilling (`seed-dev.ts`).
25. **Schema Validation (`npx prisma validate`)**: Validates relations, composite types, and indexes prior to `prisma generate` and `prisma db push`.

---

## Section 4: 25 Backend / API Questions (Applied to WorkPulse)
1. **Server Actions vs Route Handlers**: Why WorkPulse mixes both (RPC convenience + `revalidatePath` vs webhooks/multipart/binary streams).
2. **`"use server"` Exposure Rule**: Any exported function in a `"use server"` file is publicly invocable — why exporting `createNotificationSafe` and `matchJobAlertsForPublishedJob` without auth is a risk.
3. **Stateless JWT vs Revocation**: How `sessionVersion` bridges stateless JWT performance with instant revocation.
4. **HMAC Webhook Verification**: Using raw body (`request.text()`) and `crypto.timingSafeEqual` in `POST /api/webhooks/razorpay`.
5. **Idempotent Webhooks**: Returning `200` when `payment.status === SUCCESS` prevents duplicate settlement and Razorpay retries.
6. **Subunit Currency Math**: Storing `amountSubunits = Math.round(amount * 100)` avoids floating-point rounding drift.
7. **Rate Limiting Architecture**: Sliding-window sorted sets in Upstash Redis vs per-instance `Map` fallback (`src/lib/rate-limit.ts`).
8. **Timing-Safe Comparisons**: `crypto.timingSafeEqual` in `razorpay.ts` and `socket/token.ts`.
9. **Challenge-Response Auth**: Single-use 2-minute ECDSA P-256 nonces in `crypto-server.ts` prevent replay attacks.
10. **Trusted Proxy IP Extraction**: Why leftmost `X-Forwarded-For` is unsafe and why `VERCEL=1` / `TRUSTED_PROXY_HOPS` gating is required (`ip.ts`).
11. **OTP Security Best Practices**: `crypto.randomInt`, SHA-256 hashing at rest, short TTL (5–10m), max attempts (5), cooldown (60s), and generic anti-enumeration messages.
12. **Password Hashing**: `bcryptjs` with cost factor 12 in `auth.ts` / `auth-recovery.ts`.
13. **Multipart File Upload Validation**: MIME type & size checks in `/api/milestones/upload` and `/api/profile/upload-image` (and why magic-byte checks are safer).
14. **Authenticated Binary Streaming**: Streaming private screenshots through `/api/contracts/[id]/screenshots/[screenshotId]` with `Cache-Control: private`.
15. **HTTP Status Codes**: Proper use of `200`, `303` (logout redirect), `400` (ZodError/ObjectId), `401` (unauthenticated), `403` (forbidden), `404` (not found), `500` (server/config failure).
16. **AbortController Timeouts**: 5-second timeouts on Resend email API (`email.ts`), Socket HTTP broadcast (`broadcast.ts`), and Upstash Redis.
17. **Socket.IO Authentication**: `io.use()` middleware verifying signed handshake tokens before joining `user:<id>` rooms.
18. **Socket.IO Room Authorization**: `conversation:join` verifies DB membership; `contract:join` currently lacks membership check (audit finding).
19. **Fallback Delivery Patterns**: Socket.IO `message:send` falls back to `sendMessageAction` after 5s; `NotificationBell` polls when socket is disconnected.
20. **Anti-Enumeration Design**: `requestPasswordResetAction` returns identical responses whether or not an email exists (unlike `getUserVerificationStateAction`).
21. **Cross-Account Session Guards**: `sendEmailVerificationOtpAction` and `verifyEmailOtpAction` reject mismatched logged-in sessions.
22. **Duplicate Request Protection**: 10-minute duplicate job guard (`createJobAction`) and 10-second duplicate message guard (`sendMessageAction` & `socket-handler.ts`).
23. **Non-Blocking Side Effects**: `verifyBillingDeviceForWork` updates `lastSeenAt` with `.catch(() => {})`; `createJobAction` fires job alert matching asynchronously.
24. **Internal Error Masking**: Returning generic messages to clients while logging sanitized `error.message` on the server.
25. **Single-Instance vs Multi-Instance Constraints**: In-memory `activeTimerLocks`, `userSocketsMap`, `screenshotStorageStore`, and `cachedJobFilterFacets` do not share state across multiple Node instances.

---

## Section 5: 25 JavaScript / TypeScript Questions (Applied to WorkPulse)
1. **TypeScript `strict: true`**: Enabled in `tsconfig.json`; prevents implicit `any` and null dereferences.
2. **Module Augmentation (`declare module`)**: Used in `src/types/next-auth.d.ts` to extend `Session`, `User`, and `JWT`.
3. **`as const` Objects vs Enums**: `Role` in `src/types/index.ts` uses `as const` to share runtime values and union types (`"CLIENT" | "FREELANCER"`).
4. **Discriminated Unions**: `VerifiedUserActionResult` (`{ success: true; user } | { success: false; error; code }`) enables exhaustive narrowing in Server Actions.
5. **Zod `safeParse` & `z.infer`**: Runtime validation paired with compile-time inferred types (`src/lib/validations/*.ts`).
6. **`Promise.all` Concurrency**: Used in `getBillingDeviceStatusAction`, `getJobs`, and `ClientDashboardView` data loading to avoid sequential waterfalls.
7. **`Promise.race` Timeouts**: Used in `auth.ts` and `auth-recovery.ts` (9-second race on OTP email delivery).
8. **`try / catch / finally`**: Used in `client-crypto.ts` (`db.close()` in `finally`) and `FreelancerTimeTrackerWidget.tsx` (`isCapturingRef.current = false`).
9. **Closures & `useRef` for Latest State**: `descriptionRef` and `onSessionUpdatedRef` in `FreelancerTimeTrackerWidget.tsx` avoid stale closures inside `setInterval`.
10. **Web Crypto API (`SubtleCrypto`)**: Generating non-extractable `CryptoKey`s (`extractable: false`) and signing/verifying ECDSA P-256 payloads across browser (`window.crypto.subtle`) and Node (`crypto.webcrypto.subtle`).
11. **IndexedDB Promise Wrapping**: Wrapping `IDBRequest` `onsuccess`/`onerror` callbacks into `async/await` helpers (`openKeyDatabase`, `readKeyRecord`).
12. **`TextEncoder` & `Buffer` / Base64 Conversion**: Encoding `${nonce}:${purpose}:${freelancerId}` into UTF-8 `Uint8Array` for cryptographic signing.
13. **`Map` & `Set` Data Structures**: Used for `userSocketsMap` (`Map<string, Set<string>>`), `dailyMap` grouping, and `memoryStore` rate buckets.
14. **Optional Chaining (`?.`) & Nullish Coalescing (`??`)**: Used extensively across Prisma queries and DTO mapping.
15. **`Object.freeze` / Immutability**: Redux Toolkit uses Immer internally so reducer updates in `notificationsSlice` and `messagingSlice` remain immutable.
16. **Regular Expressions**: `OBJECT_ID_REGEX` (`/^[0-9a-fA-F]{24}$/`), OTP regex (`/^\d{6}$/`), and IPv6 hex parsing in `ip.ts`.
17. **Event Loop & `unref()`**: `gcInterval.unref()` in `src/lib/rate-limit.ts` ensures the cleanup timer doesn't prevent Node process shutdown.
18. **`AbortController`**: Cancels hanging `fetch` calls to Resend, Upstash, and the Socket broadcast server.
19. **`Array.reduce` & Floating-Point Precision**: `Number(((durationSeconds / 3600) * hourlyRate).toFixed(2))` rounds currency values to 2 decimal places.
20. **`URL` Parsing Security**: `new URL(trimmed, "http://localhost")` in `sanitizeRedirectPath` catches protocol/host-relative open-redirect tricks.
21. **Dynamic Imports (`await import(...)`)**: Used in `src/app/api/jobs/[id]/route.ts` and `next/dynamic` on the frontend.
22. **React `useTransition` vs `useState`**: Separates non-blocking transition pending flags from synchronous UI state.
23. **React `useSyncExternalStore`**: Used in `Navbar.tsx` to subscribe to browser `hashchange` / `popstate` safely during SSR hydration.
24. **BroadcastChannel & CustomEvent APIs**: Browser cross-tab communication in `src/lib/events/job-events.ts`.
25. **Type Guards (`(p): p is NormalizedClientIp => p !== null`)**: Narrows filtered arrays in `extractTrustedIpFromHeaders` (`src/lib/billing-device/ip.ts`).
