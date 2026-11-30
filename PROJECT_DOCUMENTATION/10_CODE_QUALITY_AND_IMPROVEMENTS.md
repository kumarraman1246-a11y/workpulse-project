# Code Quality, Security & Production Readiness Audit

*(Read-only engineering audit of verified codebase findings. No source code was modified during this documentation pass.)*

---

## 1. Critical Findings

1. **Unauthenticated Socket.IO Broadcast Endpoint (`src/server/socket-standalone.ts`, lines 93–103)**
   - **Issue**: `isAuthorizedSecret` includes `!secret`, meaning any HTTP `POST /api/socket/broadcast` request that omits `secret` (or sends an empty string, or uses the two hardcoded fallback secrets) is accepted. Any external attacker can inject fake `notification:new`, `contract:updated`, or `message:new` events to any connected user.
   - **Recommended Fix**: Require a non-empty `SOCKET_BROADCAST_SECRET` (or `AUTH_SECRET`) configured from env in production, reject missing/empty `secret` with `401`, and remove hardcoded fallback secrets.

2. **Hardcoded Socket Token Verification Secrets Active in Production (`src/lib/socket/token.ts`, lines 16–25)**
   - **Issue**: `CANDIDATE_SECRETS` permanently includes two hardcoded strings (`"kSm1x2Ul3j8r1x01Q28I792MTFOYR/eydH4d9jLdDF8="` and `"workpulse-marketplace-local-development-secret-key-32chars"`) even when `NODE_ENV === "production"`. Anyone reading those values can forge valid Socket.IO tokens for any `userId` and `role`.
   - **Recommended Fix**: In production, verify only against `process.env.AUTH_SECRET` / `process.env.NEXTAUTH_SECRET` (and fail closed if unset).

---

## 2. High Severity Findings

3. **Broken Authorization in `verifyPaymentSignatureAction` (`src/lib/actions/payment.ts`, lines 510–547)**
   - **Issue**: Checks `getCurrentUser()` but never verifies `payment.payerId === user.id`. Any authenticated user who knows a `razorpayOrderId` can submit an invalid signature and mark another client's `PENDING` payment as `FAILED`.
   - **Recommended Fix**: Enforce `if (payment.payerId !== user.id) return { success: false, error: "Unauthorized" }`.

4. **Caller-Controlled `currentUserId` in Server Action (`src/lib/actions/review.ts`, `getContractReviewsData`)**
   - **Issue**: `getContractReviewsData(contractId, currentUserId)` is exported from a `"use server"` file and trusts a caller-supplied `currentUserId` instead of `getCurrentUser()`. Any client can pass another user's ID to read private contract review details.
   - **Recommended Fix**: Derive `user` inside `getContractReviewsData` via `getCurrentUser()`.

5. **Unauthenticated `"use server"` Helper Exports (`src/lib/actions/notification.ts`, `src/lib/actions/saved-search.ts`)**
   - **Issue**: `createNotificationSafe` and `matchJobAlertsForPublishedJob` are exported from `"use server"` modules without auth checks, making them callable as public RPC endpoints to inject arbitrary notifications.
   - **Recommended Fix**: Move internal helpers to non-`"use server"` modules (e.g. `src/lib/notifications-internal.ts`).

6. **Unauthorized Room Join in Socket.IO (`src/server/socket-handler.ts`, lines 154–158)**
   - **Issue**: `contract:join` joins `contract:${contractId}` without validating `OBJECT_ID_REGEX` or checking `Contract` membership in MongoDB, allowing any authenticated socket user to subscribe to `contract:updated` broadcasts for any contract.
   - **Recommended Fix**: Validate `contractId` and verify `clientId === userId || freelancerId === userId` before `socket.join(...)`.

7. **Login Rate-Limit Bypass (`src/lib/actions/auth.ts`, lines 399–457)**
   - **Issue**: `loginUser` queries MongoDB and runs `bcrypt.compare` *before* calling `checkRateLimit`, and returns early on invalid passwords before `checkRateLimit` executes—allowing unlimited brute-force and CPU DoS attempts.
   - **Recommended Fix**: Enforce `checkRateLimit` immediately after `LoginSchema.safeParse` before querying the DB or hashing.

8. **Unauthenticated Email Enumeration & Maintenance RPCs (`src/lib/actions/auth-recovery.ts`)**
   - **Issue**: `getUserVerificationStateAction` exposes `{ exists, verified, role }` for any email without auth/rate-limiting; `cleanupExpiredTokensAction` is publicly callable without auth/cron secret.
   - **Recommended Fix**: Restrict `getUserVerificationStateAction` to authenticated sessions or remove it; protect token cleanup behind a cron route with a bearer secret.

---

## 3. Medium Severity Findings

9. **Incomplete S3/R2 Storage & Serverless Memory-Only Cache (`src/lib/storage.ts`, lines 172–265)**
   - **Issue**: `processScreenshotStorage` and `getScreenshotImage` have no real S3/R2 SDK implementation (they only use an in-memory `Map`), and `cloudinaryAssetMap` is process-local with no TTL eviction.
   - **Recommended Fix**: Implement `@aws-sdk/client-s3` for S3/R2 or store `publicId`/`format` in `TimeScreenshot` rather than in memory.

10. **Base64 `data:` URI Fallback Bloating JWT Cookies & MongoDB Docs (`src/app/api/profile/upload-image/route.ts`, `src/app/api/milestones/upload/route.ts`)**
    - **Issue**: If Cloudinary fails, multi-MB base64 strings are written to `User.image` (copied into the NextAuth JWT cookie by `src/lib/auth.ts:239`, risking cookie overflow) or into `ContractMilestone.submissions` (risking MongoDB's 16MB document limit).
    - **Recommended Fix**: Return an error when object storage is unavailable in production instead of storing multi-MB base64 data URIs.

11. **Broken State Transition for Shortlisted/Under-Review Proposals (`src/lib/actions/proposal.ts`, lines 388–519)**
    - **Issue**: `updateProposalStatusAction` allows transitioning proposals to `UNDER_REVIEW` / `SHORTLISTED`, but `ACCEPTED` requires `freshProposal.status === "PENDING"`, blocking hiring of shortlisted candidates.
    - **Recommended Fix**: Allow `PENDING`, `UNDER_REVIEW`, and `SHORTLISTED` in both the acceptance guard and competing-proposal rejection.

12. **In-Memory Timer Mutex Leak on `P2034` WriteConflict (`src/lib/actions/time-tracker.ts`, lines 237–258)**
    - **Issue**: If `startTimeTrackingAction` acquires `acquireActiveTimerLock` and the `$transaction` throws `P2034`, `isConflict` skips `releaseActiveTimerLock`, locking the freelancer in memory until server restart.
    - **Recommended Fix**: Always call `releaseActiveTimerLock(user.id)` in the `catch` block when the transaction fails before creating a session.

13. **Counter-Offer Acceptance Omits Milestones & Lacks Tx Status Guard (`src/lib/actions/hiring-offer.ts`)**
    - **Issue**: `respondToCounterOfferAction` (`ACCEPT`) does not create `offer.milestones` on the new `Contract` and does not re-check `offer.status === "COUNTERED"` inside `$transaction`. Also `respondToHiringOfferAction` creates milestones with `PENDING` status (rejected by `submitMilestoneAction`).

14. **Wrong-Thread Fallback & Heavy Write-on-Read (`src/lib/actions/message.ts`)**
    - **Issue**: `getMessagesAction` falls back to the user's latest conversation when `conversationId` is missing instead of returning not found; `getConversationsAction` runs N+1 consolidation/auto-heal writes on every read.

15. **Missing Transaction Lock on `requestMilestoneChangesAction` (`src/lib/actions/contract.ts`)**
    - **Issue**: Updates `contractMilestone` outside `$transaction` without a parent `contract.update` lock; also `submitMilestoneAction` uses `MilestoneActionSchema` instead of `SubmitMilestoneDeliverableSchema`.

16. **Missing `updateProfilePhotoAction` URL Validation (`src/lib/actions/profile.ts`)**
    - **Issue**: Accepts any non-empty string without `isSafeHttpUrl` validation.

17. **Global Pagination Sorting Mismatch (`src/lib/actions/client-discovery.ts`, `src/lib/actions/freelancer-discovery.ts`)**
    - **Issue**: Default sorts (`jobs_desc`, `rating`) paginate in Prisma by `createdAt: "desc"` and sort only the current page in memory.

---

## 4. Low & Informational Findings

- **CSRF on Logout (`src/app/api/auth/logout/route.ts`)**: `POST /api/auth/logout` lacks CSRF verification.
- **Permissive Socket.IO & HTTP CORS (`src/server/socket-standalone.ts`)**: Reflects arbitrary `Origin` with credentials on HTTP and allows any `*.vercel.app` / `*onrender.com*` origin.
- **Missing ObjectId Validation**: `/api/contracts/[id]/screenshots/[screenshotId]`, `getContractPaymentHistoryAction`, and `UpdateJobStatusSchema.jobId` do not validate 24-char hex ObjectId format.
- **Per-Request DB Query in `jwt` Callback (`src/lib/auth.ts`)**: Queries `User` on every token evaluation (provides instant `sessionVersion` revocation at the cost of 1 DB read per request).
- **Unused Code / Schemas**: `SubmitMilestoneDeliverableSchema` (`validations/contract.ts`), `NegotiateProposalSchema` (`validations/proposal.ts`), `uiSlice` (`lib/store/slices/uiSlice.ts`), filter fields in `jobsSlice`, and unreachable lines 270–277 in `actions/auth.ts`.
- **HTML Interpolation in Email (`src/lib/email.ts`)**: `recipientName` is interpolated into HTML email templates without HTML-escaping.
- **Multi-Instance Scaling Limits**: `activeTimerLocks` (`timer-mutex.ts`), `userSocketsMap` (`socket-handler.ts`), `cachedJobFilterFacets` (`jobs.ts`), and `cachedFreelancers` (`dashboard/client/page.tsx`) are process-local.
- **Live Test Gap**: Core actions have 84+ unit/integration tests under mocked/test environments, while live browser IndexedDB refresh and live Vercel/Render header verification remain manual deployment checks.
