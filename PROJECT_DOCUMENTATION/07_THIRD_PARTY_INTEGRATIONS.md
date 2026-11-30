# Third-Party Integrations

*(Note: Polar is not implemented in this codebase. Only verified integrations are documented below.)*

---

## 1. Google OAuth (Auth.js v5)
- **Purpose**: Social sign-in and account linking.
- **Files**: `src/lib/auth.ts`, `src/components/auth/GoogleSignInButton.tsx`, `src/lib/actions/auth.ts`.
- **Configuration**: `GOOGLE_CLIENT_ID || AUTH_GOOGLE_ID` and `GOOGLE_CLIENT_SECRET || AUTH_GOOGLE_SECRET` with `allowDangerousEmailAccountLinking: true`.
- **Flow & Security**: `signIn` callback verifies `email_verified` on the Google profile (rejecting unverified emails to `/login?error=UnverifiedEmail`). New OAuth users are created with `roleSelected: false` and routed to `/onboarding/role`. Existing users matching by email get an `Account` link and `emailVerified` timestamp automatically.

## 2. Razorpay (Payments & Webhooks)
- **Purpose**: Client payments for approved fixed-price milestones and approved hourly timesheets.
- **Files**: `src/lib/razorpay.ts`, `src/lib/actions/payment.ts`, `src/app/api/webhooks/razorpay/route.ts`, `src/components/payments/RazorpayCheckoutButton.tsx`, `src/app/layout.tsx` (loads `checkout.razorpay.com/v1/checkout.js`).
- **Configuration**: `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` (or `RAZORPAY_TEST_*` / `RAZORPAY_LIVE_*`), `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_CURRENCY`.
- **Flow & Security**:
  - Server computes amount subunits (`Math.round(amount * 100)`), creates an order via `getRazorpayClient().orders.create(...)`, and persists a `PENDING` `Payment` record.
  - Client opens Razorpay Checkout modal, then sends `{ razorpayOrderId, razorpayPaymentId, razorpaySignature }` to `verifyPaymentSignatureAction`.
  - Server verifies HMAC-SHA256 using `crypto.timingSafeEqual` (`verifyRazorpaySignature`), and `POST /api/webhooks/razorpay` verifies `x-razorpay-signature` against raw body (`verifyRazorpayWebhookSignature`) for `payment.captured`, `order.paid`, and `payment.failed` events.

## 3. Cloudinary (Object Storage)
- **Purpose**: Stores user profile avatars, milestone deliverable attachments, and hourly work-diary screenshots.
- **Files**: `src/lib/storage.ts`, `src/app/api/profile/upload-image/route.ts`, `src/app/api/milestones/upload/route.ts`, `src/app/api/contracts/[id]/screenshots/[screenshotId]/route.ts`.
- **Configuration**: `CLOUDINARY_CLOUD_NAME` (or `CLOUDINARY_NAME`), `CLOUDINARY_API_KEY` (or `CLOUDINARY_KEY`), `CLOUDINARY_API_SECRET` (or `CLOUDINARY_API_KEY_SECRET` / `CLOUDINARY_SECRET`), `STORAGE_PROVIDER`.
- **Behavior & Limitations**:
  - Avatars (`workpulse/avatars`) and milestone deliverables (`workpulse/deliverables`) upload via `cloudinary.uploader.upload`; if Cloudinary is unconfigured or fails, they fall back to returning a base64 `data:` URI.
  - Hourly screenshots upload with `type: "authenticated"` and are served via `GET /api/contracts/[id]/screenshots/[screenshotId]` using signed `cloudinary.utils.private_download_url`.
  - *S3/R2 Status*: `getStorageConfig()` reads S3/R2 env vars, but `processScreenshotStorage` and `getScreenshotImage` in `src/lib/storage.ts` do **not** call any S3/R2 SDK—they only store/read in a process-local `Map`.

## 4. Email Delivery (Nodemailer SMTP + Resend API)
- **Purpose**: Sends 6-digit signup/verification OTPs, email verification links, password reset links, and billing-device/IP verification OTPs.
- **Files**: `src/lib/email.ts`, `src/lib/actions/auth.ts`, `src/lib/actions/auth-recovery.ts`, `src/lib/actions/billing-device.ts`.
- **Configuration**: SMTP (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` / `SMTP_PASSWORD` / `EMAIL_USER` / `EMAIL_PASS`, `EMAIL_FROM`) and Resend (`RESEND_API_KEY`, `RESEND_FROM`).
- **Behavior**: Forces IPv4 SMTP connections (3.5s connection / 8s greeting timeouts). On SMTP connectivity failure, automatically falls back to `https://api.resend.com/emails` (5s `AbortController` timeout). Simulates delivery in dev/test when unconfigured and fails closed in production.

## 5. Upstash Redis (Distributed Rate Limiting)
- **Purpose**: Multi-instance sliding-window rate limiting across auth, OTP, job creation, proposal submission, messaging, and billing challenges.
- **Files**: `src/lib/rate-limit.ts`.
- **Configuration**: `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`.
- **Behavior**: Executes a 4-command REST `/pipeline` (`ZREMRANGEBYSCORE`, `ZADD`, `ZCARD`, `EXPIRE`) with `cache: "no-store"`, falling back to an in-memory `Map` if unconfigured or unreachable.

## 6. Standalone Socket.IO Server
- **Purpose**: Real-time chat (`message:new`, `typing:update`, `message:read_receipt`), online presence (`presence:init/online/offline`), contract refresh (`contract:updated`), and live notifications (`notification:new`).
- **Files**: `src/server/socket-standalone.ts`, `src/server/socket-handler.ts`, `src/lib/socket/*`.
- **Configuration**: `NEXT_PUBLIC_SOCKET_URL`, `SOCKET_SERVER_URL`, `INTERNAL_SOCKET_URL`, `SOCKET_SERVER_PORT`, `PORT`, `SOCKET_ALLOWED_ORIGIN`.
