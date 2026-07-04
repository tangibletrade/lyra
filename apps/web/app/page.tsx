"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Film, Plus, Trash2, Loader2, PlugZap, Pencil, Copy } from "lucide-react";
import { toast } from "sonner";
import { engine, type ProjectSummary } from "@/lib/engine-client";
import { formatDuration, timeAgo } from "@/lib/format";
import { Button } from "@/components/ui/button";

export default function HomePage() {
  const router = useRouter();
  const qc = useQueryClient();

  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: engine.listProjects,
  });

  const create = useMutation({
    mutationFn: () => engine.createProject({ name: "Untitled project" }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ["projects"] });
      router.push(`/project/${res.project.id}`);
    },
    onError: () => toast.error("Could not create project — is the engine running?"),
  });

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
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-violet-600">
            <Film className="h-5 w-5 text-white" />
          </div>
          <div>
            <h1 className="text-2xl font-bold tracking-tight">Lyra</h1>
            <p className="text-sm text-zinc-500">Self-hosted AI video editor</p>
          </div>
        </div>
        <Button
          variant="primary"
          onClick={() => create.mutate()}
          disabled={create.isPending}
        >
          {create.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Plus className="h-4 w-4" />
          )}
          New project
        </Button>
      </header>

      {projects.isLoading && (
        <div className="flex items-center gap-2 text-zinc-500">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading projects…
        </div>
      )}

      {projects.isError && (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-zinc-800 bg-zinc-900/50 py-16 text-center">
          <PlugZap className="h-8 w-8 text-zinc-600" />
          <p className="text-zinc-300">Can’t reach the engine</p>
          <p className="text-sm text-zinc-500">
            Start it on <code className="text-zinc-400">:3333</code>, then retry.
          </p>
          <Button variant="outline" onClick={() => projects.refetch()}>
            Retry
          </Button>
        </div>
      )}

      {projects.data && projects.data.length === 0 && (
        <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-zinc-800 py-20 text-center">
          <Film className="h-8 w-8 text-zinc-700" />
          <p className="text-zinc-400">No projects yet</p>
          <Button variant="primary" onClick={() => create.mutate()}>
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
      className="group relative cursor-pointer overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/60 transition-colors hover:border-zinc-700"
      onClick={onOpen}
    >
      <div className="flex aspect-video items-center justify-center bg-gradient-to-br from-zinc-800/60 to-zinc-900">
        <Film className="h-8 w-8 text-zinc-700" />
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
              className="h-6 w-full rounded border border-violet-500 bg-zinc-950 px-1.5 text-sm text-zinc-100 outline-none"
            />
          ) : (
            <div className="truncate text-sm font-medium text-zinc-100">
              {project.name}
            </div>
          )}
          <div className="mt-0.5 text-xs text-zinc-500">
            {project.width}×{project.height} · {formatDuration(project.duration)}
            {project.updatedAt ? ` · ${timeAgo(project.updatedAt)}` : ""}
          </div>
        </div>
        <div className="flex shrink-0 items-center">
          <button
            onClick={(e) => {
              e.stopPropagation();
              setDraft(project.name);
              setEditing(true);
            }}
            className="rounded p-1.5 text-zinc-500 opacity-0 transition hover:bg-zinc-700/60 hover:text-zinc-200 group-hover:opacity-100"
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
            className="rounded p-1.5 text-zinc-500 opacity-0 transition hover:bg-zinc-700/60 hover:text-zinc-200 group-hover:opacity-100"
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
            className="rounded p-1.5 text-zinc-500 opacity-0 transition hover:bg-red-600/20 hover:text-red-400 group-hover:opacity-100"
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
