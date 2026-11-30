# Business Logic & Implemented Features

All features below are verified in the WorkPulse codebase.

---

## 1. Job Posting, Discovery & Saved Search Alerts
- **Files**: `src/lib/actions/job.ts`, `src/lib/jobs.ts`, `src/lib/actions/savedJob.ts`, `src/lib/actions/saved-search.ts`, `src/app/api/jobs/route.ts`, `src/app/api/jobs/filters/route.ts`, `src/app/api/jobs/[id]/route.ts`.
- **Business Logic**:
  - Verified `CLIENT` accounts create `OPEN` or `DRAFT` jobs (`createJobAction`, rate-limited 5/hr, 10-minute duplicate title/type guard) with fixed (`budget`) or hourly (`hourlyMin`–`hourlyMax`) compensation.
  - Publishing an `OPEN` job invalidates the 60s facet cache (`invalidateJobFilterCache()`) and asynchronously matches freelancer `User.savedSearches` with `alertsEnabled: true` (`matchJobAlertsForPublishedJob`) to emit `JOB_ALERT` notifications.
  - `getJobs()` filters `status: "OPEN"` and non-expired jobs, supporting keyword search across title/description/category/skills, budget range, experience level, category group mapping, sorting, and pagination (`limit <= 50`).
  - Freelancers bookmark jobs (`SavedJob` join table) and save filter presets (`User.savedSearches`).

## 2. Talent & Client Discovery
- **Files**: `src/lib/actions/freelancer-discovery.ts`, `src/lib/actions/client-discovery.ts`, `src/lib/actions/job-recommendations.ts`, `src/lib/actions/profile.ts`.
- **Business Logic**:
  - Public freelancer directory excludes `visibility: "PRIVATE"` profiles and supports filtering by skills, experience, hourly rate range, availability, and minimum rating (`review.groupBy`).
  - Public client directory aggregates open job counts (`job.groupBy`) and company industries.
  - Personalized job recommendations (`getRecommendedJobsAction`) score `OPEN` jobs against the freelancer's skills, excluding jobs the freelancer already applied to.

## 3. Proposals, Negotiations, Invitations & Direct Hiring Offers
- **Files**: `src/lib/actions/proposal.ts`, `src/lib/actions/invitation.ts`, `src/lib/actions/hiring-offer.ts`.
- **Business Logic**:
  - **Proposals (`submitProposalAction`)**: Verified `FREELANCER` submits cover letter, bid, and duration on an `OPEN` job (rate-limited 10/10m). Unique `[jobId, freelancerId]` prevents duplicate proposals; `$transaction` increments `Job.proposalsCount` and sends `PROPOSAL_RECEIVED` notification.
  - **Hiring (`updateProposalStatusAction`)**: When a `CLIENT` accepts a `PENDING` proposal inside `$transaction`, WorkPulse creates a `Contract` (with a default active `ContractMilestone` for `FIXED` jobs), marks the proposal `ACCEPTED`, closes the `Job` as `IN_PROGRESS`, rejects competing `PENDING` proposals, and links/creates a `CONTRACT` `Conversation`.
  - **Rate Negotiation (`negotiateProposalRateAction`)**: Creates/updates a `PROPOSAL_NEGOTIATION` `HiringOffer` with embedded `NegotiationRound` history.
  - **Interview Invitations (`sendInterviewInvitationAction`, `respondToInvitationAction`)**: Clients invite freelancers (10/hr limit) with 7-day expiry, creating a `PRE_HIRE` `Conversation` and `InterviewInvitation`.
  - **Direct Hiring Offers (`createDirectHiringOfferAction`, `respondToHiringOfferAction`, `respondToCounterOfferAction`)**: Clients send direct fixed/hourly offers (with optional milestones); freelancers can `ACCEPT`, `DECLINE`, or `COUNTER`; accepting creates a `Contract` inside `$transaction`.

## 4. Contracts & Milestone Deliverables
- **Files**: `src/lib/actions/contract.ts`, `src/components/contracts/ContractDetailsView.tsx`.
- **Business Logic**:
  - Supports `FIXED` (milestone-driven) and `HOURLY` contracts.
  - Clients add milestones (`createMilestoneAction`), approve submitted work (`approveMilestoneAction`), request revisions (`requestMilestoneChangesAction`), transition contract status (`ACTIVE` / `PAUSED` / `COMPLETED` / `TERMINATED` using optimistic `lifecycleVersion` CAS), or delete unused contracts (`deleteContractAction`, blocked if payments, time entries, reviews, or active milestones exist).
  - Freelancers upload deliverables (`POST /api/milestones/upload`) and submit milestones (`submitMilestoneAction`), appending embedded `MilestoneSubmission` records.
  - Mutations broadcast `contract:updated` via Socket.IO and create idempotent notifications.

## 5. Hourly Time Tracking, Screenshots & Single-Device Billing Security
- **Files**: `src/lib/actions/time-tracker.ts`, `src/lib/timer-mutex.ts`, `src/lib/storage.ts`, `src/lib/billing-device/*`, `src/lib/actions/billing-device.ts`, `src/components/contracts/FreelancerTimeTrackerWidget.tsx`, `src/components/contracts/ClientWorkDiaryView.tsx`.
- **Business Logic**:
  - **One Active Timer Per Freelancer**: Enforced via in-memory `acquireActiveTimerLock` + MongoDB `ActiveTimerReservation` (`freelancerId @unique`) + `tx.contract.update` & `tx.user.update` write locks.
  - **Single Registered Device + IP Verification**: `startTimeTrackingAction`, `resumeTimeTrackingAction`, and `recordWorkSnapshotAction` require a valid ECDSA P-256 signature over a single-use server nonce and an exact match against the device's registered public IP. `pauseTimeTrackingAction` and `stopTimeTrackingAction` bypass device/IP restrictions so running sessions can always be safely stopped.
  - **Snapshots**: Browser captures screen frames every 10 minutes (`600s`), server computes `activityScore = Math.min(100, Math.round(((keystrokes + mouseEvents) / 200) * 100))`, and stores images via `processScreenshotStorage`.
  - **Work Diary & Billing**: `stopTimeTrackingAction` computes `durationSeconds = (end - start) - totalPausedSeconds` and `billableAmount = (durationSeconds / 3600) * hourlyRate`. Freelancers submit `STOPPED` entries (`DRAFT` -> `SUBMITTED`); clients `APPROVE` or `DISPUTE`.

## 6. Payments (Razorpay)
- **Files**: `src/lib/actions/payment.ts`, `src/lib/razorpay.ts`, `src/app/api/webhooks/razorpay/route.ts`.
- **Business Logic**:
  - Clients pay approved `FIXED` milestones (`createMilestonePaymentOrderAction`) or `APPROVED` hourly time entries (`createTimesheetPaymentOrderAction`).
  - Orders are created server-side in Razorpay subunits (cents/paise) using the server's `ContractMilestone.amount` or `TimeEntry.billableAmount`.
  - Settlement occurs via `verifyPaymentSignatureAction` (HMAC-SHA256 `timingSafeEqual`) and/or `POST /api/webhooks/razorpay` (`payment.captured` / `order.paid`), atomically marking `Payment.status = SUCCESS` and `isPaid = true` inside `$transaction`.

## 7. Real-Time Messaging, Notifications & Reviews
- **Files**: `src/lib/actions/message.ts`, `src/lib/actions/notification.ts`, `src/lib/actions/review.ts`, `src/server/socket-handler.ts`.
- **Business Logic**:
  - **Messaging**: Supports `PRE_HIRE` (job/direct) and `CONTRACT` conversations. Both Server Actions (`sendMessageAction`) and Socket.IO (`message:send`) enforce membership, 10s duplicate suppression, and `NEW_MESSAGE` notifications.
  - **Notifications**: Idempotent creation (`idempotencyKey`), live Socket.IO `notification:new` delivery + `react-toastify` toasts, and mark-as-read (`markNotificationReadAction`).
  - **Reviews**: Once a contract is `COMPLETED`, each participant can submit one review (`@@unique([contractId, reviewerId])`, rating 1–5) and edit it (`submitReviewAction`, `updateReviewAction`).
