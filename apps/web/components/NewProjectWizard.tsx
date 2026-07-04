"use client";
import * as React from "react";
import { X, Loader2, Check, Upload, FileVideo } from "lucide-react";
import {
  STYLE_PRESETS,
  TEMPLATE_PRESETS,
  type StylePreset as TStyle,
  type TemplatePreset as TTemplate,
} from "@lyra/timeline";
import { engine } from "@/lib/engine-client";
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
  const [refFiles, setRefFiles] = React.useState<File[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Reset state whenever the wizard opens.
  React.useEffect(() => {
    if (open) {
      setName("Untitled project");
      setTemplateName(null);
      setStyleName(null);
      setRefFiles([]);
      setBusy(false);
      setError(null);
    }
  }, [open]);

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
      const { project } = await engine.createProject({
        name: name.trim() || "Untitled project",
        template: templateName ?? undefined,
        styleName: styleName ?? undefined,
      });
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
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-950 shadow-2xl">
        {/* header */}
        <div className="flex items-center justify-between border-b border-zinc-800 px-6 py-4">
          <div>
            <h2 className="text-lg font-semibold text-zinc-100">New project</h2>
            <p className="text-xs text-zinc-500">
              Both a template and a style are optional — pick what fits, or skip
              entirely.
            </p>
          </div>
          <button
            onClick={() => !busy && onClose()}
            className="text-zinc-400 hover:text-zinc-200"
            aria-label="Close"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* body (scrolls) */}
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 py-5">
          {/* Template grid */}
          <section>
            <SectionHeading
              title="Format"
              hint="Canvas size & frame rate"
              onClear={templateName ? () => setTemplateName(null) : undefined}
            />
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {TEMPLATE_PRESETS.map((t) => (
                <TemplateCard
                  key={t.name}
                  template={t}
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
              className="h-9 w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 text-sm text-zinc-100 outline-none focus:border-violet-500"
              placeholder="Project name"
            />
          </section>

          {error && (
            <p className="rounded-md border border-red-900/60 bg-red-950/40 px-3 py-2 text-xs text-red-300">
              {error}
            </p>
          )}
        </div>

        {/* footer */}
        <div className="flex items-center justify-between border-t border-zinc-800 px-6 py-4">
          <div className="text-xs text-zinc-500">
            {style ? (
              <>Preview reflects <span className="text-zinc-300">{style.name}</span></>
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
        <h3 className="text-sm font-medium text-zinc-200">{title}</h3>
        {hint && <span className="text-xs text-zinc-500">{hint}</span>}
      </div>
      {onClear && (
        <button
          onClick={onClear}
          className="text-xs text-zinc-500 hover:text-zinc-300"
        >
          Clear
        </button>
      )}
    </div>
  );
}

function TemplateCard({
  template,
  selected,
  onSelect,
}: {
  template: TTemplate;
  selected: boolean;
  onSelect: () => void;
}) {
  const { width, height, fps } = template.canvas;
  const ratio = width / height;
  // Mini aspect-ratio swatch.
  const swW = ratio >= 1 ? 40 : 40 * ratio;
  const swH = ratio >= 1 ? 40 / ratio : 40;
  return (
    <button
      onClick={onSelect}
      className={cn(
        "relative flex items-center gap-3 rounded-lg border p-3 text-left transition-colors",
        selected
          ? "border-violet-500 bg-violet-500/10"
          : "border-zinc-800 bg-zinc-900/60 hover:border-zinc-700",
      )}
    >
      {selected && (
        <Check className="absolute right-2 top-2 h-3.5 w-3.5 text-violet-400" />
      )}
      <div
        className="flex shrink-0 items-center justify-center rounded border border-zinc-600 bg-zinc-800"
        style={{ width: 40, height: 40 }}
      >
        <div
          className="rounded-sm bg-zinc-500"
          style={{ width: swW, height: swH }}
        />
      </div>
      <div className="min-w-0">
        <div className="truncate text-sm font-medium text-zinc-100">
          {template.name}
        </div>
        <div className="text-[11px] text-zinc-500">
          {width}×{height} · {fps}fps
        </div>
      </div>
    </button>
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
        "relative flex flex-col overflow-hidden rounded-lg border text-left transition-colors",
        selected
          ? "border-violet-500 ring-1 ring-violet-500/40"
          : "border-zinc-800 hover:border-zinc-700",
      )}
    >
      {selected && (
        <Check className="absolute right-2 top-2 z-10 h-3.5 w-3.5 text-violet-400" />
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
      <div className="flex items-center justify-between border-t border-zinc-800 bg-zinc-900/80 px-3 py-2">
        <span className="truncate text-xs font-medium text-zinc-200">
          {style.name}
        </span>
        <span className="flex shrink-0 gap-1">
          {[c.background, c.text, c.accent, c.captionHighlight].map((col, i) => (
            <span
              key={i}
              className="h-3 w-3 rounded-full border border-zinc-700"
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
        "flex cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed px-4 py-6 text-center transition-colors",
        drag ? "border-violet-500 bg-violet-500/5" : "border-zinc-700 hover:border-zinc-600",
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
      <Upload className="h-5 w-5 text-zinc-500" />
      {files.length === 0 ? (
        <p className="text-xs text-zinc-500">
          Drop a reference video, or click to browse
        </p>
      ) : (
        <div className="flex flex-wrap justify-center gap-2">
          {files.map((f, i) => (
            <span
              key={i}
              className="flex items-center gap-1 rounded-full bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-300"
            >
              <FileVideo className="h-3 w-3" /> {f.name}
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onChange(files.filter((_, j) => j !== i));
                }}
                className="ml-1 text-zinc-500 hover:text-zinc-200"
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
