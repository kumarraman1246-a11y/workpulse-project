# Frontend Architecture

## 1. App Router Configuration & Root Layout

- **`next.config.ts`**: Enables `cacheComponents: true`, `partialPrefetching: true`, `turbopack`, remote image hosts (`lh3.googleusercontent.com`, `*.googleusercontent.com`, `res.cloudinary.com`), and HTTP security headers (CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, HSTS in production).
- **`src/app/layout.tsx` (`RootLayout`)**:
  - Server Component wrapping the entire app with `Geist` and `Geist_Mono` fonts.
  - Mounts `<StoreProvider>`, `<Suspense fallback={<NavbarSkeleton />}><NavbarServer /></Suspense>`, `<main>{children}</main>`, `<Footer />`, and `<ToastProvider />`.
  - Loads Razorpay Checkout SDK lazily via `next/script` (`https://checkout.razorpay.com/v1/checkout.js`, `strategy="lazyOnload"`).
- **Error & Loading Boundaries**:
  - **3 Error Boundaries (`"use client"`)**: `src/app/error.tsx` (global), `src/app/clients/error.tsx`, and `src/app/freelancers/error.tsx`.
  - **0 `loading.tsx` files**: Loading states are handled via inline `<Suspense fallback={...}>` boundaries in pages and `RootLayout`, plus skeleton components (`NavbarSkeleton`, `JobSkeleton`).

---

## 2. Complete Route & Page Inventory (`src/app/`)

All 30 `page.tsx` files are **Server Components**. Dynamic pages call `await connection()` (`next/server`) inside `<Suspense>`-wrapped inner async components to satisfy `cacheComponents: true` and read request-time session/cookies.

| Route | File | Access / Auth Guard | Primary Data & Client Components |
|---|---|---|---|
| `/` | `src/app/page.tsx` | Public | `getDynamicCategories()`, `PLATFORM_METRICS` -> `HeroVideo`, `MarketplaceSearch`, `CategorySection`, `WhyWorkPulse`, `HowItWorks`, `CallToAction` |
| `/login` | `src/app/login/page.tsx` | Public | `LoginForm` |
| `/signup` | `src/app/signup/page.tsx` | Public | `SignupForm` |
| `/forgot-password` | `src/app/forgot-password/page.tsx` | Public | `ForgotPasswordForm` |
| `/reset-password` | `src/app/reset-password/page.tsx` | Public (`?token=`) | `ResetPasswordForm` |
| `/verify-email` | `src/app/verify-email/page.tsx` | Public (`?token=`, `?email=`) | `VerifyEmailView` |
| `/onboarding/role` | `src/app/onboarding/role/page.tsx` | `requireUser()` | `RoleOnboardingForm` (redirects to dashboard if `roleSelected`) |
| `/jobs` | `src/app/jobs/page.tsx` | Public (`getCurrentUser()`) | `getJobs()` with `searchParams` -> `JobsExplorer` |
| `/jobs/new` | `src/app/jobs/new/page.tsx` | `requireVerifiedUser(Role.CLIENT)` | `PostJobForm` |
| `/jobs/saved` | `src/app/jobs/saved/page.tsx` | `requireRole(Role.FREELANCER)` | `prisma.savedJob.findMany`, `user.savedSearches` -> `SavedJobsView` |
| `/jobs/[id]` | `src/app/jobs/[id]/page.tsx` | Public (hides `DRAFT` from non-owner) | `getJobById()`, `getFreelancerProposalForJob()` -> `JobDetailsView` |
| `/clients` | `src/app/clients/page.tsx` | Public | `searchClientsAction()` -> `ClientDiscoveryView` |
| `/clients/[id]` | `src/app/clients/[id]/page.tsx` | Public | `getClientPublicProfile()`, `getUserReviewsSummary()` -> `PublicClientProfileView` |
| `/freelancers` | `src/app/freelancers/page.tsx` | Public | `searchFreelancersAction()` -> `FreelancerDiscoveryView` |
| `/freelancers/[id]` | `src/app/freelancers/[id]/page.tsx` | Public (respects `PRIVATE` visibility) | `getFreelancerPublicProfile()`, `getUserReviewsSummary()` -> `PublicFreelancerProfileView` |
| `/contracts` | `src/app/contracts/page.tsx` | `requireUser("/login")` | `prisma.contract.findMany` -> `ContractsListView` |
| `/contracts/[id]` | `src/app/contracts/[id]/page.tsx` | `requireUser("/login")` + participant check | `prisma.contract.findUnique`, `payment.findMany`, `getContractReviewsData()` -> `ContractDetailsView` |
| `/messages` | `src/app/messages/page.tsx` | `requireUser()` | `getOrCreateConversationForContractAction`, `getOrCreateDirectConversationAction`, `getConversationsAction` -> `MessagingLayout` |
| `/profile` | `src/app/profile/page.tsx` | `getCurrentUser()` | Redirects to `/profile/client` or `/profile/freelancer` |
| `/profile/client` | `src/app/profile/client/page.tsx` | `requireRole(Role.CLIENT)` | `ClientProfileForm`, `ChangePasswordSection`, `PublicReviewsList` |
| `/profile/freelancer` | `src/app/profile/freelancer/page.tsx` | `requireRole(Role.FREELANCER)` | `FreelancerProfileForm`, `BillingDeviceSecuritySection`, `ChangePasswordSection` |
| `/dashboard` | `src/app/dashboard/page.tsx` | `getCurrentUser()` | Redirects to role dashboard or `/onboarding/role` |
| `/dashboard/client` | `src/app/dashboard/client/page.tsx` | `requireRole(Role.CLIENT)` | Jobs, proposals, contracts, offers, conversations, 60s cached freelancers -> `ClientDashboardView` |
| `/dashboard/client/proposals` | `src/app/dashboard/client/proposals/page.tsx` | `requireRole(Role.CLIENT)` | `ClientAllProposalsView` |
| `/dashboard/client/jobs/[id]/proposals` | `src/app/dashboard/client/jobs/[id]/proposals/page.tsx` | `requireRole(Role.CLIENT)` + job owner check | `getJobProposalsForReview()` -> `ClientProposalReview` |
| `/dashboard/client/invitations` | `src/app/dashboard/client/invitations/page.tsx` | — | Redirects to `/dashboard/client/proposals` |
| `/dashboard/freelancer` | `src/app/dashboard/freelancer/page.tsx` | — | Redirects to `/dashboard/freelancer/proposals` |
| `/dashboard/freelancer/proposals` | `src/app/dashboard/freelancer/proposals/page.tsx` | `getCurrentUser()` (`FREELANCER`) | `getFreelancerProposals()` -> `FreelancerProposalsView` |
| `/dashboard/freelancer/payments` | `src/app/dashboard/freelancer/payments/page.tsx` | `getCurrentUser()` (`FREELANCER`) | `getFreelancerPaymentsAction()` -> `FreelancerPaymentsView` |
| `/dashboard/freelancer/invitations` | `src/app/dashboard/freelancer/invitations/page.tsx` | — | Redirects to `/dashboard/freelancer/proposals` |

---

## 3. Component Domains (`src/components/`)

- **Auth (`src/components/auth/`)**: `LoginForm`, `SignupForm`, `GoogleSignInButton`, `ForgotPasswordForm`, `ResetPasswordForm`, `RoleOnboardingForm`, `VerificationBanner`, `VerifyEmailView`.
- **Layout (`src/components/layout/`)**: `NavbarServer` (Server), `Navbar` (Client: polls `/api/auth/session`, syncs Redux auth, submits hidden POST `/api/auth/logout` form), `NavbarSkeleton`, `Footer`.
- **Home (`src/components/home/`)**: `HeroVideo`, `MarketplaceSearch`, `CategorySection`, `CategoryCard`, `WhyWorkPulse`, `HowItWorks`, `CallToAction`.
- **Discovery (`src/components/discovery/`)**: `ClientDiscoveryView`, `FreelancerDiscoveryView` (URL state via `history.pushState` + `searchFreelancersAction`).
- **Jobs (`src/components/jobs/`)**: `JobsExplorer` (URL `searchParams` + `GET /api/jobs` + Redux saved IDs/facets + cross-tab events), `JobCard`, `JobFilters`, `JobPagination`, `JobSkeleton`, `JobDetailsView`, `ApplyProposalModal` (includes inline email OTP verification), `PostJobForm`, `JobSuccessModal`, `SaveJobButton`, `SavedJobsView`, `SavedSearchesView`, `SaveSearchModal`.
- **Dashboard (`src/components/dashboard/`)**: `ClientDashboardView`, `ClientAllProposalsView`, `ClientProposalReview`, `ClientInvitationsView`, `FreelancerDashboardView`, `FreelancerProposalsView`, `FreelancerInvitationsView`, `FreelancerPaymentsView`, plus modals `DirectHireModal`, `HireConfirmationModal`, `DeclineReasonModal`, `CounterOfferModal`, `NegotiateProposalModal`, `SendInvitationModal`.
- **Contracts & Time Tracking (`src/components/contracts/`)**:
  - `ContractsListView`, `ContractDetailsView` (joins Socket.IO `contract:<id>` room, 4s fallback polling, dynamically imports time tracker & diary with `ssr: false`).
  - `FreelancerTimeTrackerWidget` (session recovery, `getDisplayMedia` screen capture, 10-minute canvas snapshot loop, Web Crypto challenge signing, inline IP-change OTP UI).
  - `ClientWorkDiaryView` (daily grouped entries, snapshot lightbox, submit/approve/dispute, `RazorpayPaymentButton`).
  - `MilestoneSubmissionModal`, `MilestoneRevisionRequestModal`, `MilestoneDeliverablesViewer`, `ContractReviewSection`.
- **Messaging & Notifications (`src/components/messages/`, `src/components/notifications/`)**:
  - `MessagingLayout`, `ConversationList`, `ChatRoom` (Socket.IO real-time messaging, optimistic sends with 5s Server Action fallback, 2.5s/6s polling fallback, Redux typing/presence/drafts).
  - `NotificationBell` (Socket.IO `notification:new`, `react-toastify` live toasts, 3s/15s polling fallback, Redux unread count), `ToastProvider`.
- **Payments, Profile, Reviews & UI**: `RazorpayPaymentButton` (`src/components/payments/RazorpayCheckoutButton.tsx`), `PaymentHistorySection`, `ClientProfileForm`, `FreelancerProfileForm`, `ProfilePhotoUpload`, `ChangePasswordSection`, `BillingDeviceSecuritySection`, `PublicClientProfileView`, `PublicFreelancerProfileView`, `PublicReviewsList`, `StarRating`, `Avatar`, `Badge`.

---

## 4. Redux Toolkit Store (`src/lib/store/`)

Configured in `src/lib/store/store.ts` (`makeStore()`, `serializableCheck: false`, deterministic `Math.random` seed during SSR store init) and provided via `StoreProvider.tsx`. All reducers are synchronous; async operations use Server Actions, `fetch`, or Socket.IO directly.

1. **`authSlice.ts`**: `{ user, isAuthenticated, status }` — `setCredentials`, `updateUserProfile`, `clearCredentials` (used by `Navbar`, `LoginForm`, `SignupForm`, `ProfilePhotoUpload`, `JobsExplorer`).
2. **`jobsSlice.ts`**: `{ facets, savedJobIds, ...filterFields }` — `JobsExplorer` syncs `facets` and `savedJobIds`; filter fields in Redux are unused because `JobsExplorer` uses URL `searchParams`.
3. **`messagingSlice.ts`**: `{ activeConversationId, unreadConversationCount, draftMessages, onlineUsers, typingUsers, ... }` — used by `MessagingLayout`, `ConversationList`, and `ChatRoom`.
4. **`notificationsSlice.ts`**: `{ items, unreadCount, lastFetchedAt, status }` — used by `NotificationBell`.
5. **`uiSlice.ts`**: Modal and mobile drawer flags — imported in `JobsExplorer` but effectively unused in favor of local `useState`.

---

## 5. React & Next.js Patterns Used

- **Server vs Client Components**: All pages are Server Components; interactive UI is isolated in `"use client"` components.
- **Dynamic Rendering (`cacheComponents: true`)**: Pages wrap async DB/auth work in `<Suspense>` and invoke `await connection()` before accessing `auth()` or `searchParams`.
- **Code Splitting**: Heavy client widgets (`FreelancerTimeTrackerWidget`, `ClientWorkDiaryView`, `HireConfirmationModal`, `DeclineReasonModal`) use `next/dynamic(..., { ssr: false })`.
- **Form Handling**: Controlled `useState` + `useTransition` calling Server Actions directly (no `react-hook-form` or `useActionState`).
- **Cross-Tab Sync**: `src/lib/events/job-events.ts` broadcasts `BroadcastChannel` + `localStorage` + `CustomEvent` notifications across same-origin tabs, triggering `router.refresh()`.
- **React 19 State Sync**: `JobFilters`, `SaveJobButton`, `SaveSearchModal`, `JobsExplorer`, and `MessagingLayout` use render-time previous-prop tracking via `useState` instead of `useEffect` syncing.
