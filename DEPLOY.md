# Deploy Lyra on your GCP VM (multi-user, HTTPS, alongside Hermes/OpenClaw)

This is the copy-paste runbook to host Lyra for you + friends on your existing
GCP box. It runs as **one Docker container** (engine + built web) behind
**Caddy** (TLS + reverse proxy) on a **single origin**, in **cloud mode**
(`LYRA_CLOUD=1`): email/password auth, invite-code signup, per-user isolation,
and each user brings their own Anthropic key.

It coexists with Hermes/OpenClaw by binding only to `127.0.0.1` on distinct
ports and using a distinct hostname — nothing collides.

> **The ONE thing you do manually: DNS.** Point a subdomain's A record at the
> VM's public IP (Step 5). Everything else is a command below. No domain? Use
> the Cloudflare Tunnel alternative in Step 5b.

---

## 0. What you're deploying (architecture in 6 lines)

```
                          ┌─────────────── VM (GCP) ───────────────┐
  browser ──HTTPS──▶ Caddy (:443, public)                          │
                          │   /  ───────────────▶ web  127.0.0.1:3000
                          │   /api /ws /mcp /media ─▶ engine 127.0.0.1:3333
                          │        (both inside the ONE lyra container)
                          └────────────────────────────────────────┘
```

* **Single origin** = the browser only ever talks to `https://lyra.<you>`. The
  web bundle is built with `NEXT_PUBLIC_ENGINE_URL=""`, so it calls `/api`,
  `/media`, `wss://…/ws`, and points MCP at `https://lyra.<you>/mcp` — all the
  same host. Caddy splits them to web vs engine. Cookies are `SameSite=Lax` +
  `Secure` and just work (no CORS in the hot path).
* Ports `3000`/`3333` are **loopback only**; only Caddy is public.

---

## 1. Prerequisites (on the VM)

* Docker Engine + the Compose plugin (`docker compose`, v2).
* Caddy (installed on the host — simplest; it also auto-renews certs).
* `git`, `openssl`.
* ~**30GB free disk** (the image + the ~2.4GB model cache + user media/exports).
* **8–12GB RAM**, ≥4 vCPU recommended (transcription/CLIP + Chrome renders are
  heavy — the engine already caps its own concurrency; see §9).

```bash
# Docker (skip if already installed for Hermes/OpenClaw):
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker "$USER"   # log out/in so `docker` works without sudo

# Caddy on the host (Debian/Ubuntu):
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
```

---

## 2. Clone

```bash
cd ~   # or wherever you keep services on the VM
git clone <your-lyra-repo-url> lyra
cd lyra
```

---

## 3. Secrets — `.env`

```bash
cp .env.example .env
```

Generate the three required secrets and drop them straight in (each is a fresh
32-byte hex value):

```bash
# Fills SESSION_SECRET / DATA_KEY / LYRA_ADMIN_TOKEN in .env with new randoms.
# Only placeholders are replaced, so running it twice is safe: it never
# regenerates a secret that is already set.
sed -i \
  -e "s|^SESSION_SECRET=CHANGE_ME.*|SESSION_SECRET=$(openssl rand -hex 32)|" \
  -e "s|^DATA_KEY=CHANGE_ME.*|DATA_KEY=$(openssl rand -hex 32)|" \
  -e "s|^LYRA_ADMIN_TOKEN=CHANGE_ME.*|LYRA_ADMIN_TOKEN=$(openssl rand -hex 32)|" \
  .env
```

> **Never regenerate `DATA_KEY` once anyone has saved an API key.** Every stored
> key is encrypted with it; a new value makes them all unreadable and every user
> has to paste their key again. The engine logs `DATA_KEY changed since the last
> boot` when this happens, and Chat settings tells the affected user to re-enter
> the key. Moving to a new machine? Copy the old `.env` across.

What they do:

| Var | Purpose | If lost/changed |
|-----|---------|-----------------|
| `SESSION_SECRET` | signs session cookies | everyone is logged out |
| `DATA_KEY` | encrypts each user's stored API keys at rest (AES-256-GCM). **Engine refuses to boot in cloud mode without it** | users must re-enter their keys |
| `LYRA_ADMIN_TOKEN` | guards the admin API you use to mint users/invites | just pick a new one |

> Keep `LYRA_ALLOWED_ORIGINS` empty (single origin needs no CORS allowlist).
> Leave `LYRA_SHARED_AI` unset — each user pays for their own Anthropic usage.

---

## 4. Build + start the container

```bash
docker compose -f docker-compose.cloud.yml up -d --build
```

* First build takes a few minutes (installs deps, `next build`).
* On **first boot** the engine downloads the AI models (~**2.4GB**: Whisper /
  CLIP / diarization). This happens **once** — the models live in the
  `lyra-data` volume and survive every later `up`/redeploy (see §8).
* Check it's healthy:

```bash
docker compose -f docker-compose.cloud.yml ps
docker compose -f docker-compose.cloud.yml logs -f lyra   # Ctrl-C to stop tailing
curl -s http://127.0.0.1:3333/health                      # -> {"ok":true,...,"cloud":true}
```

---

## 5. Point Caddy at your hostname  ← the one manual step (DNS)

**5a. With a domain (recommended).**

1. In your DNS provider, add an **A record**: `lyra.yourdomain.com → <VM public IP>`.
   (Get the IP: `curl -s ifconfig.me`.) Make sure GCP's firewall allows inbound
   **tcp:80 and tcp:443** to the VM (needed for the ACME cert + serving).
2. Edit `Caddyfile` — replace `lyra.example.com` with `lyra.yourdomain.com`.
3. Install it into the host Caddy and reload:

```bash
sudo cp Caddyfile /etc/caddy/Caddyfile     # or `import` it from your existing Caddyfile (see below)
sudo mkdir -p /var/log/caddy
sudo systemctl reload caddy
```

Caddy provisions a Let's Encrypt cert automatically on first request. Visit
`https://lyra.yourdomain.com` — you should see the Lyra login page.

> **Already running Caddy for Hermes/OpenClaw?** Don't overwrite their
> `/etc/caddy/Caddyfile`. Instead append **one line** to it, then reload:
> ```
> import /home/<you>/lyra/Caddyfile
> ```
> Because Lyra's block is a distinct hostname on distinct loopback ports, it
> won't collide with the Hermes/OpenClaw blocks.

**5b. No domain? Cloudflare Tunnel (free HTTPS hostname, no open ports).**

This gives you `https://lyra.<something>.cfargotunnel.com` (or a subdomain of a
domain you add to Cloudflare) without opening the VM firewall at all. Point the
tunnel at the **single-origin proxy** so /api/ws/mcp/media still route correctly:

```bash
# Run a local single-origin proxy (mirrors the Caddyfile, no TLS) on :4000:
node scripts/single-origin-proxy.mjs &    # api/ws/mcp/media -> :3333, rest -> :3000

# Then install cloudflared and point a tunnel at http://127.0.0.1:4000:
cloudflared tunnel --url http://127.0.0.1:4000
```

Cloudflare terminates TLS and forwards `X-Forwarded-Host/Proto`, so the MCP URL
and cookies stay correct. For a permanent tunnel, use `cloudflared tunnel
create` + a config file instead of the quick `--url` form.

---

## 6. Mint yourself an admin user + invite codes for friends

The container ships the helper scripts. Run them **inside** the container so
they inherit `LYRA_ADMIN_TOKEN` from the env and hit the local engine:

```bash
# Create your own account:
docker compose -f docker-compose.cloud.yml exec lyra \
  node scripts/lyra-adduser.mjs you@example.com 'a-strong-password' 'Your Name'

# Mint an invite code your friends use on the signup page (e.g. 5 uses):
docker compose -f docker-compose.cloud.yml exec lyra \
  node scripts/lyra-invite.mjs 5
```

`lyra-adduser` prints the new user's MCP token; `lyra-invite` prints the code.
Send friends the code + `https://lyra.yourdomain.com/signup`. Each of them:

1. Signs up with the invite code.
2. Opens the user menu → **AI key** → pastes their own Anthropic API key
   (stored encrypted; never visible to anyone else).
3. Opens **Connect Claude** to get their personal MCP URL + token
   (`https://lyra.yourdomain.com/mcp` + a `Bearer` token) for Claude Desktop/Code.

---

## 7. Verify it end-to-end

* `https://lyra.yourdomain.com` loads the login page over HTTPS (valid cert).
* Log in as yourself; create a project; upload a clip; it plays (Range requests
  through `/media` work).
* From a second account (a friend, or a private window with another invite),
  confirm you **cannot** see or open the first account's project.
* The **Connect Claude** dialog shows *your* hostname in the MCP URL (not
  `localhost`) — that's `X-Forwarded-Host` working through Caddy.

Want to prove the whole multi-user flow **before** you deploy, without Docker?
On any machine with the repo built for cloud:

```bash
NEXT_PUBLIC_LYRA_CLOUD=1 NEXT_PUBLIC_ENGINE_URL="" npm run build -w web
node scripts/cloud-dryrun.mjs          # boots engine+web+proxy on one origin, runs 20 checks
node scripts/isolation-test.mjs        # the engine-level 31-check isolation suite
```

Note: `NEXT_PUBLIC_LYRA_CLOUD` only decides the web app's first paint — on
load it confirms cloud mode at runtime against the engine's `GET /health`
(`{ cloud }`), so a mismatched build flag self-corrects instead of silently
skipping the login gate.

---

## 8. How the model cache + data persist

Everything mutable lives in the **`lyra-data`** Docker volume, mounted at
`/app/data`:

```
/app/data/
├── lyra.db          # sqlite (users, invites, projects, ownership, per-user keys)
├── media/           # per-user uploads: media/{projectId}/{assetId}/...
├── renders/         # exported MP4s
├── models/          # the ~2.4GB AI model cache (downloaded once)
└── sfx/             # meme SFX library
```

Because it's a named volume, `docker compose down` / `up` / `--build` all reuse
it — **the 2.4GB download happens only on the very first boot.** (`docker
compose down -v` would delete it — don't, unless you mean to wipe everything.)

---

## 9. Resource / concurrency tuning (8–12GB box)

The engine's heavy work is **already conservatively capped in code** (these are
constants, not env knobs) — good defaults for a shared 8–12GB VM:

| Queue | Concurrency |
|-------|-------------|
| ffmpeg media processing | 2 |
| AI (Whisper transcription / CLIP tagging / diarization / trend scout) | 1 |
| video export (Remotion + Chrome) | 1 |
| clip-farm mining | 2 |

The levers you actually control live in `docker-compose.cloud.yml`:

* **`mem_limit: 6g`** — hard container memory cap (OOM-kill above it). Leaves
  ~2–3GB for the host + Hermes/OpenClaw on an 8GB box. On a 12GB box you can
  raise to `8g`.
* **`cpus: 3.0`** — CPU cap so a render can't starve Hermes.
* **`NODE_OPTIONS=--max-old-space-size=2048`** — engine heap. Bump to `3072` on
  a 12GB box with several active users.

An export or a first transcription will briefly use most of a core + a GB or
two; with the caps above, concurrent friends queue rather than thrash. If the
box feels tight, lower `cpus`/`mem_limit` further — throughput drops, stability
holds.

---

## 10. Updating

```bash
cd ~/lyra
git pull
docker compose -f docker-compose.cloud.yml up -d --build
```

The `lyra-data` volume (db + media + models) is untouched, so no re-download and
no data loss. If you changed the `Caddyfile`, `sudo cp` it again + `sudo
systemctl reload caddy`.

---

## 11. Backup

Back up the one volume; that's the whole app state.

```bash
# Snapshot the data volume to a tarball (stop for a fully consistent sqlite copy):
docker compose -f docker-compose.cloud.yml stop lyra
docker run --rm -v lyra_lyra-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/lyra-data-$(date +%F).tgz -C /data .
docker compose -f docker-compose.cloud.yml start lyra
```

(The volume is named `<project>_lyra-data`; `docker volume ls` shows the exact
name — the compose project prefix defaults to the directory name, `lyra`.)

Restore by extracting the tarball back into a fresh `lyra_lyra-data` volume the
same way (`tar xzf`). To make backups trivial, you can instead bind the data to
a host dir (`/opt/lyra-data`) — see the commented block at the bottom of
`docker-compose.cloud.yml` — and just back that directory up.

---

## 12. Troubleshooting

| Symptom | Cause / fix |
|--------|-------------|
| Container exits immediately, log says **“DATA_KEY is required when LYRA_CLOUD=1”** | `.env` has no real `DATA_KEY`. Run the `sed` in §3 (it only fills placeholders). |
| Chat says **not configured** right after saving a key, or Chat settings says the stored key **can no longer be read** | `DATA_KEY` changed (regenerated `.env`, new machine without the old `.env`). Restore the previous `DATA_KEY` if you still have it; otherwise paste the API key again. The engine log line `DATA_KEY changed since the last boot` confirms it. |
| Login works but you're **logged out on every request** | Cookie dropped. Ensure you're on **HTTPS** and `LYRA_COOKIE_SECURE=1` (set by the compose file). Behind Cloudflare Tunnel, that's still HTTPS at the browser — fine. |
| **Connect Claude** shows `localhost:3333` in the MCP URL | Caddy isn't forwarding `X-Forwarded-Host`. Use the provided `Caddyfile` (its `reverse_proxy` sets it automatically); don't strip headers. |
| **WebSocket won't connect** (edits don't live-update) | The `/ws` route must reach the engine. Confirm the `handle /ws*` block is present/above the catch-all in your Caddyfile, and that any upstream proxy (Cloudflare) allows WebSockets. |
| **Cert never issues** | DNS A record not pointing at the VM yet, or GCP firewall blocking tcp:80/443. `dig lyra.yourdomain.com` should return the VM IP; open the ports in the GCP console. |
| **Port already in use** (Hermes/OpenClaw own 3000/3333) | Change the host side of the `ports:` mappings in `docker-compose.cloud.yml` (e.g. `127.0.0.1:3100:3000`), and update the `reverse_proxy` targets in `Caddyfile` to match. |
| **First render/transcription is slow or OOM-kills** | Expected on first use (model load) or a small box. Raise `mem_limit`, or just let jobs queue — concurrency is already capped. |
| Signup says **invalid invite** | Code used up or typo'd. Mint a fresh one: `... exec lyra node scripts/lyra-invite.mjs 5`. |
| Need to see logs | `docker compose -f docker-compose.cloud.yml logs -f lyra` and `sudo journalctl -u caddy -f`. |

---

## Files in this deploy

| File | Role |
|------|------|
| `Dockerfile` | multi-stage image: builds web (cloud env baked in) + runs engine + serves web; Chrome deps for Remotion; `node:24-bookworm` |
| `docker-compose.cloud.yml` | the `lyra` service, `LYRA_CLOUD=1`, `.env`, `lyra-data` volume, loopback-only ports, mem/cpu caps |
| `Caddyfile` | TLS + single-origin routing (`/`→web, `/api`+`/ws`+`/mcp`+`/media`→engine) |
| `.env.example` | template for the secrets + flags (copy to `.env`) |
| `scripts/lyra-adduser.mjs` / `lyra-invite.mjs` | mint your admin user / invite codes (run via `docker compose exec`) |
| `scripts/single-origin-proxy.mjs` | local Caddy-equivalent proxy (Cloudflare-Tunnel path + dry-run) |
| `scripts/cloud-dryrun.mjs` | pre-deploy end-to-end check of the whole multi-user stack on one origin |
| `scripts/isolation-test.mjs` | the 31-check engine isolation suite |
