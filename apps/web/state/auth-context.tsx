"use client";
import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import { engine, type PublicUser } from "@/lib/engine-client";
import { IS_CLOUD, probeCloud } from "@/lib/cloud";

/**
 * Wave H3 — auth context + route guard.
 *
 * `cloud` starts as the build-time `IS_CLOUD` guess and is corrected on mount
 * to whatever the engine's `GET /health` actually reports (`probeCloud()`),
 * since a web bundle can be served in front of an engine whose `LYRA_CLOUD`
 * disagrees with the flag it was built with. `loading` stays true until that
 * probe (and, if cloud, the `/api/auth/me` probe) both settle, so the route
 * guard below never acts on the stale build-time guess.
 *
 * In LOCAL mode (resolved `cloud` false) this is an inert pass-through: `user`
 * is null and NOTHING is guarded or fetched — the app renders exactly as the
 * single-user OSS editor.
 *
 * In CLOUD mode it fetches `/api/auth/me` once cloud mode is confirmed, to
 * learn who (if anyone) is signed in, then:
 *   - redirects unauthenticated users off protected app routes to `/login`,
 *   - redirects authenticated users away from `/login` / `/signup` to `/`,
 *   - exposes `user` + `refresh()` + `logout()` for the user menu and settings.
 *
 * Public routes (`/review/[token]`) are never guarded.
 */

interface AuthState {
  cloud: boolean;
  /** The signed-in user (cloud) or null (local, or not signed in). */
  user: PublicUser | null;
  /** True until the cloud probe (and, if cloud, the `me` probe) settle. */
  loading: boolean;
  /** Re-fetch `me` (call after login/signup/key changes). */
  refresh: () => Promise<void>;
  /** Cloud: clear the session and bounce to /login. */
  logout: () => Promise<void>;
}

const AuthContext = React.createContext<AuthState | null>(null);

/** Routes reachable without a session even in cloud mode. */
function isPublicRoute(pathname: string): boolean {
  return pathname === "/login" || pathname === "/signup" || pathname.startsWith("/review/");
}

/** The auth pages themselves (signed-in users get bounced off these). */
function isAuthRoute(pathname: string): boolean {
  return pathname === "/login" || pathname === "/signup";
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname() ?? "/";
  // `IS_CLOUD` (the build-time flag) is only the first-paint guess — it can
  // disagree with the engine actually running behind this bundle. `cloud`
  // is corrected to the engine's runtime answer (see `refresh`) before
  // `loading` ever clears, so the route guard never acts on a stale guess.
  const [cloud, setCloud] = React.useState(IS_CLOUD);
  const [user, setUser] = React.useState<PublicUser | null>(null);
  const [loading, setLoading] = React.useState(true);

  const refresh = React.useCallback(async () => {
    // Re-resolve cloud mode from the engine every time (memoized/cheap after
    // the first call) so a stale build-time guess never lingers.
    const resolvedCloud = await probeCloud();
    setCloud(resolvedCloud);
    if (!resolvedCloud) {
      setUser(null);
      setLoading(false);
      return;
    }
    try {
      const res = await engine.me();
      setUser(res.cloud ? res.user : null);
    } catch {
      // 401 (or engine unreachable) → treat as signed out.
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  const logout = React.useCallback(async () => {
    try {
      await engine.logout();
    } catch {
      /* best-effort */
    }
    setUser(null);
    router.replace("/login");
  }, [router]);

  // Initial probe (cloud only). Runs once.
  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  // Route guard (cloud only). Redirect based on auth state once the probe
  // settles. Never touches public routes; never runs in local mode.
  React.useEffect(() => {
    if (!cloud || loading) return;
    if (!user && !isPublicRoute(pathname)) {
      router.replace("/login");
    } else if (user && isAuthRoute(pathname)) {
      router.replace("/");
    }
  }, [cloud, user, loading, pathname, router]);

  const value: AuthState = React.useMemo(
    () => ({ cloud, user, loading, refresh, logout }),
    [cloud, user, loading, refresh, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = React.useContext(AuthContext);
  if (!ctx) {
    // Defensive: never throw in local mode / SSR — return an inert state.
    return {
      cloud: false,
      user: null,
      loading: false,
      refresh: async () => {},
      logout: async () => {},
    };
  }
  return ctx;
}

/**
 * Wraps protected app pages. In cloud mode it renders a lightweight loading
 * shell until the auth probe settles and blocks content for unauthenticated
 * users (the effect above is already redirecting them). In local mode it is a
 * transparent pass-through.
 */
export function RequireAuth({ children }: { children: React.ReactNode }) {
  const { cloud, user, loading } = useAuth();
  if (!cloud) return <>{children}</>;
  if (loading || !user) {
    return (
      <div className="flex h-screen items-center justify-center bg-bg-0 text-ink-2">
        <span className="h-4 w-4 animate-spin rounded-full border-2 border-line-1 border-t-accent" />
      </div>
    );
  }
  return <>{children}</>;
}
