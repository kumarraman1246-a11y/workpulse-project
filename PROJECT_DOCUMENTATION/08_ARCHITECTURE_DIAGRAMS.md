# Architecture & Data Flow Diagrams

## 1. Overall Application Architecture

```mermaid
flowchart LR
  Browser["Next.js Client Browser (React 19 + Redux + Web Crypto)"]
  Proxy["src/proxy.ts (Next.js 16 Route Guard)"]
  App["Next.js App Router (Pages, Server Actions, API Routes)"]
  Socket["Standalone Socket.IO Server (src/server/socket-standalone.ts)"]
  Mongo["MongoDB (via Prisma ORM 6)"]
  Redis["Upstash Redis REST (Rate Limiting)"]
  Ext["External Services (Google OAuth, Razorpay, Cloudinary, SMTP/Resend)"]

  Browser -->|"HTTPS / Page & Server Actions"| Proxy
  Proxy --> App
  Browser -->|"WebSocket + HMAC Token"| Socket
  App -->|"Prisma Client"| Mongo
  Socket -->|"Prisma Client"| Mongo
  App -->|"POST /api/socket/broadcast"| Socket
  App -->|"REST Pipeline"| Redis
  App -->|"SDK / HTTPS"| Ext
```

## 2. Database Entity Relationship Diagram

```mermaid
erDiagram
  User ||--o{ Job : "posts"
  User ||--o{ Proposal : "submits"
  User ||--o{ Contract : "clientContracts"
  User ||--o{ Contract : "freelancerContracts"
  User ||--o{ RegisteredBillingDevice : "owns"
  User ||--o{ Notification : "receives"
  Job ||--o{ Proposal : "receives"
  Job ||--o| Contract : "convertsTo"
  Proposal ||--o| Contract : "acceptedInto"
  Contract ||--o{ ContractMilestone : "has"
  Contract ||--o{ TimeEntry : "tracks"
  Contract ||--o{ Payment : "settles"
  Contract ||--o{ Review : "receives"
  Contract ||--o| Conversation : "links"
  TimeEntry ||--o{ TimeScreenshot : "captures"
  Conversation ||--o{ Message : "contains"
  Conversation ||--o| InterviewInvitation : "hosts"
```

## 3. Authentication & JWT Session Verification Flow

```mermaid
sequenceDiagram
  participant U as User Browser
  participant P as src/proxy.ts
  participant L as loginUser (actions/auth.ts)
  participant A as Auth.js (src/lib/auth.ts)
  participant DB as MongoDB (User)

  U->>L: Submit email + password
  L->>DB: Find User & bcrypt.compare
  L->>A: signIn("credentials", { redirect: false })
  A-->>U: Set Auth.js JWT cookie (sessionVersion=N)
  U->>P: Request /dashboard/freelancer
  P->>A: Evaluate JWT callback
  A->>DB: Check User.sessionVersion == token.sessionVersion
  DB-->>A: Valid (N == N)
  P-->>U: Allow route render
```

## 4. Proposal Acceptance & Contract Creation Flow

```mermaid
sequenceDiagram
  participant C as Client UI (ClientProposalReview)
  participant PA as updateProposalStatusAction
  participant DB as MongoDB ($transaction)
  participant N as Notification + Socket

  C->>PA: Accept proposalId
  PA->>DB: Lock Job + verify Proposal.status == PENDING
  PA->>DB: Update Proposal -> ACCEPTED, Job -> IN_PROGRESS
  PA->>DB: Reject competing PENDING proposals
  PA->>DB: Create Contract (+ default Milestone if FIXED)
  PA->>DB: Link/Create CONTRACT Conversation
  PA->>N: createNotificationSafe (PROPOSAL_ACCEPTED / REJECTED)
  PA-->>C: Return contractId & refresh UI
```

## 5. Hourly Time Tracking & Single-Device Billing Security Flow

```mermaid
sequenceDiagram
  participant W as FreelancerTimeTrackerWidget
  participant BD as issueBillingChallengeAction
  participant TT as startTimeTrackingAction
  participant EN as verifyBillingDeviceForWork
  participant DB as MongoDB

  W->>W: Read non-extractable key from IndexedDB
  W->>BD: Request single-use nonce ("BILLING_ACTION")
  BD->>DB: Create BillingDeviceChallenge (2m TTL)
  BD-->>W: Return nonce
  W->>W: Sign nonce:purpose:freelancerId with Web Crypto
  W->>TT: Start timer (contractId, nonce, signature)
  TT->>EN: Verify active device, ECDSA signature & trusted IP
  EN->>DB: Consume nonce atomically & match IP
  alt Signature invalid or missing
    EN-->>TT: UNRECOGNIZED_DEVICE
  else Registered IP differs
    EN-->>TT: IP_VERIFICATION_REQUIRED (require email OTP)
  else Valid device + matching IP
    TT->>DB: Lock Contract+User, create ActiveTimerReservation & TimeEntry
    TT-->>W: RECORDING started
  end
```

## 6. Razorpay Payment & Webhook Settlement Flow

```mermaid
sequenceDiagram
  participant C as RazorpayCheckoutButton
  participant PA as createMilestonePaymentOrderAction
  participant RP as Razorpay API / Checkout
  participant VA as verifyPaymentSignatureAction
  participant WH as POST /api/webhooks/razorpay
  participant DB as MongoDB ($transaction)

  C->>PA: Create order for milestoneId
  PA->>RP: orders.create(amountSubunits)
  PA->>DB: Create PENDING Payment
  PA-->>C: orderId, keyId, amountSubunits
  C->>RP: User completes payment in Razorpay Modal
  RP-->>C: razorpay_payment_id, razorpay_signature
  C->>VA: Verify signature
  VA->>DB: timingSafeEqual HMAC -> mark Payment SUCCESS & Milestone isPaid=true
  RP->>WH: Async webhook (payment.captured / order.paid)
  WH->>DB: Verify webhook HMAC -> idempotent check -> settle if still PENDING
```

## 7. Real-Time Messaging & Notification Flow

```mermaid
sequenceDiagram
  participant A as Sender ChatRoom
  participant S as Socket.IO Server (socket-handler.ts)
  participant DB as MongoDB
  participant B as Receiver Browser (ChatRoom + NotificationBell)

  A->>S: emit("message:send", { conversationId, content })
  S->>DB: Verify membership & create Message
  S->>DB: createNotificationSafe(NEW_MESSAGE)
  S-->>A: Ack canonicalMessage
  S-->>B: emit("message:new") + emit("conversation:updated")
  S-->>B: emit("notification:new") -> react-toastify live toast
```
