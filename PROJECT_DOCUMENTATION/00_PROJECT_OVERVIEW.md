# WorkPulse — Project Overview

## 1. Introduction

**WorkPulse** (`freelance-marketplace` v0.1.0) is a full-stack freelance marketplace built with **Next.js 16 App Router**, **React 19**, **TypeScript**, **MongoDB** (via **Prisma ORM 6**), **Auth.js v5 (NextAuth)**, **Redux Toolkit**, **Socket.IO**, **Razorpay**, **Cloudinary**, and **Nodemailer / Resend**.

The platform supports two primary user roles — **Clients** (`CLIENT`) and **Freelancers** (`FREELANCER`) — and covers the full freelance lifecycle:
- Job posting, searching, filtering, saved jobs, and saved search job alerts
- Freelancer & Client public profiles, discovery directories, and portfolio/work history
- Proposals, rate negotiation, interview invitations, and direct hiring offers
- Milestone-based (`FIXED`) and hourly (`HOURLY`) contracts
- Real-time 1:1 messaging (pre-hire and contract) and live notifications via Socket.IO + React Toastify
- Hourly time tracking with 10-minute browser screen-capture snapshots and Single-Device Cryptographic + IP Verification
- Razorpay payment checkout, HMAC signature verification, and webhook settlement
- Post-contract mutual reviews and ratings

---

## 2. Technology Stack

| Layer | Technology | Version / Notes |
|---|---|---|
| Framework | Next.js (App Router, Turbopack, `cacheComponents`, `partialPrefetching`) | `^16.4.6` (`package.json`) |
| UI Library | React & React DOM | `19.3.0` |
| Language | TypeScript (`strict: true`) | `^5` |
| Styling | Tailwind CSS v4 (`@tailwindcss/turbopack`) | `^4` |
| State Management | Redux Toolkit + React Redux | `^2.14.0` / `^9.3.1` |
| Database | MongoDB | Hosted via `DATABASE_URL` |
| ORM | Prisma (`@prisma/client`, `prisma`) | `^6.19.3` |
| Authentication | NextAuth / Auth.js v5 (`next-auth`, `@auth/prisma-adapter`) | `^5.0.0-beta.32` / `^2.11.3` |
| Password Hashing | `bcryptjs` | `^3.0.3` (cost 12 in auth actions, 10 in seed) |
| Validation | Zod | `^4.6.7` |
| Real-Time Server | Socket.IO + `socket.io-client` (standalone Node/TS server) | `^4.8.4` |
| Payments | Razorpay Node SDK + Checkout JS | `^2.9.8` |
| Media Storage | Cloudinary (`cloudinary`) (+ stubbed S3/R2 config) | `^2.11.0` |
| Email Delivery | Nodemailer (SMTP) + Resend HTTPS API fallback | `^8.0.11` |
| Rate Limiting | Upstash Redis REST pipeline + in-memory sliding window fallback | Custom (`src/lib/rate-limit.ts`) |
| Notifications UI | `react-toastify` | `^11.2.0` |
| Testing | Vitest + `tsx` | `^0.34.0` / `^4.23.15` |

---

## 3. High-Level Architecture

WorkPulse follows a **hybrid Next.js App Router + Standalone Socket.IO** architecture:

1. **Next.js App Router (`src/app/`)**:
   - **Server Components (`page.tsx`)** wrap dynamic sections in `<Suspense>` and call `await connection()` (`next/server`) to read request-time Auth.js sessions (`src/lib/session.ts`) and query MongoDB via the singleton Prisma client (`src/lib/prisma.ts`).
   - **Client Components (`src/components/`)** manage interactive forms, optimistic UI, Web Crypto device keys, Redux state (`src/lib/store/`), Socket.IO subscriptions, and invoke **Server Actions (`src/lib/actions/`)** or **Route Handlers (`src/app/api/`)**.
2. **Route Protection (`src/proxy.ts`)**:
   - Uses Next.js 16's `proxy.ts` convention (no `middleware.ts`) wrapping `auth()` to guard `/dashboard/*`, `/contracts/*`, `/messages/*`, `/profile/*`, `/jobs/new`, `/jobs/saved`, and `/onboarding/role`, and enforce cross-role dashboard redirects.
3. **Standalone Socket.IO Server (`src/server/socket-standalone.ts`, `src/server/socket-handler.ts`)**:
   - Runs separately via `npm run socket:server` (`tsx src/server/socket-standalone.ts`, default port `3001`).
   - Authenticates WebSocket clients via signed HMAC-SHA256 tokens issued by `GET /api/socket/token`.
   - Receives server-to-socket broadcasts from Next.js Server Actions over HTTP (`POST /api/socket/broadcast` via `src/lib/socket/broadcast.ts`).
4. **Database (`prisma/schema.prisma`)**:
   - 25 MongoDB collections mapped via Prisma models, 19 enums, and 10 embedded composite types.

---

## 4. Complete Folder Structure

```text
freelance-marketplace/
├── prisma/
│   ├── schema.prisma               # 25 MongoDB models, 19 enums, 10 composite types
│   └── seed.ts                     # Calls scripts/seed-dev.ts
├── public/                         # Static assets (videos/homevideo.mp4, images, etc.)
├── scripts/                        # Maintenance, backfill, index, & dev seed scripts
├── src/
│   ├── proxy.ts                    # Next.js 16 route protection & role redirect proxy
│   ├── proxy.test.ts               # Proxy unit tests
│   ├── types/
│   │   ├── index.ts                # Shared frontend/domain TypeScript interfaces
│   │   └── next-auth.d.ts          # NextAuth v5 Session/User/JWT type augmentation
│   ├── data/
│   │   ├── index.ts                # Landing metrics, value propositions, how-it-works
│   │   └── jobs.ts                 # Fallback SEED_JOBS when USE_MOCK_DATA=true
│   ├── server/
│   │   ├── socket-standalone.ts    # HTTP + Socket.IO server & /api/socket/broadcast bridge
│   │   └── socket-handler.ts       # Socket rooms, presence, chat, typing, read receipts
│   ├── app/
│   │   ├── layout.tsx              # RootLayout, StoreProvider, NavbarServer, ToastProvider, Razorpay script
│   │   ├── error.tsx               # Global error boundary
│   │   ├── page.tsx                # Landing page (/)
│   │   ├── api/                    # 10 REST/Webhook/Auth route handlers
│   │   ├── login/, signup/, forgot-password/, reset-password/, verify-email/, onboarding/role/
│   │   ├── jobs/                   # /jobs, /jobs/new, /jobs/saved, /jobs/[id]
│   │   ├── clients/                # /clients, /clients/[id], error.tsx
│   │   ├── freelancers/            # /freelancers, /freelancers/[id], error.tsx
│   │   ├── contracts/              # /contracts, /contracts/[id]
│   │   ├── messages/               # /messages
│   │   ├── profile/                # /profile, /profile/client, /profile/freelancer
│   │   └── dashboard/              # /dashboard, /dashboard/client/*, /dashboard/freelancer/*
│   ├── components/                 # UI components grouped by domain (auth, contracts, dashboard, discovery, home, jobs, layout, messages, notifications, payments, profile, reviews, ui)
│   ├── lib/
│   │   ├── auth.ts                 # Auth.js v5 config (Credentials + Google OAuth + JWT DB check)
│   │   ├── session.ts              # Server session & RBAC helpers (getCurrentUser, verifyUserForAction, etc.)
│   │   ├── prisma.ts               # Global PrismaClient singleton
│   │   ├── rate-limit.ts           # Upstash Redis REST + in-memory sliding window rate limiter
│   │   ├── email.ts                # Nodemailer SMTP + Resend fallback email service
│   │   ├── razorpay.ts             # Razorpay SDK client, HMAC verification, partial index helper
│   │   ├── storage.ts              # Cloudinary screenshot storage (+ incomplete S3/R2 stub)
│   │   ├── timer-mutex.ts          # Process-local + MongoDB ActiveTimerReservation mutex
│   │   ├── jobs.ts                 # Job search, facets, 60s TTL cache, getJobById
│   │   ├── avatar-map.ts           # Deterministic avatar fallback & initials
│   │   ├── utils.ts                # cn(), formatDate()
│   │   ├── billing-device/         # Single-Device Billing Security (ip.ts, crypto-server.ts, client-crypto.ts, enforce.ts)
│   │   ├── events/                 # Browser BroadcastChannel/localStorage/CustomEvent bus (job-events.ts)
│   │   ├── socket/                 # Socket token, HTTP broadcast bridge, client singleton, types
│   │   ├── store/                  # Redux Toolkit store, StoreProvider, hooks, 5 slices
│   │   ├── validations/            # 11 Zod validation modules
│   │   └── actions/                # 19 Server Action modules + unit tests
│   └── tests/                      # Integration & unit tests (auth, concurrency, hiring, messaging, notifications)
├── next.config.ts                  # Image patterns, Turbopack, cacheComponents, CSP & security headers
├── tsconfig.json                   # Strict TypeScript config with @/* path alias
├── vitest.config.ts                # Vitest node environment config
└── package.json                    # Scripts and dependencies
```

---

## 5. Environment Variables (Names & Purposes Only)

- **Database**: `DATABASE_URL` (MongoDB connection string), `TEST_DATABASE_URL` (integration test DB).
- **Auth & Sessions**: `AUTH_SECRET`, `NEXTAUTH_SECRET`, `NEXTAUTH_URL`, `AUTH_GOOGLE_ID` / `GOOGLE_CLIENT_ID`, `AUTH_GOOGLE_SECRET` / `GOOGLE_CLIENT_SECRET`, `APP_URL`, `NEXT_PUBLIC_APP_URL`.
- **Socket.IO**: `NEXT_PUBLIC_SOCKET_URL`, `SOCKET_SERVER_URL`, `INTERNAL_SOCKET_URL`, `SOCKET_SERVER_PORT`, `PORT`, `SOCKET_ALLOWED_ORIGIN`.
- **Email**: `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` / `SMTP_PASSWORD`, `EMAIL_USER`, `EMAIL_PASS`, `EMAIL_FROM`, `RESEND_API_KEY`, `RESEND_FROM`, `LIVE_EMAIL_TEST`.
- **Payments (Razorpay)**: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_TEST_KEY`, `RAZORPAY_TEST_SECRET`, `RAZORPAY_LIVE_KEY`, `RAZORPAY_LIVE_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_CURRENCY`.
- **Storage**: `STORAGE_PROVIDER`, `CLOUDINARY_CLOUD_NAME` / `CLOUDINARY_NAME`, `CLOUDINARY_API_KEY` / `CLOUDINARY_KEY`, `CLOUDINARY_API_SECRET` / `CLOUDINARY_API_KEY_SECRET` / `CLOUDINARY_SECRET`, `STORAGE_BUCKET` / `S3_BUCKET`, `STORAGE_REGION` / `AWS_REGION`, `STORAGE_ACCESS_KEY_ID` / `AWS_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY` / `AWS_SECRET_ACCESS_KEY`, `STORAGE_ENDPOINT`.
- **Rate Limiting & Proxy**: `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `TRUSTED_PROXY_PLATFORM`, `TRUSTED_PROXY_HOPS`, `VERCEL`, `VERCEL_ENV`, `RENDER`, `RENDER_EXTERNAL_URL`, `RENDER_SERVICE_ID`.
- **Runtime Flags**: `NODE_ENV`, `USE_MOCK_DATA`, `WORKPULSE_INTEGRATION_RUN`.
