"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { Film, Plus, Trash2, Loader2, PlugZap, Pencil, Copy, Sparkles, Clapperboard } from "lucide-react";
import { toast } from "sonner";
import { engine, type ProjectSummary } from "@/lib/engine-client";
import { timeAgo } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Timecode } from "@/components/ui/timecode";
import { NewProjectWizard } from "@/components/NewProjectWizard";
import { RequireAuth } from "@/state/auth-context";
import { UserMenu } from "@/components/auth/UserMenu";

export default function HomePage() {
  return (
    <RequireAuth>
      <HomeContent />
    </RequireAuth>
  );
}

function HomeContent() {
  const router = useRouter();
  const qc = useQueryClient();
  const [wizardOpen, setWizardOpen] = React.useState(false);

  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: engine.listProjects,
  });

  const openWizard = () => setWizardOpen(true);
  const onCreated = (projectId: string) => {
    setWizardOpen(false);
    qc.invalidateQueries({ queryKey: ["projects"] });
    router.push(`/project/${projectId}`);
  };

  const del = useMutation({
    mutationFn: (id: string) => engine.deleteProject(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["projects"] }),
    onError: () => toast.error("Delete failed"),
  });

  const rename = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      engine.renameProject(id, name),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["projects"] }),
    onError: () => toast.error("Rename failed"),
  });

  const duplicate = useMutation({
    mutationFn: (id: string) => engine.duplicateProject(id),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      toast.success(`Duplicated as "${res.project.name}" (timeline only — assets are not copied)`);
    },
    onError: () => toast.error("Duplicate failed"),
  });

  return (
    <main className="mx-auto max-w-6xl px-6 py-10">
      <header className="mb-8 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-card bg-accent">
            <Film className="h-5 w-5 text-accent-ink" />
          </div>
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-ink-0">Lyra</h1>
            <p className="text-sm text-ink-2">Self-hosted AI video editor</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Link href="/quick">
            <Button variant="outline" title="Pick clips, get a 30s vlog — built for the phone">
              <Clapperboard className="h-4 w-4 text-accent" />
              Quick cut
            </Button>
          </Link>
          <Link href="/farm">
            <Button variant="outline">
              <Sparkles className="h-4 w-4 text-ai" />
              Clip Farm
            </Button>
          </Link>
          <Button variant="primary" onClick={openWizard}>
            <Plus className="h-4 w-4" />
            New project
          </Button>
          <UserMenu />
        </div>
      </header>

      <NewProjectWizard
        open={wizardOpen}
        onClose={() => setWizardOpen(false)}
        onCreated={onCreated}
      />

      {projects.isLoading && (
        <div className="flex items-center gap-2 text-ink-2">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading projects…
        </div>
      )}

      {projects.isError && (
        <div className="flex flex-col items-center gap-3 rounded-card border border-hairline bg-bg-1 py-16 text-center">
          <PlugZap className="h-8 w-8 text-ink-2" />
          <p className="text-ink-1">Can’t reach the engine</p>
          <p className="text-sm text-ink-2">
            Start it on <code className="font-mono text-ink-1">:3333</code>, then retry.
          </p>
          <Button variant="outline" onClick={() => projects.refetch()}>
            Retry
          </Button>
        </div>
      )}

      {projects.data && projects.data.length === 0 && (
        <div className="flex flex-col items-center gap-3 rounded-card border border-dashed border-hairline py-20 text-center">
          <Film className="h-8 w-8 text-ink-2" />
          <p className="text-ink-1">Drop footage here — or ask Claude to search your library</p>
          <Button variant="primary" onClick={openWizard}>
            <Plus className="h-4 w-4" /> Create your first project
          </Button>
        </div>
      )}

      {projects.data && projects.data.length > 0 && (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {projects.data.map((p) => (
            <ProjectCard
              key={p.id}
              project={p}
              onOpen={() => router.push(`/project/${p.id}`)}
              onDelete={() => del.mutate(p.id)}
              onRename={(name) => rename.mutate({ id: p.id, name })}
              onDuplicate={() => duplicate.mutate(p.id)}
            />
          ))}
        </div>
      )}
    </main>
  );
}

function ProjectCard({
  project,
  onOpen,
  onDelete,
  onRename,
  onDuplicate,
}: {
  project: ProjectSummary;
  onOpen: () => void;
  onDelete: () => void;
  onRename: (name: string) => void;
  onDuplicate: () => void;
}) {
  const [editing, setEditing] = React.useState(false);
  const [draft, setDraft] = React.useState(project.name);

  const commit = () => {
    setEditing(false);
    const name = draft.trim();
    if (name && name !== project.name) onRename(name);
  };

  return (
    <div
      className="lift group relative cursor-pointer overflow-hidden rounded-card border border-hairline bg-bg-1 hover:border-line-1"
      onClick={onOpen}
    >
      <div className="flex aspect-video items-center justify-center bg-bg-2">
        <Film className="h-8 w-8 text-ink-2" />
      </div>
      <div className="flex items-center justify-between p-3">
        <div className="min-w-0 flex-1">
          {editing ? (
            <input
              autoFocus
              value={draft}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                if (e.key === "Escape") {
                  setDraft(project.name);
                  setEditing(false);
                }
              }}
              className="h-6 w-full rounded-control border border-accent bg-bg-0 px-1.5 text-sm text-ink-0 outline-none"
            />
          ) : (
            <div className="truncate text-sm font-medium text-ink-0">
              {project.name}
            </div>
          )}
          <div className="mt-0.5 flex items-center gap-1 text-xs text-ink-2">
            <span className="font-mono tabular-nums">
              {project.width}×{project.height}
            </span>
            <span>·</span>
            <Timecode seconds={project.duration} />
            {project.updatedAt ? (
              <>
                <span>·</span>
                <span>{timeAgo(project.updatedAt)}</span>
              </>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center">
          <button
            onClick={(e) => {
              e.stopPropagation();
              setDraft(project.name);
              setEditing(true);
            }}
            className="rounded-control p-1.5 text-ink-2 opacity-0 transition duration-[120ms] ease-out hover:bg-bg-3 hover:text-ink-0 group-hover:opacity-100"
            aria-label="Rename project"
            title="Rename"
          >
            <Pencil className="h-4 w-4" />
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onDuplicate();
            }}
            className="rounded-control p-1.5 text-ink-2 opacity-0 transition duration-[120ms] ease-out hover:bg-bg-3 hover:text-ink-0 group-hover:opacity-100"
            aria-label="Duplicate project"
            title="Duplicate (timeline only — assets are not copied)"
          >
            <Copy className="h-4 w-4" />
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
            className="rounded-control p-1.5 text-ink-2 opacity-0 transition duration-[120ms] ease-out hover:bg-danger/20 hover:text-danger group-hover:opacity-100"
            aria-label="Delete project"
            title="Delete"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
