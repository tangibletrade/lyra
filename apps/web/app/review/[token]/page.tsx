"use client";
import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, Link2Off } from "lucide-react";
import { engine } from "@/lib/engine-client";
import { ReviewPlayer } from "@/components/review/ReviewPlayer";

/**
 * Wave 13V — public review page. No editor chrome, no auth; the token in the
 * URL is the secret. A revoked or expired link 404s → we show a dead-link card.
 */
export default function ReviewPage({
  params,
}: {
  params: { token: string };
}) {
  const token = params.token;
  const q = useQuery({
    queryKey: ["review", token],
    queryFn: () => engine.getReview(token),
    retry: 0,
  });

  if (q.isLoading) {
    return (
      <div className="flex h-screen items-center justify-center gap-2 bg-bg-0 text-ink-2">
        <Loader2 className="h-5 w-5 animate-spin" /> Loading review…
      </div>
    );
  }

  if (q.isError || !q.data) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-bg-0 text-center">
        <Link2Off className="h-8 w-8 text-ink-2" />
        <p className="text-ink-1">This review link is unavailable</p>
        <p className="max-w-sm text-sm text-ink-2">
          It may have been revoked or expired. Ask the owner for a fresh link.
        </p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-bg-0">
      <ReviewPlayer token={token} initial={q.data} />
    </div>
  );
}
