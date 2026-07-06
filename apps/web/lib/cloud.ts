/**
 * Wave H3 — cloud-mode flag for the web app (mirror of the engine's
 * `LYRA_CLOUD`). When `NEXT_PUBLIC_LYRA_CLOUD === "1"` the app runs the hosted
 * multi-user experience: login/signup pages, route guarding, a user menu, and
 * per-user settings. When unset (the self-host / OSS default) NONE of that
 * chrome renders — the app is byte-for-byte the single-user editor it always
 * was.
 *
 * This is read at build time via `process.env.NEXT_PUBLIC_*` (inlined by
 * Next.js into the client bundle), so it is a static constant on the client.
 */
export const IS_CLOUD = process.env.NEXT_PUBLIC_LYRA_CLOUD === "1";
