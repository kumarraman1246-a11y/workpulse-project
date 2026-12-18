# WorkPulse Docker Architecture & Operations Guide

## 1. Overview

WorkPulse is a full-stack freelance marketplace built with **Next.js 16.4.6 (App Router)**, **React 19.3.0**, **TypeScript**, **Prisma 6.19.3 (MongoDB)**, **Auth.js v5**, and a **standalone Socket.IO real-time server**.

Docker was introduced to:
- Provide reproducible, production-parity local and deployment builds on **Node.js 22 (`node:22-bookworm-slim`)**.
- Run both the Next.js application (`web`) and the stateful Socket.IO server (`socket`) together via a single `docker compose` workflow.
- Isolate runtime dependencies, enforce non-root execution, and avoid host OS differences (such as Windows vs. Linux Prisma query engine binaries).

---

## 2. Container Architecture

WorkPulse runs as **two containers** on a shared bridge network (`workpulse-net`), connecting externally to **MongoDB Atlas**:

```mermaid
flowchart LR
    Browser["Browser / AI Clients"] -->|"HTTP :3000"| Web["workpulse-web (Next.js 16 Standalone :3000)"]
    Browser -->|"WebSocket / Polling :3001"| Socket["workpulse-socket (Socket.IO :3001)"]
    Web -->|"POST http://socket:3001/api/socket/broadcast (workpulse-net)"| Socket
    Web -->|"Prisma + TLS"| Atlas[("MongoDB Atlas")]
    Socket -->|"Prisma + TLS"| Atlas
```

- **No local MongoDB or Redis container** is included; both services connect to MongoDB Atlas via `DATABASE_URL`.
- **No persistent Docker volumes** are required; user-uploaded media uses Cloudinary / object storage, and database state lives in Atlas.
- **MCP Server (`/api/mcp`)** is not a separate container—it runs inside `workpulse-web` as a Next.js App Router Streamable HTTP Route Handler.

---

## 3. Services Explained

### `web` (`workpulse-web`)
- **Entry point:** `node server.js` (Next.js standalone output).
- **Port:** `3000` (`HOSTNAME=0.0.0.0`, `PORT=3000`).
- **Responsibilities:** Server-side rendering (SSR) & Partial Prerendering (`cacheComponents: true`), Server Actions, Auth.js v5 (`/api/auth/*`, `/api/auth/logout`), Razorpay webhook/payment routes, Cloudinary/storage routes, OAuth 2.1 discovery/consent/token endpoints, and the remote MCP endpoint (`POST /api/mcp`).

### `socket` (`workpulse-socket`)
- **Entry point:** `npm run socket:server` (`tsx src/server/socket-standalone.ts`).
- **Port:** `3001` (`PORT=3001`, `SOCKET_SERVER_PORT=3001`, `HOSTNAME=0.0.0.0`).
- **Responsibilities:** Persistent Socket.IO WebSocket/polling connections, in-memory online presence (`userSocketsMap`), JWT socket token verification (`verifySocketToken`), message/notification persistence via Prisma, `GET /health` (and `GET /`), and `POST /api/socket/broadcast`.

---

## 4. Dockerfile Responsibilities

### `Dockerfile.web`
- Base image: `node:22-bookworm-slim` with `openssl` and `ca-certificates` installed for MongoDB Atlas TLS and Prisma.
- Uses `output: "standalone"` configured in `next.config.ts`.
- Copies `public/`, `.next/standalone/`, and `.next/static/` into the final runner image.
- Runs as non-root user `nextjs` (`uid 1001`).

### `Dockerfile.socket`
- Base image: `node:22-bookworm-slim` with `openssl` and `ca-certificates`.
- Generates Prisma Client (`npx prisma generate`), prunes development dependencies (`npm prune --omit=dev`), retains `tsx@4.23.15` (`--no-save`) and the generated `node_modules/.prisma` query engine, and copies `package.json`, `tsconfig.json`, `prisma/`, and `src/`.
- Runs as non-root user `socketuser` (`uid 1001`) using `npm run socket:server` with `npm_config_cache=/tmp/.npm`.

---

## 5. Multi-Stage Docker Builds

Both `Dockerfile.web` and `Dockerfile.socket` use multi-stage builds:
1. **`Dockerfile.web` (`base` -> `deps` -> `builder` -> `runner`):**
   - `deps` runs `npm ci` (and `postinstall` -> `scripts/prisma-generate-safe.js`).
   - `builder` runs `npx prisma generate` and `npm run build` with build-time `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SOCKET_URL`, `MCP_ISSUER_URL`, and an ephemeral build-only `AUTH_SECRET` placeholder (never persisted into `runner`).
   - `runner` copies only the standalone server output and static assets.
2. **`Dockerfile.socket` (`base` -> `builder` -> `runner`):**
   - `builder` installs dependencies, generates Prisma Client, backs up `node_modules/.prisma`, runs `npm prune --omit=dev`, installs `tsx@4.23.15`, restores `.prisma`, and deletes npm caches.
   - `runner` copies the pruned `node_modules` and source using `COPY --chown=socketuser:nodejs` directly, avoiding post-install `chown -R` layer duplication.

---

## 6. Docker Compose Networking & Service Communication

`compose.yaml` defines a bridge network named `workpulse-net`:
- **Server-to-server (`web` -> `socket`):** `web` sets `INTERNAL_SOCKET_URL=http://socket:3001`. Next.js Server Actions (`src/lib/socket/broadcast.ts`) POST to `http://socket:3001/api/socket/broadcast` over `workpulse-net` instead of falling back to an external URL.
- **Browser-to-server:** Browsers on the host cannot resolve Docker's internal `socket` hostname, so `web` builds with `NEXT_PUBLIC_SOCKET_URL=http://localhost:3001` and `NEXT_PUBLIC_APP_URL=http://localhost:3000`.
- **CORS:** `socket` receives `SOCKET_ALLOWED_ORIGIN` (defaulting to `http://localhost:3000`) for browser WebSocket handshakes.

---

## 7. Environment Variable Configuration

Both services load runtime variables from `.env` (`env_file: [.env]`). `.env` and `.env.*` (except `.env.example`) are excluded by `.dockerignore` and never baked into images.

Required / relevant variable names (see `.env.example` for placeholders):
- **Database & Auth:** `DATABASE_URL`, `AUTH_SECRET` (must match in both `web` and `socket`), `AUTH_TRUST_HOST`, `NEXTAUTH_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
- **Public & Internal URLs:** `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SOCKET_URL`, `INTERNAL_SOCKET_URL`, `SOCKET_ALLOWED_ORIGIN`, `SOCKET_SERVER_PORT`, `PORT`
- **MCP OAuth 2.1:** `MCP_ISSUER_URL`, `MCP_RESOURCE_URI`, `MCP_OAUTH_SIGNING_SECRET`, `MCP_CHATGPT_CIMD_HOSTS`, `MCP_CLAUDE_CIMD_HOSTS`
- **Integrations:** `RAZORPAY_TEST_KEY`, `RAZORPAY_TEST_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `RAZORPAY_CURRENCY`, `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `EMAIL_USER`, `EMAIL_PASS`, `EMAIL_FROM`

> **Build-time vs. Runtime Note:** Next.js inlines `NEXT_PUBLIC_APP_URL` and `NEXT_PUBLIC_SOCKET_URL` and statically prerenders `/.well-known/oauth-authorization-server` and `/.well-known/oauth-protected-resource` using `MCP_ISSUER_URL` during `next build`. Updating those URLs for another domain requires rebuilding `web` with updated build args.

---

## 8. MongoDB Atlas External Connectivity

- Both containers use `node:22-bookworm-slim` (Debian/glibc) with `openssl` and `ca-certificates` installed so Prisma's MongoDB driver and query engine establish TLS connections to MongoDB Atlas reliably.
- Ensure your container host's outbound IP is allowed in MongoDB Atlas Network Access.

---

## 9. Health Checks & Restart Policies

Both services use `restart: unless-stopped`:
- **`socket` healthcheck:** `fetch('http://127.0.0.1:3001/health')` every `15s` (timeout `5s`, `3` retries, `start_period: 10s`).
  - `src/server/socket-standalone.ts` normalizes the request pathname so both `/health` and `/health/` return `200`.
- **`web` healthcheck:** `fetch('http://127.0.0.1:3000/api/jobs/filters')` every `20s` (timeout `5s`, `3` retries, `start_period: 20s`).
- `web` sets `depends_on: socket: condition: service_healthy`.

---

## 10. Non-Root Container Execution

- `workpulse-web` executes as `uid=1001(nextjs)` (`nodejs` group).
- `workpulse-socket` executes as `uid=1001(socketuser)` (`nodejs` group).
- File ownership is applied during `COPY --chown` in the runner stages.

---

## 11. Image Optimization & Measured Sizes

Initial single-stage builds produced a **3.15 GB** `freelance-marketplace-socket` image due to:
1. An **888 MB** duplicate OverlayFS layer caused by running `chown -R` after `npm ci`.
2. Installing all `devDependencies` (`prisma` CLI, `typescript`, `vitest`, `eslint`, `lightningcss`) and retaining `/root/.npm`.

Converting `Dockerfile.socket` to a multi-stage build with `npm prune --omit=dev` (preserving `.prisma` and `tsx`) and `COPY --chown` reduced the image size by **1.53 GB (~48.6%)**:

| Image | Initial Size | Optimized Size |
|---|---:|---:|
| `freelance-marketplace-socket:latest` | 3.15 GB | **1.62 GB** |
| `freelance-marketplace-web:latest` | 547 MB | **547 MB** |

> **Why `next` remains in `workpulse-socket`:** `socket-handler.ts` imports `createNotificationSafe` from `src/lib/actions/notification.ts`, which imports `getCurrentUser` from `src/lib/session.ts` -> `next-auth` -> `next/server`. Excluding `next` packages is therefore unsafe without refactoring `notification.ts` first.

---

## 12. Common Docker Commands (PowerShell)

```powershell
# Validate Compose configuration
docker compose config -q

# Build both images
docker compose build

# Start in background and wait for both healthchecks
docker compose up -d --wait

# Rebuild and force-recreate containers
docker compose up -d --build --force-recreate --wait

# Check container status and image sizes
docker compose ps
docker images

# Inspect logs
docker compose logs -f web socket

# Stop and remove containers (does not delete MongoDB Atlas data)
docker compose down
```

---

## 13. Troubleshooting

- **`POST /api/auth/logout` redirecting to `0.0.0.0:3000`:** Fixed in `src/app/api/auth/logout/route.ts` by reading `x-forwarded-host` / `host` instead of `request.url` when `HOSTNAME=0.0.0.0`.
- **`http://localhost:3001/health/` returning 404:** Fixed in `src/server/socket-standalone.ts` by normalizing the URL pathname before checking `/health`.
- **`next build` failing on `AUTH_SECRET` or `MCP_ISSUER_URL`:** Handled in `Dockerfile.web` via ephemeral build-only `AUTH_SECRET` on the builder `RUN` command and `MCP_ISSUER_URL` build arg.
- **Browser WebSocket connection fails:** Verify `NEXT_PUBLIC_SOCKET_URL` was passed at `docker compose build` time as a browser-reachable URL (`http://localhost:3001`), not `http://socket:3001`.
- **OAuth token exchange failing in production container:** Ensure `MCP_OAUTH_SIGNING_SECRET` is set in `.env` (and `MCP_ISSUER_URL` uses HTTPS for cloud-hosted AI clients like ChatGPT or Claude).

---

## 14. Security Considerations

- `.dockerignore` blocks `.env`, `.env.*`, `.git`, `node_modules`, `.next`, `scratch`, and `PROJECT_DOCUMENTATION` from entering Docker build contexts.
- Verified `/app/.env*` does not exist inside either container image.
- Both containers run as non-root users (`nextjs` and `socketuser`).
- `AUTH_SECRET` is shared via runtime `env_file` so both `web` and `socket` validate Socket.IO tokens and internal `/api/socket/broadcast` payloads consistently.
- `AUTH_TRUST_HOST=true` is enabled in `compose.yaml` for reverse-proxy deployments.

---

## 15. Verified Tests & Remaining Limitations

### Verified Results
- `npx tsc --noEmit`: **Passed** (exit code `0`).
- Unit tests (`src/proxy.test.ts`, `src/lib/socket/socket-messaging.test.ts`, `src/lib/actions/connectors.test.ts`, `src/lib/actions/auth-security.test.ts`): **4/4 files, 50/50 tests passed**.
- Container builds & healthchecks: Both `workpulse-socket` and `workpulse-web` rebuilt, force-recreated, and reached `healthy` status.
- Socket.IO runtime inside `workpulse-socket`: `tsx v4.23.15` verified; Prisma Client Atlas query succeeded (`user.count()` = `70`); unauthenticated `socket.io-client` connection rejected with `UNAUTHORIZED: Missing authentication token`; `/health` and `/health/` returned HTTP `200`.
- Web runtime inside `workpulse-web`: `GET /` (`200`), `GET /dashboard` unauthenticated (`307` -> `/login?redirectTo=%2Fdashboard`), `POST /api/auth/logout` (`303` -> `http://localhost:3000/`), `GET /api/jobs?limit=1` against Atlas (`200`), `POST /api/mcp` unauthenticated (`401`), OAuth discovery endpoints (`200`), and `web -> http://socket:3001/api/socket/broadcast` (`400` validation response confirming reachability and auth check).

### Remaining Limitations / Pending Manual Checks
- **Interactive two-browser real-time messaging & browser login UI:** Socket.IO auth handshake, polling transport, and internal `web -> socket` reachability were verified via CLI/scripts; end-to-end two-tab browser message delivery and full interactive browser login/logout were not clicked through in a live browser.
- **MCP OAuth token signing in `.env`:** `.env` currently does not define `MCP_OAUTH_SIGNING_SECRET`, which must be set before executing live OAuth token issuance inside the `NODE_ENV=production` container.

---

## 16. Vercel Multi-Service Staging (`vercel.json` + Upstash Redis)

For Vercel-only staging deployments (`vercel.json` `services`):
- `web` runs with `framework: "nextjs"` and receives `INTERNAL_SOCKET_URL` via Vercel service `bindings`.
- `socket` runs `Dockerfile.socket` with `runtime: "container"` and dynamically binds to Vercel's injected `PORT` (while `compose.yaml` preserves `PORT=3001` for local Docker).
- Browser Socket.IO clients (`src/lib/socket/client.ts`) automatically use `transports: ["websocket"]` on non-localhost HTTPS hosts and refresh tokens on `reconnect_attempt`.
- Set `REDIS_URL` (e.g., Upstash `rediss://...`) plus `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` in Vercel staging environment variables to enable `@socket.io/redis-adapter`, `RedisPresenceStore`, and shared rate limiting across instances. Set `SOCKET_BROADCAST_SECRET` (or share `AUTH_SECRET`) for `/api/socket/broadcast` authentication.
