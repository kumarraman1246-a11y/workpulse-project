# Function Reference

## 1. Authentication & Session Functions

### `src/lib/session.ts`
- `getCurrentUser(): Promise<SessionUser | null>` (async): Calls Auth.js `auth()`; normalizes `role`, `roleSelected`, `sessionVersion`, and re-throws Next.js internal dynamic/prerendering errors.
- `requireUser(redirectTo?, requireRoleSelected = false): Promise<SessionUser>` (async): Enforces login (redirects to `/login`) and optional onboarding (`/onboarding/role`).
- `requireRole(allowed: Role | Role[], redirectTo?): Promise<SessionUser>` (async): Enforces `roleSelected` and role membership; redirects mismatched roles to their dashboard.
- `requireVerifiedUser(allowed?, redirectTo?): Promise<SessionUser>` (async): Queries live `prisma.user.findUnique({ select: { emailVerified } })` and redirects unverified users to `/verify-email?required=true`.
- `verifyUserForAction(allowed?, customRoleError?, options?): Promise<VerifiedUserActionResult>` (async, alias `requireVerifiedUserAction`): Non-redirecting Server Action guard returning `{ success: false, code: "UNAUTHENTICATED" | "UNAUTHORIZED_ROLE" | "EMAIL_NOT_VERIFIED", error }` or `{ success: true, user }`.

### `src/lib/actions/auth.ts` & `src/lib/actions/auth-recovery.ts`
- `clearAllAuthCookies(): Promise<void>` (async): Expires 13 canonical + matching request auth cookies.
- `registerUser(input: unknown)` (async): Validates `SignupSchema`, IP rate-limits, hashes password (`bcrypt` cost 12), creates `User`, stores SHA-256 OTP hash, emails OTP.
- `selectRoleAction(input: unknown)` (async): Updates `User.role` and `roleSelected: true` once for OAuth users.
- `loginUser(input: unknown)` (async): Validates `LoginSchema`, checks password, calls `signIn("credentials", { redirect: false })`.
- `loginWithGoogleAction(redirectTo?)` (async): Sanitizes `redirectTo` and triggers `signIn("google")`.
- `logoutUser()` (async): Increments `User.sessionVersion`, clears cookies, revalidates `"/"`.
- `requestPasswordResetAction`, `resetPasswordAction`, `verifyEmailAction`, `resendVerificationEmailAction`, `sendEmailVerificationOtpAction`, `verifyEmailOtpAction`, `changePasswordAction`, `cleanupExpiredTokensAction`, `getUserVerificationStateAction` (all async).

---

## 2. Core Infrastructure Functions

- `src/lib/rate-limit.ts`:
  - `getClientIp(): Promise<string>` (async): Reads `x-forwarded-for` / `x-real-ip` from `next/headers`.
  - `checkRateLimit(key: string, options: { limit, windowMs }): Promise<RateLimitResult>` (async): Sliding-window rate limit via Upstash Redis REST `/pipeline` with in-memory fallback.
- `src/lib/email.ts`:
  - `getEmailProviderStatus()`, `getAppBaseUrl()`, `sendEmail(opts)`, `sendPasswordResetEmail(...)`, `sendVerificationEmail(...)`, `sendEmailVerificationOtp(...)`.
- `src/lib/razorpay.ts`:
  - `getRazorpayCredentials()`, `getRazorpayPublicConfig()`, `getRazorpayClient(): Razorpay`, `ensurePaymentCollectionIndexes(): Promise<void>`, `handlePaymentGatewayError(error, context)`, `verifyRazorpaySignature(...)`, `verifyRazorpayWebhookSignature(...)`.
- `src/lib/storage.ts`:
  - `getStorageConfig()`, `isStorageConfigured()`, `processScreenshotStorage(contractId, timeEntryId, screenshotId, imageDataUrl)`, `getScreenshotImage(screenshotIdOrKey)`, `clearScreenshotStoreForTesting()`.
- `src/lib/timer-mutex.ts`:
  - `acquireActiveTimerLock(freelancerId, contractId): boolean`, `releaseActiveTimerLock(freelancerId): void`, `acquireDatabaseTimerReservation(tx, freelancerId, contractId)`, `linkTimeEntryToReservation(tx, freelancerId, timeEntryId)`, `releaseDatabaseTimerReservation(prismaClient, freelancerId)`.
- `src/lib/jobs.ts`:
  - `invalidateJobFilterCache(): void`, `getJobFilterOptions(): Promise<JobFilterFacets>`, `matchesCategoryGroup(jobCategory, groupId)`, `getDynamicCategories(): Promise<Category[]>`, `getJobs(rawParams)`, `isValidObjectId(id): boolean`, `getJobById(id)`.

---

## 3. Single-Device Billing Security Functions

- `src/lib/billing-device/ip.ts`:
  - `normalizeIpAddress(raw): NormalizedClientIp | null`: Unwraps `::ffff:` IPv4-mapped IPv6 and canonicalizes IPv6 to 8-group lowercase form.
  - `extractTrustedIpFromHeaders(headerGetter): NormalizedClientIp`: Platform-gated header extraction (`VERCEL=1` -> `x-vercel-forwarded-for`, `cloudflare` -> `cf-connecting-ip`, else rightmost `TRUSTED_PROXY_HOPS` in `x-forwarded-for`).
  - `getTrustedClientIp(): Promise<NormalizedClientIp>`, `maskIpAddress(ip): string`.
- `src/lib/billing-device/crypto-server.ts`:
  - `computePublicKeyFingerprint`, `validateEcdsaPublicKey`, `verifyChallengeSignature`, `createBillingChallenge`, `consumeAndVerifyBillingChallenge`.
- `src/lib/billing-device/client-crypto.ts`:
  - `isDeviceCryptoSupported()`, `getExistingDeviceKeyInfo()`, `generateAndStoreDeviceKeyPair()`, `generateAndStorePendingReplacementKeyPair()`, `promotePendingReplacementKey()`, `clearPendingReplacementKey()`, `signBillingChallenge(...)`, `signWithPendingReplacementKey(...)`, `getFriendlyDeviceLabel()`.
- `src/lib/billing-device/enforce.ts`:
  - `recordBillingAuditLog(...)`, `verifyBillingDeviceForWork({ freelancerId, nonce, signature })`.
- `src/lib/actions/billing-device.ts`:
  - `getBillingDeviceStatusAction()`, `issueBillingChallengeAction(purpose)`, `registerBillingDeviceAction(input)`, `requestBillingVerificationOtpAction(input)`, `verifyIpChangeOtpAction(input)`, `replaceBillingDeviceAction(input)`.

---

## 4. Marketplace, Contract, Time Tracking, Payment & Messaging Actions

- **Jobs & Discovery**: `createJobAction`, `updateJobAction`, `updateJobStatusAction` (`src/lib/actions/job.ts`); `getRecommendedJobsAction` (`job-recommendations.ts`); `searchFreelancersAction` (`freelancer-discovery.ts`); `searchClientsAction` (`client-discovery.ts`); `saveJobAction`, `unsaveJobAction`, `toggleSaveJobAction`, `getSavedJobIdsAction` (`savedJob.ts`); `saveJobSearchAction`, `getMySavedSearchesAction`, `updateSavedSearchAction`, `deleteSavedSearchAction`, `matchJobAlertsForPublishedJob` (`saved-search.ts`).
- **Proposals, Invitations & Offers**: `submitProposalAction`, `updateProposalStatusAction`, `getFreelancerProposalForJob`, `getJobProposalsForReview`, `getFreelancerProposals`, `negotiateProposalRateAction`, `withdrawProposalAction` (`proposal.ts`); `sendInterviewInvitationAction`, `respondToInvitationAction`, `withdrawInterviewInvitationAction`, `getMyInvitationsAction` (`invitation.ts`); `createDirectHiringOfferAction`, `respondToHiringOfferAction`, `respondToCounterOfferAction`, `getHiringOffersForUserAction` (`hiring-offer.ts`).
- **Contracts & Time Tracking**: `createMilestoneAction`, `submitMilestoneAction`, `approveMilestoneAction`, `requestMilestoneChangesAction`, `updateContractStatusAction`, `deleteContractAction`, `getContractDetailsAction` (`contract.ts`); `startTimeTrackingAction`, `pauseTimeTrackingAction`, `resumeTimeTrackingAction`, `stopTimeTrackingAction`, `recordWorkSnapshotAction`, `getActiveTimeEntryAction`, `getContractWorkDiaryAction`, `submitTimeEntriesAction`, `approveTimeEntriesAction`, `disputeTimeEntriesAction` (`time-tracker.ts`).
- **Payments, Messaging, Notifications, Profile & Reviews**: `createMilestonePaymentOrderAction`, `createTimesheetPaymentOrderAction`, `verifyPaymentSignatureAction`, `getContractPaymentHistoryAction`, `getFreelancerPaymentsAction` (`payment.ts`); `getOrCreateConversationForContractAction`, `getOrCreatePreHireConversationAction`, `getOrCreateDirectConversationAction`, `getConversationsAction`, `getMessagesAction`, `markConversationAsReadAction`, `getUnreadMessagesCountAction`, `sendMessageAction` (`message.ts`); `getNotificationsAction`, `markNotificationReadAction`, `createNotificationSafe` (`notification.ts`); `updateFreelancerProfileAction`, `updateClientProfileAction`, `getFreelancerPublicProfile`, `getClientPublicProfile`, `updateProfilePhotoAction`, `removeProfilePhotoAction` (`profile.ts`); `submitReviewAction`, `updateReviewAction`, `getContractReviewsData`, `getUserReviewsSummary` (`review.ts`).

---

## 5. Line-by-Line Walkthrough of Critical Functions

### A. `verifyBillingDeviceForWork` (`src/lib/billing-device/enforce.ts`)
1. Extracts trusted normalized IP via `await getTrustedClientIp()`.
2. Queries `prisma.registeredBillingDevice.findFirst` for `freelancerId` with `status: ACTIVE`. If none exists, logs `BILLING_START_REJECTED` and returns `{ ok: false, code: "DEVICE_NOT_REGISTERED" }`.
3. Checks `params.nonce` and `params.signature` are present; if missing, logs `UNRECOGNIZED_DEVICE_ATTEMPT` and returns `UNRECOGNIZED_DEVICE`.
4. Calls `consumeAndVerifyBillingChallenge()` (`crypto-server.ts`), which atomically marks the single-use `BillingDeviceChallenge` row (`usedAt: null`, `expiresAt > now`) via `updateMany` and verifies the ECDSA P-256 SHA-256 signature against `activeDevice.publicKey`.
5. Normalizes `activeDevice.registeredIp` and compares `normalizedStored.ip === trustedIp.ip`. If different, logs `IP_CHANGED` + `BILLING_START_REJECTED` and returns `IP_VERIFICATION_REQUIRED`.
6. Updates `lastSeenAt` non-blockingly and returns `{ ok: true, deviceId, currentIp, ipFamily }`.

### B. `startTimeTrackingAction` (`src/lib/actions/time-tracker.ts`)
1. Authorizes caller via `verifyUserForAction("FREELANCER")` and parses `StartTimeTrackingSchema`.
2. Enforces `verifyBillingDeviceForWork()` with `deviceNonce` and `deviceSignature`.
3. Fetches `Contract` and verifies ownership, `PaymentType.HOURLY`, `ContractStatus.ACTIVE`, and `hourlyRate > 0`.
4. Acquires in-memory `acquireActiveTimerLock(user.id, contract.id)`.
5. Runs `prisma.$transaction`: touches `contract.updatedAt` and `user.updatedAt` for MongoDB write locking, calls `acquireDatabaseTimerReservation()`, creates `TimeEntry` (`RECORDING`, `durationSeconds: 0`), and links `timeEntryId` to `ActiveTimerReservation`.
6. Revalidates contract and dashboard paths; on error, handles `P2002`/`P2034` conflicts or rolls back locks.
