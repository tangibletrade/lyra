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
 * Wave H3 — cloud signup. name + email + password + invite code. On success the
 * engine sets the session cookie and we land in the app. Invite-only: signup
 * without a valid code is rejected by the engine ("Invalid invite code").
 */
export default function SignupPage() {
  const router = useRouter();
  const { refresh } = useAuth();
  const [name, setName] = React.useState("");
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [inviteCode, setInviteCode] = React.useState("");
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
      await engine.signup({
        name: name.trim() || undefined,
        email: email.trim(),
        password,
        inviteCode: inviteCode.trim(),
      });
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
      title="Create your account"
      subtitle="Lyra is invite-only during the private preview."
      footer={
        <>
          Already have an account?{" "}
          <Link href="/login" className="text-accent hover:underline">
            Sign in
          </Link>
        </>
      }
    >
      <form onSubmit={submit} className="flex flex-col gap-4">
        <AuthField
          label="Name"
          type="text"
          autoComplete="name"
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Ada Lovelace"
        />
        <AuthField
          label="Email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@example.com"
        />
        <AuthField
          label="Password"
          type="password"
          autoComplete="new-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="At least 8 characters"
        />
        <AuthField
          label="Invite code"
          type="text"
          required
          value={inviteCode}
          onChange={(e) => setInviteCode(e.target.value)}
          placeholder="Paste your invite code"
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
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : "Create account"}
        </Button>
      </form>
    </AuthShell>
  );
}
