"use client";
import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { engine, EngineError } from "@/lib/engine-client";
import { IS_CLOUD } from "@/lib/cloud";
import { useAuth } from "@/state/auth-context";
import { AuthShell, AuthField } from "@/components/auth/AuthShell";
import { Button } from "@/components/ui/button";

/**
 * Wave H3 — cloud login. Email + password → session cookie set by the engine →
 * redirect home. In local mode this route is never reached (the guard only
 * activates in cloud), but we still redirect defensively.
 */
export default function LoginPage() {
  const router = useRouter();
  const { refresh } = useAuth();
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    if (!IS_CLOUD) router.replace("/");
  }, [router]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await engine.login({ email: email.trim(), password });
      await refresh();
      router.replace("/");
    } catch (err) {
      setError(
        err instanceof EngineError
          ? err.message
          : "Something went wrong. Please try again.",
      );
      setBusy(false);
    }
  };

  return (
    <AuthShell
      title="Welcome back"
      subtitle="Sign in to your Lyra workspace."
      footer={
        <>
          Need an account?{" "}
          <Link href="/signup" className="text-accent hover:underline">
            Sign up with an invite
          </Link>
        </>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        <AuthField
          label="Email"
          type="email"
          autoComplete="email"
          autoFocus
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@example.com"
        />
        <AuthField
          label="Password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="••••••••"
        />

        {error && (
          <div className="rounded-control border border-danger/40 bg-danger/10 px-3 py-2 text-[12.5px] text-danger">
            {error}
          </div>
        )}

        <Button
          type="submit"
          variant="primary"
          disabled={busy}
          className="mt-1 w-full"
        >
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Sign in"}
        </Button>
      </form>
    </AuthShell>
  );
}
