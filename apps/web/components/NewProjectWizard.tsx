"use client";
import * as React from "react";
import { X, Loader2, Check, Upload, FileVideo, LayoutTemplate, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  STYLE_PRESETS,
  TEMPLATE_PRESETS,
  type StylePreset as TStyle,
  type TemplatePreset as TTemplate,
} from "@lyra/timeline";
import { engine, type UserTemplateSummary } from "@/lib/engine-client";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Vyra-style Project Setup wizard shown on "New Project". Both a Template
 * (canvas/format) and a Style (fonts/colors) are OPTIONAL — the user can pick
 * what fits or skip entirely. Reference footage can be dropped here; it is
 * uploaded after the project is created and marked as a style reference (it
 * never appears on the timeline). Finally a name, then create + navigate.
 */

export function NewProjectWizard({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (projectId: string) => void;
}) {
  const [name, setName] = React.useState("Untitled project");
  const [templateName, setTemplateName] = React.useState<string | null>(null);
  const [styleName, setStyleName] = React.useState<string | null>(null);
  const [userTemplateId, setUserTemplateId] = React.useState<string | null>(null);
  const [myTemplates, setMyTemplates] = React.useState<UserTemplateSummary[]>([]);
  const [refFiles, setRefFiles] = React.useState<File[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Reset state whenever the wizard opens, and (re)load the user's templates.
  React.useEffect(() => {
    if (open) {
      setName("Untitled project");
      setTemplateName(null);
      setStyleName(null);
      setUserTemplateId(null);
      setRefFiles([]);
      setBusy(false);
      setError(null);
      engine
        .listMyTemplates()
        .then((r) => setMyTemplates(r.templates))
        .catch(() => setMyTemplates([]));
    }
  }, [open]);

  const deleteTemplate = async (id: string) => {
    try {
      await engine.deleteTemplate(id);
      setMyTemplates((prev) => prev.filter((t) => t.id !== id));
      if (userTemplateId === id) setUserTemplateId(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not delete template");
    }
  };

  React.useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, busy]);

  if (!open) return null;

  const style = styleName
    ? STYLE_PRESETS.find((s) => s.name === styleName)
    : undefined;

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      // A selected user template rebuilds the whole doc (structure/style/canvas)
      // so the preset template/style are ignored in that path.
      const { project } = await engine.createProject(
        userTemplateId
          ? {
              name: name.trim() || "Untitled project",
              userTemplateId,
            }
          : {
              name: name.trim() || "Untitled project",
              template: templateName ?? undefined,
              styleName: styleName ?? undefined,
            },
      );
      // Upload reference footage (best-effort) and mark as references.
      if (refFiles.length) {
        try {
          const uploaded = await engine.uploadAssets(project.id, refFiles);
          await Promise.all(
            uploaded.map((a) =>
              engine.setAssetReference(project.id, a.id, true).catch(() => {}),
            ),
          );
        } catch {
          /* reference upload is non-fatal */
        }
      }
      onCreated(project.id);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Could not create project — is the engine running?",
      );
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-modal border border-hairline bg-bg-1 shadow-float">
        {/* header */}
        <div className="flex items-center justify-between border-b border-hairline px-6 py-4">
          <div>
            <h2 className="text-lg font-semibold text-ink-0">New project</h2>
            <p className="text-xs text-ink-2">
              Both a template and a style are optional — pick what fits, or skip
              entirely.
            </p>
          </div>
          <button
            onClick={() => !busy && onClose()}
            className="text-ink-1 hover:text-ink-0"
            aria-label="Close"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* body (scrolls) */}
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-5">
          {/* My templates (saved via "Save as Template") */}
          {myTemplates.length > 0 && (
            <section>
              <SectionHeading
                title="My templates"
                hint="Your saved layouts — media slots start empty and need filling"
                onClear={userTemplateId ? () => setUserTemplateId(null) : undefined}
              />
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {myTemplates.map((t) => (
                  <UserTemplateCard
                    key={t.id}
                    template={t}
                    selected={userTemplateId === t.id}
                    onSelect={() => {
                      const next = userTemplateId === t.id ? null : t.id;
                      setUserTemplateId(next);
                      // A user template supersedes preset template/style.
                      if (next) {
                        setTemplateName(null);
                        setStyleName(null);
                      }
                    }}
                    onDelete={() => void deleteTemplate(t.id)}
                  />
                ))}
              </div>
              {userTemplateId && (
                <p className="mt-2 text-[11px] text-ink-2">
                  Media slots in this template are empty — after creating, add your
                  footage from the Assets panel to fill them.
                </p>
              )}
            </section>
          )}

          {/* Template grid */}
          <section>
            <SectionHeading
              title="Format"
              hint="Canvas size & frame rate"
              onClear={templateName ? () => setTemplateName(null) : undefined}
            />
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {TEMPLATE_PRESETS.map((t, i) => (
                <TemplateCard
                  key={t.name}
                  template={t}
                  index={i}
                  selected={templateName === t.name}
                  onSelect={() =>
                    setTemplateName(templateName === t.name ? null : t.name)
                  }
                />
              ))}
            </div>
          </section>

          {/* Style grid */}
          <section>
            <SectionHeading
              title="Style"
              hint="Fonts & colors applied project-wide"
              onClear={styleName ? () => setStyleName(null) : undefined}
            />
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {STYLE_PRESETS.map((s) => (
                <StyleCard
                  key={s.name}
                  style={s}
                  selected={styleName === s.name}
                  onSelect={() =>
                    setStyleName(styleName === s.name ? null : s.name)
                  }
                />
              ))}
            </div>
          </section>

          {/* Reference dropzone */}
          <section>
            <SectionHeading
              title="Reference footage (optional)"
              hint="Guides the AI's style — never appears on your timeline"
            />
            <ReferenceDropzone files={refFiles} onChange={setRefFiles} />
          </section>

          {/* Name */}
          <section>
            <SectionHeading title="Name" />
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !busy) create();
              }}
              className="h-9 w-full rounded-control border border-line-1 bg-bg-2 px-3 text-sm text-ink-0 outline-none"
              placeholder="Project name"
            />
          </section>

          {error && (
            <p className="rounded-control border border-danger/60 bg-danger/10 px-3 py-2 text-xs text-danger">
              {error}
            </p>
          )}
        </div>

        {/* footer */}
        <div className="flex items-center justify-between border-t border-hairline px-6 py-4">
          <div className="text-xs text-ink-2">
            {style ? (
              <>Preview reflects <span className="text-ink-1">{style.name}</span></>
            ) : (
              "No style selected — Lyra's default look will be used."
            )}
          </div>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => !busy && onClose()} disabled={busy}>
              Cancel
            </Button>
            <Button variant="primary" onClick={create} disabled={busy}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              Create project
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function SectionHeading({
  title,
  hint,
  onClear,
}: {
  title: string;
  hint?: string;
  onClear?: () => void;
}) {
  return (
    <div className="mb-2 flex items-baseline justify-between">
      <div className="flex items-baseline gap-2">
        <h3 className="text-sm font-medium text-ink-1">{title}</h3>
        {hint && <span className="text-xs text-ink-2">{hint}</span>}
      </div>
      {onClear && (
        <button
          onClick={onClear}
          className="text-xs text-ink-2 hover:text-ink-1"
        >
          Clear
        </button>
      )}
    </div>
  );
}

function TemplateCard({
  template,
  index,
  selected,
  onSelect,
}: {
  template: TTemplate;
  index: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const { width, height, fps } = template.canvas;
  const ratio = width / height;
  // Mini aspect-ratio swatch.
  const swW = ratio >= 1 ? 40 : 40 * ratio;
  const swH = ratio >= 1 ? 40 / ratio : 40;
  // THE ONE BOLD MOMENT — the first row of format cards settles in on open.
  const settle =
    index < 4 ? `lyra-settle lyra-settle-${index + 1}` : "";
  return (
    <button
      onClick={onSelect}
      className={cn(
        "relative flex items-center gap-3 rounded-card border p-3 text-left transition-colors duration-[120ms] ease-out",
        settle,
        selected
          ? "border-[1.5px] border-accent bg-accent-dim"
          : "border-hairline bg-bg-2 hover:border-line-1",
      )}
    >
      {selected && (
        <Check className="absolute right-2 top-2 h-3.5 w-3.5 text-accent" />
      )}
      <div
        className="flex shrink-0 items-center justify-center rounded-control border border-line-1 bg-bg-3"
        style={{ width: 40, height: 40 }}
      >
        <div
          className="rounded-sm bg-ink-2"
          style={{ width: swW, height: swH }}
        />
      </div>
      <div className="min-w-0">
        <div className="truncate text-sm font-medium text-ink-0">
          {template.name}
        </div>
        <div className="text-[11px] text-ink-2 font-mono tabular-nums">
          {width}×{height} · {fps}fps
        </div>
      </div>
    </button>
  );
}

/** A saved user template card — shows name, canvas, and empty-slot count. */
function UserTemplateCard({
  template,
  selected,
  onSelect,
  onDelete,
}: {
  template: UserTemplateSummary;
  selected: boolean;
  onSelect: () => void;
  onDelete: () => void;
}) {
  const { width, height, fps, slotCount } = template;
  return (
    <div
      className={cn(
        "group relative flex items-center gap-3 rounded-card border p-3 text-left transition-colors duration-[120ms] ease-out",
        selected
          ? "border-[1.5px] border-accent bg-accent-dim"
          : "border-hairline bg-bg-2 hover:border-line-1",
      )}
    >
      {selected && (
        <Check className="absolute right-2 top-2 h-3.5 w-3.5 text-accent" />
      )}
      <button
        onClick={onSelect}
        className="flex min-w-0 flex-1 items-center gap-3 text-left"
      >
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-control border border-line-1 bg-bg-3 text-ink-2">
          <LayoutTemplate className="h-4 w-4" />
        </div>
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-ink-0" title={template.name}>
            {template.name}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-ink-2">
            {width}×{height} · {fps}fps
          </div>
          <div className="text-[11px] text-ink-2">
            {slotCount} media slot{slotCount === 1 ? "" : "s"}
          </div>
        </div>
      </button>
      <button
        onClick={(e) => {
          e.stopPropagation();
          onDelete();
        }}
        title="Delete template"
        className="absolute bottom-2 right-2 text-ink-2 opacity-0 transition-opacity hover:text-danger group-hover:opacity-100"
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

/** Live style preview card — heading/body/caption samples + color dots. */
function StyleCard({
  style,
  selected,
  onSelect,
}: {
  style: TStyle;
  selected: boolean;
  onSelect: () => void;
}) {
  const c = style.colors;
  return (
    <button
      onClick={onSelect}
      title={style.description}
      className={cn(
        "relative flex flex-col overflow-hidden rounded-card border text-left transition-colors duration-[120ms] ease-out",
        selected
          ? "border-[1.5px] border-accent"
          : "border-hairline hover:border-line-1",
      )}
    >
      {selected && (
        <Check className="absolute right-2 top-2 z-10 h-3.5 w-3.5 text-accent" />
      )}
      {/* live preview */}
      <div
        className="flex h-24 flex-col justify-center gap-1 px-3 py-2"
        style={{ background: c.background, color: c.text }}
      >
        <div
          style={{ fontFamily: style.headingFont, fontSize: 16, lineHeight: 1.1 }}
          className="truncate font-bold"
        >
          Aa Heading
        </div>
        <div
          style={{ fontFamily: style.bodyFont, fontSize: 11, opacity: 0.85 }}
          className="truncate"
        >
          Body text sample
        </div>
        <div
          style={{
            fontFamily: style.bodyFont,
            fontSize: 11,
            color: c.captionHighlight,
          }}
          className="truncate font-semibold"
        >
          Caption word
        </div>
      </div>
      {/* meta row */}
      <div className="flex items-center justify-between border-t border-hairline bg-bg-2 px-3 py-2">
        <span className="truncate text-xs font-medium text-ink-1">
          {style.name}
        </span>
        <span className="flex shrink-0 gap-1">
          {[c.background, c.text, c.accent, c.captionHighlight].map((col, i) => (
            <span
              key={i}
              className="h-3 w-3 rounded-full border border-line-1"
              style={{ background: col }}
            />
          ))}
        </span>
      </div>
    </button>
  );
}

function ReferenceDropzone({
  files,
  onChange,
}: {
  files: File[];
  onChange: (files: File[]) => void;
}) {
  const inputRef = React.useRef<HTMLInputElement>(null);
  const [drag, setDrag] = React.useState(false);
  const add = (list: FileList | null) => {
    if (!list) return;
    onChange([...files, ...Array.from(list)]);
  };
  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setDrag(true);
      }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDrag(false);
        add(e.dataTransfer.files);
      }}
      onClick={() => inputRef.current?.click()}
      className={cn(
        "flex cursor-pointer flex-col items-center gap-2 rounded-card border border-dashed px-4 py-6 text-center transition-colors duration-[120ms] ease-out",
        drag ? "border-accent bg-accent-dim" : "border-line-1 hover:border-line-1",
      )}
    >
      <input
        ref={inputRef}
        type="file"
        multiple
        accept="video/*"
        className="hidden"
        onChange={(e) => add(e.target.files)}
      />
      <Upload className="h-5 w-5 text-ink-2" />
      {files.length === 0 ? (
        <p className="text-xs text-ink-2">
          Drop a reference video, or click to browse
        </p>
      ) : (
        <div className="flex flex-wrap justify-center gap-2">
          {files.map((f, i) => (
            <span
              key={i}
              className="flex items-center gap-1 rounded-full bg-bg-2 px-2.5 py-1 text-[11px] text-ink-1"
            >
              <FileVideo className="h-3 w-3" /> {f.name}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onChange(files.filter((_, j) => j !== i));
                }}
                className="ml-1 text-ink-2 hover:text-ink-0"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
