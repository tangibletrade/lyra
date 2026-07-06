# Wave H — Host Lyra for you + friends (multi-user, isolated, on your GCP box)

Goal: run Lyra on the existing GCP VM (alongside Hermes/OpenClaw), reachable
anywhere over HTTPS, with per-user accounts so friends NEVER see each other's
projects/media. Invite-code signup. Each user brings their own Anthropic key.
This is the private "friends" release — NOT the future paid SaaS (no billing,
no credits yet), but built so that layer can bolt on later.

Decisions (locked): server-compute model / per-user own-AI-key / single repo
gated by `LYRA_CLOUD` / invite-code signup / email+password auth / deploy on
existing GCP VM via Docker, HTTPS in front.

## Design: minimal multi-tenancy, single choke point

The engine already routes ALL project/asset access through db/repo.ts + a few
routes. We add an ownership column and enforce it in ONE middleware + the repo
layer, so isolation is structural, not sprinkled.

### Auth (`apps/engine/src/auth/`)
- `users` table: id (`usr_<nanoid>`, email UNIQUE, password_hash (scrypt/argon2
  via node:crypto scrypt — no new dep), display_name, created_at, anthropic_key_enc
  (nullable), settings_json).
- `invites` table: code, created_by, used_by (nullable), created_at. Signup
  requires a valid unused (or reusable-N-times) code. `scripts/lyra-invite.mjs`
  mints codes; `scripts/lyra-adduser.mjs` creates a user directly (for you).
- Sessions: signed httpOnly cookie (`lyra_sess`) = JWT (HS256, `SESSION_SECRET`
  env) or a `sessions` table token. Prefer a `sessions` table (revocable).
- Routes (`routes/auth.ts`): `POST /api/auth/signup {email,password,inviteCode,name}`,
  `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`,
  `POST /api/auth/anthropic-key` (store the user's key, encrypted at rest with
  `DATA_KEY` env via aes-256-gcm; masked in GETs).
- **Cloud gate**: all of this is active only when `LYRA_CLOUD=1`. When off
  (self-host/local default), a single implicit "local" user owns everything and
  no login is required — keeps the OSS single-user experience free & simple.

### Ownership + isolation (the core safety property)
- Additive `owner_id` on `projects` (+ `user_templates`, `personas`,
  `farm_runs`, `shares`). Default `"local"` when cloud off.
- `authMiddleware`: reads session cookie → sets `c.set("userId", …)`; 401s
  unauthenticated cloud requests (except auth routes, `/health`, public
  `/api/review/:token`, and `/media/...` which stays token/path-guarded — see
  media note).
- `requireProjectOwner(projectId, userId)` helper used by EVERY project/asset/
  export/ops/checkpoint/farm/etc. route and by the MCP tool layer: loads the
  project, 404s (not 403 — don't leak existence) if `owner_id !== userId`.
- `listProjects(userId)` filters by owner. Create sets owner. Delete checks owner.
- **Media isolation**: store under `data/media/{ownerId}/{projectId}/...`; the
  `/media/*` static route resolves `{ownerId}` from the authenticated session
  and rejects paths whose ownerId ≠ session user (so a guessed URL from another
  user 404s). Review-link media stays reachable via the share token path only
  (a separate signed route that doesn't require login but only serves that
  share's rendered file).
- **MCP per-user**: each user connects their MCP client with a personal token
  (`GET /api/auth/mcp-token` issues one; the MCP transport accepts
  `Authorization: Bearer <token>` → resolves userId). Streamable-HTTP `/mcp`
  and stdio both resolve the user from the token; all tools operate only on that
  user's projects. Cloud-off: no token needed (local user).
- **Chat/farm/trends**: use the requesting user's stored Anthropic key
  (decrypt per request); NOT_CONFIGURED if they haven't set one. The shared
  `settings` table becomes per-user (add owner_id / move keys onto the user row).

### Isolation acceptance test (must pass — this is the whole point)
Create users A + B (via invite). A creates a project + uploads media. Assert B
CANNOT: list it, GET it by id, POST ops to it, read its `/media/...` (even with
the exact path), export it, see it in MCP `listProjects` with B's token, or open
its editor page data. Every attempt → 401/404, never data. Also: A's Anthropic
key never appears in any response to B or in logs.

## Web (`apps/web`)
- `LYRA_CLOUD` public flag. When on: `/login` + `/signup` (invite code field)
  pages; middleware redirects unauthenticated app routes to `/login`; a user
  menu (avatar, name, "AI key" settings, MCP token, logout) in the TopBar;
  project list shows only the user's projects; "Connect Claude" dialog shows the
  user's personal MCP URL+token. When off: unchanged (no login chrome).
- Settings: "Your Anthropic key" field (per-user) replaces/augments the existing
  chat-settings key; same for Pexels/Freesound/trend-scout (all per-user now).

## Deploy on the existing GCP VM (alongside Hermes/OpenClaw)
- `docker-compose.cloud.yml`: one `lyra` service (engine + built web served
  together, or two services), `LYRA_CLOUD=1`, env secrets (`SESSION_SECRET`,
  `DATA_KEY`), a named volume for `data/` (db + media + the 2.4GB model cache —
  or mount a host dir so models persist across redeploys). Ports bound to
  localhost (e.g. 3000/3333) so only the reverse proxy is public.
- **HTTPS + coexistence**: a `Caddy` (or reuse whatever proxy Hermes uses)
  reverse-proxy on the VM terminates TLS for `lyra.<yourdomain>` (or a subpath)
  → localhost:3000 (web) and proxies `/api` + `/ws` + `/mcp` → localhost:3333.
  Caddy auto-provisions Let's Encrypt certs. WebSocket upgrade passed through.
  Must NOT collide with Hermes/OpenClaw ports — pick free ones + a distinct
  hostname. If no domain, Cloudflare Tunnel gives an HTTPS hostname without
  opening VM firewall ports.
- Resource note: transcription/CLIP/diarization + Chrome renders are heavy;
  ensure the VM has ≥4 vCPU / ≥8GB (else cap concurrency envs already present).
- `DEPLOY.md`: exact steps — clone, set `.env`, `docker compose -f
  docker-compose.cloud.yml up -d`, point Caddy, mint yourself a user + an invite
  code for friends, verify HTTPS + isolation.

## Build phases
H1. Auth + ownership + isolation in engine (the safety core) + isolation test.
H2. Per-user keys/settings + MCP per-user tokens + chat/farm/trends use user key.
H3. Web login/signup/user-menu/settings + LYRA_CLOUD gating (both modes work).
H4. Docker cloud compose + Caddy config + DEPLOY.md; dry-run locally with
    LYRA_CLOUD=1 (two users, full isolation pass) before the user deploys.

## Non-goals (deferred to the future paid version)
Billing, credits/metering, tiers, org/team sharing, per-user resource quotas
beyond basic caps, email verification/reset flows (invite-only sidesteps most).
