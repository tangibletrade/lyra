"use client";
import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { Loader2, PlugZap, ArrowLeft } from "lucide-react";
import { engine } from "@/lib/engine-client";
import { Button } from "@/components/ui/button";
import { ThumbnailStudio } from "@/components/thumbnail/ThumbnailStudio";
import { RequireAuth } from "@/state/auth-context";

export default function ThumbnailPage({ params }: { params: { id: string } }) {
  return (
    <RequireAuth>
      <ThumbnailContent params={params} />
    </RequireAuth>
  );
}

function ThumbnailContent({ params }: { params: { id: string } }) {
  const id = params.id;
  const q = useQuery({
    queryKey: ["project", id],
    queryFn: () => engine.getProject(id),
    retry: 1,
  });

  if (q.isLoading) {
    return (
      <div className="flex h-screen items-center justify-center gap-2 bg-bg-0 text-ink-2">
        <Loader2 className="h-5 w-5 animate-spin" /> Loading thumbnail studio…
      </div>
    );
  }

  if (q.isError || !q.data) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 bg-bg-0 text-center">
        <PlugZap className="h-8 w-8 text-ink-2" />
        <p className="text-ink-1">Couldn’t load this project</p>
        <Link href="/">
          <Button variant="ghost">
            <ArrowLeft className="h-4 w-4" /> Projects
          </Button>
        </Link>
      </div>
    );
  }

  return (
    <ThumbnailStudio
      projectId={id}
      project={q.data.project}
      initialAssets={q.data.assets}
    />
  );
}
