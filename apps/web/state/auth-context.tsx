"use client";
import * as React from "react";
import { usePathname, useRouter } from "next/navigation";
import { engine, type PublicUser } from "@/lib/engine-client";
import { IS_CLOUD } from "@/lib/cloud";

/**
 * Wave H3 — auth context + route guard.
 *
 * In LOCAL mode (`NEXT_PUBLIC_LYRA_CLOUD` unset) this is an inert pass-through:
 * `cloud` is false, `user` is null, `loading` is false, and NOTHING is guarded
 * or fetched — the app renders exactly as the single-user OSS editor.
 *
 * In CLOUD mode it fetches `/api/auth/me` once on mount to learn who (if anyone)
 * is signed in, then:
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
  /** True while the initial `me` probe is in flight (cloud only). */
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
  const [user, setUser] = React.useState<PublicUser | null>(null);
  const [loading, setLoading] = React.useState(IS_CLOUD);

  const refresh = React.useCallback(async () => {
    if (!IS_CLOUD) {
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
    if (!IS_CLOUD || loading) return;
    if (!user && !isPublicRoute(pathname)) {
      router.replace("/login");
    } else if (user && isAuthRoute(pathname)) {
      router.replace("/");
    }
  }, [user, loading, pathname, router]);

  const value: AuthState = React.useMemo(
    () => ({ cloud: IS_CLOUD, user, loading, refresh, logout }),
    [user, loading, refresh, logout],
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
