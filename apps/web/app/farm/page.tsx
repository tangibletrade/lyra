"use client";
import * as React from "react";
import Link from "next/link";
import { ArrowLeft, Sparkles } from "lucide-react";
import { FarmSetup } from "@/components/farm/FarmSetup";
import { FarmBoard } from "@/components/farm/FarmBoard";
import { RunsList } from "@/components/farm/RunsList";
import { RequireAuth } from "@/state/auth-context";

/** Wave 18 — Clip Farm: drop footage, pick personas, mine finished clips. */
export default function FarmPage() {
  return (
    <RequireAuth>
      <FarmContent />
    </RequireAuth>
  );
}

function FarmContent() {
  const [activeRunId, setActiveRunId] = React.useState<string | null>(null);

  return (
    <main className="mx-auto max-w-6xl px-6 py-10">
      <header className="mb-8 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-card bg-ai/20">
            <Sparkles className="h-5 w-5 text-ai" />
          </div>
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-ink-0">Clip Farm</h1>
            <p className="text-sm text-ink-2">
              Drop raw footage → pick personas → get finished clips.
            </p>
          </div>
        </div>
        <Link
          href="/"
          className="flex items-center gap-1.5 text-sm text-ink-2 transition-colors duration-[120ms] ease-out hover:text-ink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-control px-1"
        >
          <ArrowLeft className="h-4 w-4" />
          Projects
        </Link>
      </header>

      <div className="flex flex-col gap-6">
        <FarmSetup onRunStarted={setActiveRunId} />

        <RunsList activeRunId={activeRunId} onSelect={setActiveRunId} />

        {activeRunId ? (
          <FarmBoard runId={activeRunId} />
        ) : (
          <div className="rounded-card border border-dashed border-hairline py-16 text-center text-ink-2">
            Start a run above, or pick one from past runs.
          </div>
        )}
      </div>
    </main>
  );
}
