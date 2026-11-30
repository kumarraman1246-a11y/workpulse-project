# Authentication, Authorization & Security Architecture

## 1. Auth.js v5 (NextAuth) Configuration (`src/lib/auth.ts`)

- **Strategy**: Stateless **JWT** sessions (`session: { strategy: "jwt", maxAge: 30 * 24 * 60 * 60 }`), `trustHost: true`, custom pages `{ signIn: "/login", error: "/login" }`.
- **Secret Resolution**: Reads `AUTH_SECRET || NEXTAUTH_SECRET`. Throws a fatal error in `NODE_ENV === "production"` if unset; uses a local dev fallback in non-production.
- **Adapter (`customAdapter`)**: Wraps `PrismaAdapter(prisma)` and overrides `createUser` to set `role: Role.CLIENT` and `roleSelected: false` for new Google OAuth signups, triggering `/onboarding/role` selection.
- **Providers**:
  1. **Google OAuth**: Uses `GOOGLE_CLIENT_ID || AUTH_GOOGLE_ID` and `GOOGLE_CLIENT_SECRET || AUTH_GOOGLE_SECRET` with `allowDangerousEmailAccountLinking: true`.
  2. **Credentials**: Validates `{ email, password }` via `CredentialsSchema` (Zod), normalizes email, fetches `User`, and compares password via `bcrypt.compare(password, user.passwordHash)`.

### Session Lifecycle & Instant Revocation (`jwt` & `session` Callbacks)
- **`signIn` Callback**: For Google OAuth, verifies `email_verified` (rejects unverified emails to `/login?error=UnverifiedEmail`), links existing email-matched users by creating an `Account` row if missing, and sets `emailVerified: new Date()`.
- **`jwt` Callback**: Queries `prisma.user.findUnique` on every token evaluation to check `dbUser` existence and compare `dbUser.sessionVersion` against `token.sessionVersion`. If mismatched or deleted, clears `token.id = ""`, `token.email = ""`, and `token.role = undefined`, immediately invalidating stolen or logged-out JWTs across all devices.
- **`session` Callback**: Returns `{ expires }` when `token.id` is empty; otherwise hydrates `session.user` (`id`, `name`, `email`, `image`, `role`, `roleSelected`, `sessionVersion`, `emailVerified`).

---

## 2. Registration, Login, Logout & Account Recovery

### Registration (`registerUser` in `src/lib/actions/auth.ts`)
1. Clears stale auth cookies (`clearAllAuthCookies()`).
2. Validates `SignupSchema` (`name`, `email`, `password` 8–100 chars with letter+digit, `role: CLIENT | FREELANCER`).
3. Enforces IP rate limit (`signup:${clientIp}`, 5 requests / 10 min).
4. Checks duplicate email (`prisma.user.findUnique`), hashes password with `bcrypt.hash(password, 12)`, creates `User` (`roleSelected: true`), generates a 6-digit OTP (`crypto.randomInt(100000, 1000000)`), stores its SHA-256 hash in `EmailVerificationToken` (10-minute expiry), and sends it via `sendEmailVerificationOtp()` (raced against a 9-second timeout).

### Login (`loginUser` in `src/lib/actions/auth.ts`)
- Validates `LoginSchema` (including `sanitizeRedirectPath` to block open redirects like `//evil.com` or `\`).
- Checks `User.passwordHash` via `bcrypt.compare`, checks `login:${clientIp}:${cleanEmail}` rate limit (5 / 60s), clears stale cookies, invokes `signIn("credentials", { redirect: false })`, and returns `{ success, role, requiresVerification, email }`.
- *Audit Note*: Because `bcrypt.compare` and early invalid-password returns occur before `checkRateLimit`, failed credential attempts currently bypass the login rate limiter.

### Logout (`POST /api/auth/logout` & `logoutUser` in `src/lib/actions/auth.ts`)
- Increments `User.sessionVersion` in MongoDB so all existing JWTs fail the `jwt` callback check.
- Expires 13 canonical Auth.js cookie names (`authjs.*`, `next-auth.*`, `__Secure-*`, `__Host-*`, chunked `.0`) plus any matching request cookies (`maxAge: 0`).

### Email Verification & Password Reset (`src/lib/actions/auth-recovery.ts`)
- **Email Verification**: Supports both 6-digit OTP (`sendEmailVerificationOtpAction`, `verifyEmailOtpAction` with 60s cooldown, 5/15m send limit, 10/10m verify limit, and active-session cross-account check) and 24-hour SHA-256 link tokens (`verifyEmailAction`, `resendVerificationEmailAction`).
- **Password Reset & Change**: `requestPasswordResetAction` creates a 30-minute SHA-256 `PasswordResetToken` (anti-enumeration generic response); `resetPasswordAction` and `changePasswordAction` update `passwordHash` (`bcrypt` cost 12) and increment `sessionVersion` inside `$transaction` to revoke active sessions.

---

## 3. Route Protection & RBAC (`src/proxy.ts`, `src/lib/session.ts`)

- **`src/proxy.ts` (Next.js 16 Proxy)**:
  - Matches `/dashboard/:path*`, `/contracts/:path*`, `/messages/:path*`, `/profile/:path*`, `/jobs/new`, `/jobs/saved`, `/onboarding/role`.
  - Redirects unauthenticated visitors to `/login?redirectTo=...` and redirects `CLIENT` away from `/dashboard/freelancer*` and `FREELANCER` away from `/dashboard/client*`.
- **Server Guards (`src/lib/session.ts`)**:
  - `getCurrentUser()`: Reads `auth()` session safely.
  - `requireUser(redirectTo?, requireRoleSelected?)`: Redirects to `/login` or `/onboarding/role`.
  - `requireRole(allowed, redirectTo?)`: Enforces `roleSelected` and role membership, redirecting mismatched roles to their own dashboard.
  - `requireVerifiedUser(allowed?, redirectTo?)`: Queries live DB `emailVerified` and redirects unverified users to `/verify-email?required=true`.
  - `verifyUserForAction(allowed?, customRoleError?, options?)`: Non-redirecting Server Action guard returning `"UNAUTHENTICATED"`, `"UNAUTHORIZED_ROLE"`, or `"EMAIL_NOT_VERIFIED"`.

---

## 4. Rate Limiting (`src/lib/rate-limit.ts`)

- **Distributed**: Uses Upstash Redis REST `/pipeline` (`ZREMRANGEBYSCORE`, `ZADD`, `ZCARD`, `EXPIRE`) when `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are configured.
- **Fallback**: In-memory sliding window `Map` with 5-minute garbage collection.

---

## 5. Single-Device Billing Security (`src/lib/billing-device/`)

- **Cryptographic Identity (`client-crypto.ts`, `crypto-server.ts`)**: Generates a **non-extractable** ECDSA P-256 key pair stored in browser IndexedDB (`workpulse_billing_security`). During device replacement, new keys are held in a temporary slot (`pending_replacement_ecdsa_p256`) and promoted to `primary_ecdsa_p256` only after server confirmation.
- **Trusted IP Extraction (`ip.ts`)**: Normalizes IPv4, IPv6, and `::ffff:` IPv4-mapped addresses. Trusts `x-vercel-forwarded-for` only on Vercel (`VERCEL=1`), `cf-connecting-ip` / `true-client-ip` only when `TRUSTED_PROXY_PLATFORM=cloudflare`, and uses rightmost `TRUSTED_PROXY_HOPS` from `x-forwarded-for` on Render/generic proxies.
- **Enforcement (`enforce.ts`, `actions/billing-device.ts`)**: `startTimeTrackingAction`, `resumeTimeTrackingAction`, and `recordWorkSnapshotAction` enforce `verifyBillingDeviceForWork()`. IP changes require a 5-minute SHA-256 email OTP bound to `targetIp` **plus** valid signature from the registered device; replacement revokes the old device atomically via `RegisteredBillingDevice.activeKey @unique`.
