# MongoDB & Database Architecture

## 1. Connection & Lifecycle (`src/lib/prisma.ts`, `prisma/schema.prisma`)

- **Provider**: MongoDB via Prisma ORM (`@prisma/client@^6.19.3`), configured with `url = env("DATABASE_URL")`.
- **Singleton Caching (`src/lib/prisma.ts`)**: Uses `globalThis` (`globalForPrisma.prisma`) to reuse a single `PrismaClient` instance across Next.js Turbopack Hot Module Replacement reloads in non-production (`process.env.NODE_ENV !== "production"`). Logs `["warn"]` in development and `["error"]` in production.
- **Primary Keys**: Every model uses MongoDB ObjectIds mapped via `id String @id @default(auto()) @map("_id") @db.ObjectId`.

---

## 2. Complete Data Model Inventory (25 Models, 19 Enums, 10 Composite Types)

### 2.1 Core Identity & Auth Models
1. **`User` (`users`)**: Stores `name`, `email` (`@unique`), `emailVerified`, `image`, `passwordHash`, `role` (`Role`: `CLIENT | FREELANCER`), `roleSelected`, `sessionVersion` (JWT revocation counter), profile fields (`location`, `title`, `bio`, `skills[]`, `hourlyRate`, `experience`, `languages[]`, `portfolioUrls[]`, `isAvailable`, `visibility`, `companyName`, `companyDescription`, `companyWebsite`, `companyIndustry`), and embedded arrays (`portfolioProjects: PortfolioProject[]`, `employmentHistory: EmploymentHistory[]`, `educationHistory: EducationHistory[]`, `certifications: Certification[]`, `savedSearches: SavedSearch[]`). Indexes: `[role, roleSelected]`, `[role, isAvailable]`, `[role, isAvailable, visibility]`, `[hourlyRate]`, `[createdAt]`.
2. **`Account` (`accounts`)**: OAuth account links (`userId`, `provider`, `providerAccountId`, tokens), unique on `[provider, providerAccountId]`.
3. **`Session` (`sessions`)**: Auth.js database session model (present for PrismaAdapter compatibility; runtime uses JWT strategy).
4. **`VerificationToken` (`verification_tokens`)**: Auth.js verification token model (`@@unique([identifier, token])`).
5. **`PasswordResetToken` (`password_reset_tokens`)**: Stores `email`, SHA-256 `tokenHash` (`@unique`), `expiresAt`. Indexes: `[email]`, `[expiresAt]`.
6. **`EmailVerificationToken` (`email_verification_tokens`)**: Stores `email`, SHA-256 `tokenHash` (`@unique`), `expiresAt` for signup/verification links and 6-digit OTPs. Indexes: `[email]`, `[expiresAt]`.

### 2.2 Marketplace & Hiring Models
7. **`Job` (`jobs`)**: `title`, `description`, `category`, `skills[]`, `type` (`PaymentType`: `HOURLY | FIXED`), `budget`, `hourlyMin`, `hourlyMax`, `duration`, `experienceLevel` (`ExperienceLevel`), `status` (`JobStatus`: `DRAFT | OPEN | PAUSED | IN_PROGRESS | COMPLETED | CLOSED`), `proposalsCount`, `clientId`, denormalized client fields (`clientName`, `clientCountry`, `clientRating`, `clientSpent`, `clientPaymentVerified`), `scheduledPublishAt`, `expiresAt`. Indexes: `[clientId]`, `[category]`, `[status]`, `[status, createdAt]`, `[type]`, `[experienceLevel]`, `[createdAt]`, `[expiresAt]`.
8. **`SavedJob` (`saved_jobs`)**: Join table (`userId`, `jobId`), unique on `[userId, jobId]`.
9. **`Proposal` (`proposals`)**: `jobId`, `freelancerId`, `coverLetter`, `bidAmount`, `estimatedDuration`, `status` (`ProposalStatus`: `PENDING | UNDER_REVIEW | SHORTLISTED | ACCEPTED | REJECTED | WITHDRAWN`). Unique on `[jobId, freelancerId]`.
10. **`InterviewInvitation` (`interview_invitations`)**: `jobId`, `clientId`, `freelancerId`, `conversationId` (`@unique`), `message`, `status` (`InvitationStatus`), `expiresAt`, `respondedAt`. Unique on `[jobId, freelancerId]`.
11. **`HiringOffer` (`hiring_offers`)**: Direct hire & proposal rate-negotiation offers (`clientId`, `freelancerId`, `jobId?`, `proposalId?`, `contractId? @unique`, `type`, `amount`, `status` (`OfferStatus`), `offerType` (`OfferType`), embedded `milestones: OfferMilestone[]`, `negotiationHistory: NegotiationRound[]`, `lastActionBy`, `declineReason`).

### 2.3 Contracts, Deliverables, Time Tracking & Payments
12. **`Contract` (`contracts`)**: `proposalId @unique`, `jobId @unique`, `clientId`, `freelancerId`, `title`, `type` (`HOURLY | FIXED`), `totalAmount`, `hourlyRate`, `terms`, `status` (`ContractStatus`: `ACTIVE | PAUSED | COMPLETED | TERMINATED`), `lifecycleVersion` (optimistic concurrency), `startDate`, `endDate`.
13. **`ContractMilestone` (`contract_milestones`)**: `contractId`, `title`, `description`, `amount`, `dueDate`, `status` (`MilestoneStatus`: `PENDING | ACTIVE | SUBMITTED | APPROVED | REVISION_REQUESTED`), `lifecycleVersion`, `isPaid`, `paidAt`, embedded `submissions: MilestoneSubmission[]` (with `MilestoneSubmissionAttachment[]` and `MilestoneSubmissionLink[]`).
14. **`TimeEntry` (`time_entries`)**: `contractId`, `freelancerId`, `description`, `status` (`TimeTrackingStatus`: `RECORDING | PAUSED | STOPPED`), `startTime`, `endTime`, `pausedAt`, `durationSeconds`, `totalPausedSeconds`, `hourlyRate`, `billableAmount`, `reviewStatus` (`TimesheetReviewStatus`: `DRAFT | SUBMITTED | APPROVED | DISPUTED`), `submittedAt`, `reviewedAt`, `reviewedById`, `disputeReason`, `isPaid`, `paidAt`.
15. **`TimeScreenshot` (`time_screenshots`)**: `timeEntryId`, `contractId`, `timestamp`, `imageUrl`, `activityScore`, `keystrokes`, `mouseEvents`, `memo`.
16. **`ActiveTimerReservation` (`active_timer_reservations`)**: DB-level distributed lock enforcing at most one active timer per freelancer (`freelancerId @unique`, `contractId`, `timeEntryId?`, `acquiredAt`).
17. **`Payment` (`payments`)**: `contractId`, `payerId`, `recipientId`, `itemType` (`PaymentItemType`: `MILESTONE | HOURLY_TIMESHEET`), `milestoneId?`, `timeEntryIds[]`, `amount`, `currency`, `amountSubunits`, `razorpayOrderId @unique`, `razorpayPaymentId?` (partial unique index created via `$runCommandRaw` in `src/lib/razorpay.ts`), `razorpaySignature?`, `status` (`PaymentStatus`: `PENDING | SUCCESS | FAILED`), `failureReason?`, `paidAt?`.
18. **`Review` (`reviews`)**: `contractId`, `reviewerId`, `revieweeId`, `rating`, `feedback`. Unique on `[contractId, reviewerId]`.

### 2.4 Messaging & Notifications
19. **`Conversation` (`conversations`)**: `type` (`PRE_HIRE | CONTRACT`), `contractId? @unique`, `jobId?`, `clientId`, `freelancerId`, `lastMessageAt`. Unique `[jobId, freelancerId]` (plus sparse index handling in `message.ts`).
20. **`Message` (`messages`)**: `conversationId`, `senderId`, `content`, `read`. Indexes: `[conversationId, createdAt]`, `[conversationId, read]`, `[senderId]`.
21. **`Notification` (`notifications`)**: `userId`, `type` (`NotificationType`, 15 enum values), `title`, `message`, `link?`, `read`, `idempotencyKey?`. Indexes: `[userId, read]`, `[userId, read, createdAt]`, `[userId, createdAt]`.

### 2.5 Single-Device Billing Security
22. **`RegisteredBillingDevice` (`registered_billing_devices`)**: `freelancerId`, `activeKey @unique` (`freelancerId` when `ACTIVE`, `"revoked:<id>"` when `REVOKED`), `publicKey`, `publicKeyFingerprint`, `deviceLabel`, `status` (`BillingDeviceStatus`), `registeredIp`, `ipFamily`, `registeredAt`, `lastVerifiedAt`, `lastSeenAt`.
23. **`BillingDeviceChallenge` (`billing_device_challenges`)**: Single-use nonces (`freelancerId`, `nonce @unique`, `purpose`, `expiresAt`, `usedAt?`).
24. **`BillingDeviceVerification` (`billing_device_verifications`)**: Hashed OTPs (`freelancerId`, `deviceId?`, `verificationType` (`IP_CHANGE | DEVICE_REPLACEMENT`), `otpHash`, `targetIp?`, `targetIpFamily?`, `pendingPublicKey?`, `pendingDeviceLabel?`, `expiresAt`, `attempts`, `verifiedAt?`).
25. **`BillingSecurityAuditLog` (`billing_security_audit_logs`)**: Immutable audit trail (`freelancerId`, `deviceId?`, `eventType` (`BillingSecurityEventType`, 9 values), `previousIp?`, `currentIp?`, `detail?`, `success`).

---

## 3. Transactions, Concurrency & Aggregation Patterns

- **Document Write Locks in MongoDB**: Because MongoDB multi-document transactions rely on optimistic/write-conflict concurrency, WorkPulse updates parent documents (`tx.contract.update`, `tx.user.update`) inside `prisma.$transaction` to serialize concurrent operations in `contract.ts`, `payment.ts`, `time-tracker.ts`, `billing-device.ts`, and `webhooks/razorpay/route.ts`.
- **Optimistic Concurrency (CAS)**: `Contract.lifecycleVersion` and `ContractMilestone.lifecycleVersion` are incremented and checked in `updateMany` filters (`contract.ts`).
- **Aggregations**: Uses Prisma `groupBy` (`job.groupBy` in `client-discovery.ts`, `review.groupBy` in `freelancer-discovery.ts`), `aggregate` (`review.aggregate` in `job.ts` and `review.ts`), and `$runCommandRaw` (`ensurePaymentCollectionIndexes` in `razorpay.ts`, `ensureSparseContractIndex` in `message.ts`, `seed-dev.ts`).
- **Soft Deletion**: No soft-delete flags (`deletedAt` / `isDeleted`) are used; `Contract` deletion is guarded against existing payments/time entries, and `RegisteredBillingDevice` uses `status: REVOKED` rather than deletion to preserve audit history.
