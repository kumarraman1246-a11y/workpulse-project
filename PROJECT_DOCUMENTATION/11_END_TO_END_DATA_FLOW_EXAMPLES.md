# End-to-End Data Flow Examples

Every flow below traces actual files, functions, database models, and UI updates in WorkPulse.

---

## 1. User Signup & Email OTP Verification
1. User submits the form in `src/components/auth/SignupForm.tsx`.
2. `handleSubmit` invokes `registerUser()` in `src/lib/actions/auth.ts`.
3. `registerUser` clears stale cookies (`clearAllAuthCookies`), validates `SignupSchema` (`src/lib/validations/auth.ts`), checks `checkRateLimit("signup:<ip>")` (`src/lib/rate-limit.ts`), hashes password with `bcryptjs` (cost 12), creates `User` (`roleSelected: true`), stores a SHA-256 hashed 6-digit OTP in `EmailVerificationToken` (10m expiry), and emails it via `sendEmailVerificationOtp()` (`src/lib/email.ts`).
4. User is routed to `/verify-email` (`src/components/auth/VerifyEmailView.tsx`) and enters the 6-digit code.
5. `verifyEmailOtpAction()` (`src/lib/actions/auth-recovery.ts`) validates `VerifyEmailOtpSchema`, checks rate limits, verifies the SHA-256 hash inside `prisma.$transaction`, sets `User.emailVerified = new Date()`, and deletes used tokens.

## 2. Client Publishes a Job & Triggers Job Alerts
1. Verified `CLIENT` submits `src/components/jobs/PostJobForm.tsx`.
2. `createJobAction()` (`src/lib/actions/job.ts`) calls `verifyUserForAction("CLIENT")`, parses `CreateJobSchema` (`src/lib/validations/job.ts`), checks 5/hr rate limit and 10-minute duplicate guard, aggregates client rating/contract count, and inserts `Job` (`status: "OPEN"`).
3. `invalidateJobFilterCache()` (`src/lib/jobs.ts`) clears the 60s facet cache, `revalidatePath` updates `/jobs` and `/dashboard/client`, and `matchJobAlertsForPublishedJob()` (`src/lib/actions/saved-search.ts`) creates `JOB_ALERT` notifications.
4. `PostJobForm` calls `broadcastJobCreated()` (`src/lib/events/job-events.ts`) to refresh other open tabs and opens `JobSuccessModal`.

## 3. Public Job Search & Filtering
1. User selects filters/search in `src/components/jobs/JobsExplorer.tsx` -> `JobFilters.tsx`.
2. `JobsExplorer` updates URL query params via `router.push` and calls `fetch("/api/jobs?...")` (`cache: "no-store"`).
3. `GET /api/jobs` (`src/app/api/jobs/route.ts`) calls `getJobs()` (`src/lib/jobs.ts`), which validates with `JobQuerySchema`, queries `prisma.job.count` + `prisma.job.findMany` (`status: "OPEN"`, non-expired), and optionally builds `facets`.
4. Response `{ data, pagination, facets }` updates `JobsExplorer` state and Redux `jobsSlice` (`setFacets`).

## 4. Freelancer Submits Proposal & Client Hires Into Contract
1. Freelancer submits `src/components/jobs/ApplyProposalModal.tsx` -> `submitProposalAction()` (`src/lib/actions/proposal.ts`), creating a `Proposal` and incrementing `Job.proposalsCount` inside `$transaction`, plus sending `PROPOSAL_RECEIVED` notification.
2. Client clicks Hire in `src/components/dashboard/ClientProposalReview.tsx` -> confirms `HireConfirmationModal` -> calls `updateProposalStatusAction({ proposalId, status: "ACCEPTED" })`.
3. Inside `prisma.$transaction`, `updateProposalStatusAction` updates `Proposal -> ACCEPTED`, `Job -> IN_PROGRESS`, rejects competing `PENDING` proposals, creates `Contract` (plus an `ACTIVE` `ContractMilestone` if `FIXED`), and creates/links a `CONTRACT` `Conversation`.
4. Sends `PROPOSAL_ACCEPTED` / `PROPOSAL_REJECTED` notifications (`createNotificationSafe`) and broadcasts `broadcastProposalUpdate` / `broadcastJobStatusChange`.

## 5. Freelancer Submits Milestone Deliverable & Client Approves
1. Freelancer selects files in `src/components/contracts/MilestoneSubmissionModal.tsx` -> uploads each file via `POST /api/milestones/upload` (`src/app/api/milestones/upload/route.ts` -> Cloudinary `workpulse/deliverables`).
2. Modal calls `submitMilestoneAction()` (`src/lib/actions/contract.ts`), which locks `Contract` inside `$transaction`, appends an embedded `MilestoneSubmission` to `ContractMilestone.submissions`, and sets `status: "SUBMITTED"`.
3. Client reviews in `MilestoneDeliverablesViewer.tsx` and clicks Approve -> `approveMilestoneAction()` sets `ContractMilestone.status = "APPROVED"`, sends `MILESTONE_APPROVED` notification, and calls `broadcastContractEventToSocketServer()`.

## 6. Single-Device Registration & Hourly Timer Start
1. Freelancer visits `/profile/freelancer` -> `src/components/profile/BillingDeviceSecuritySection.tsx` calls `generateAndStoreDeviceKeyPair()` (`src/lib/billing-device/client-crypto.ts`) to store a non-extractable ECDSA P-256 `CryptoKey` in IndexedDB (`primary_ecdsa_p256`).
2. Component requests a challenge via `issueBillingChallengeAction("DEVICE_REGISTRATION")`, signs it with `signBillingChallenge()`, and calls `registerBillingDeviceAction()` (`src/lib/actions/billing-device.ts`), persisting `RegisteredBillingDevice` (`activeKey: user.id`) and normalized `getTrustedClientIp()`.
3. On `/contracts/[id]`, `FreelancerTimeTrackerWidget.tsx` clicks Start -> `acquireSignedBillingProof()` signs a `"BILLING_ACTION"` nonce -> `startTimeTrackingAction()` (`src/lib/actions/time-tracker.ts`) verifies signature + IP in `verifyBillingDeviceForWork()`, acquires `acquireActiveTimerLock` + `ActiveTimerReservation`, and creates `TimeEntry` (`RECORDING`).

## 7. Hourly Screenshot Capture & Stop Timer Calculation
1. Every 600s, `FreelancerTimeTrackerWidget.tsx` captures a `<canvas>` WebP frame from the `getDisplayMedia` stream, signs a `"BILLING_ACTION"` challenge, and calls `recordWorkSnapshotAction()`.
2. `recordWorkSnapshotAction()` runs `verifyBillingDeviceForWork()`, computes `activityScore`, creates `TimeScreenshot`, and uploads the image via `processScreenshotStorage()` (`src/lib/storage.ts` -> Cloudinary `authenticated`), saving `/api/contracts/[id]/screenshots/[screenshotId]` as `imageUrl`.
3. When stopping, `stopTimeTrackingAction()` (unrestricted by device/IP checks) computes `durationSeconds` and `billableAmount`, sets `TimeEntry.status = "STOPPED"`, and releases `ActiveTimerReservation`.

## 8. Razorpay Milestone / Timesheet Payment & Webhook Settlement
1. Client clicks Pay in `src/components/payments/RazorpayCheckoutButton.tsx` -> calls `createMilestonePaymentOrderAction()` or `createTimesheetPaymentOrderAction()` (`src/lib/actions/payment.ts`).
2. Server verifies client ownership and `APPROVED` status, calls `getRazorpayClient().orders.create(...)`, and stores a `PENDING` `Payment`.
3. Razorpay modal completes -> client calls `verifyPaymentSignatureAction()`, which verifies HMAC-SHA256 (`verifyRazorpaySignature`), marks `Payment.status = "SUCCESS"`, and marks `ContractMilestone` / `TimeEntry` `isPaid = true` inside `$transaction`.
4. Razorpay also sends `POST /api/webhooks/razorpay` (`src/app/api/webhooks/razorpay/route.ts`), which verifies `x-razorpay-signature` and idempotently settles the payment if still `PENDING`.

## 9. Real-Time Messaging & Live Notifications
1. `MessagingLayout.tsx` connects `src/lib/socket/client.ts` using a token from `GET /api/socket/token`.
2. In `ChatRoom.tsx`, user sends a message -> `socket.emit("message:send", ...)` (with 5s fallback to `sendMessageAction`).
3. `src/server/socket-handler.ts` verifies conversation membership, creates `Message` in MongoDB, updates `Conversation.lastMessageAt`, emits `message:new` and `conversation:updated` to `conversation:<id>` and `user:<counterpartyId>`, and calls `createNotificationSafe()` (`NEW_MESSAGE`).
4. `NotificationBell.tsx` receives `notification:new`, increments Redux `notificationsSlice` unread count, and pops a `react-toastify` toast; clicking it marks it read (`markNotificationReadAction`) and navigates to `notification.link`.
