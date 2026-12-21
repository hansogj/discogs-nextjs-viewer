# TODO

Working list for discogs-nextjs-viewer. Items reference GitHub issue numbers where applicable. The public-deployment checklist lives in #16.

## Next

- [ ] **Logout stops the background sync.** `/api/logout` only destroys the session cookie. It should also call `cancelUserSync` and delete the stored OAuth token (keep the cached data, so the next login is instant). Today a logged-out user is synced hourly until the token's 90-day TTL runs out, on the shared API budget.
- [ ] **Production Docker images.** Multi-stage build: `next build` + `next start` for web, prod dependencies only, `NODE_ENV=production` for web and worker. The current images run `pnpm dev`, and the session cookie is only `secure` in production.

## Public deployment (#16)

- [ ] Pick a host for two long-running services plus Redis (recommended: Fly.io + Upstash).
- [ ] Managed Redis with persistence and `maxmemory-policy noeviction`.
- [ ] Domain + TLS.
- [ ] Production `DISCOGS_CALLBACK_URL` / `NEXT_PUBLIC_APP_URL`; register the callback in the Discogs developer console.
- [ ] Secrets in the host's secret store; fresh `AUTH_SECRET`.
- [ ] Logs, sync-failure alerting, uptime check.
- [ ] Verify rate-limit behaviour under real load (first sync of a large collection on the production host).
- [ ] **#49 — Contact the Discogs API team** about public, multi-user use and the request budget. Manual action.

## Other open

- [ ] **Native-speaker review** of the nb/de/fr copy.
- [ ] **Turn on `delete_branch_on_merge`** in the GitHub repo settings.

## Done

- [x] Storage consolidation epic (Epic-1 to Epic-6): Redis is the sole store, auto-sync on stale data, "Leave the app" action (PRs #38, #40, #41, #43, #45)
- [x] Epic-7 — Inactive-user cleanup: every user key has a 90-day TTL (`lib/store.ts`), refreshed on each sync
- [x] Translate sync-progress step names in all locales (PR #47)
- [x] Favicon (`app/icon.svg`)
- [x] Consumer-key registration confirmed (#50)
- [x] Hourly scheduled sync per user (PR #85)
- [x] Remove "Tøm buffer / Clear cache" menu action (PR #39)
- [x] Fix React 19 console warning — cookie-based theme, no inline script (PR #44 after PR #42)
- [x] Make Playwright CI blocking; branch protection on `main` (#14, #15)
- [x] Security: all OSV, Dependabot and CodeQL alerts resolved (PR #46, #135–#139)
- [x] Node 26 everywhere, `.dockerignore`, machine-independent paths (PRs #142, #143)
- [x] Unit tests for the rate limiter and sync diff/merge; limiter race and missing-auth fixes (PRs #145, #146)
- [x] Clean up stale remote branches
