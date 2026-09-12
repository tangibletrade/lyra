"use client";
import * as React from "react";
import { Upload, Loader2, Film, Trash2, Sparkles, RefreshCw, Scissors, Clapperboard } from "lucide-react";
import { toast } from "sonner";
import { engine, EngineError, type EngineAsset, type MovesProfile } from "@/lib/engine-client";
import { absoluteUrl } from "@/lib/config";
import { useEditorStore } from "@/state/editor-store";
import { Button } from "@/components/ui/button";

/**
 * Reference tab (Wave 5). Upload or mark videos as style references. Reference
 * assets use `isReference` and are excluded from the Footage/Assets tab. Shows
 * the AI style report (from GET /reference-report) for the selected reference.
 * "Reference videos guide the AI's style — they never appear on your timeline."
 */
export function ReferencePanel() {
  const projectId = useEditorStore((s) => s.projectId);
  const assets = useEditorStore((s) => s.assets);
  const setAssets = useEditorStore((s) => s.setAssets);
  const applyAssetUpdate = useEditorStore((s) => s.applyAssetUpdate);
  const runOps = useEditorStore((s) => s.runOps);

  const [uploading, setUploading] = React.useState(false);
  const [dragOver, setDragOver] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);

  const references = assets.filter((a) => a.isReference);
  const nonReferences = assets.filter((a) => !a.isReference && a.kind === "video");

  const uploadRefs = async (files: File[]) => {
    if (!projectId || files.length === 0) return;
    setUploading(true);
    try {
      const created = await engine.uploadAssets(projectId, files);
      const map = new Map(assets.map((a) => [a.id, a]));
      for (const a of created) map.set(a.id, { ...a, isReference: true });
      setAssets([...map.values()]);
      // Mark each as reference on the server.
      await Promise.all(
        created.map((a) =>
          engine.setAssetReference(projectId, a.id, true).catch(() => {}),
        ),
      );
      toast.success(`Added ${created.length} reference${created.length > 1 ? "s" : ""}`);
    } catch {
      toast.error("Upload failed — is the engine running?");
    } finally {
      setUploading(false);
    }
  };

  const toggleReference = async (asset: EngineAsset, isRef: boolean) => {
    if (!projectId) return;
    try {
      const { asset: updated } = await engine.setAssetReference(
        projectId,
        asset.id,
        isRef,
      );
      applyAssetUpdate(updated);
    } catch {
      toast.error("Update failed");
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-line-0 px-3 py-2">
        <span className="micro-label">
          Reference
        </span>
        <p className="mt-1 text-[11px] leading-snug text-ink-2">
          Reference videos guide the AI&apos;s style — they never appear on your
          timeline.
        </p>
      </div>

      <div
        className={`m-3 flex flex-col items-center gap-2 rounded-card border border-dashed p-4 text-center transition-colors ${
          dragOver ? "border-accent bg-accent-dim" : "border-line-1"
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          uploadRefs(Array.from(e.dataTransfer.files));
        }}
      >
        {uploading ? (
          <Loader2 className="h-5 w-5 animate-spin text-ink-1" />
        ) : (
          <Upload className="h-5 w-5 text-ink-2" />
        )}
        <p className="text-xs text-ink-2">Drop a reference video</p>
        <Button size="sm" variant="outline" onClick={() => inputRef.current?.click()}>
          Upload reference
        </Button>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept="video/*"
          className="hidden"
          onChange={(e) => {
            uploadRefs(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
        {references.length === 0 && (
          <p className="mt-2 text-center text-xs text-ink-2">
            No references yet
          </p>
        )}
        <div className="flex flex-col gap-2">
          {references.map((a) => (
            <ReferenceCard
              key={a.id}
              asset={a}
              projectId={projectId}
              runOps={runOps}
              onUnmark={() => toggleReference(a, false)}
            />
          ))}
        </div>

        {nonReferences.length > 0 && (
          <div className="mt-4">
            <div className="micro-label mb-1.5">
              Mark existing footage as reference
            </div>
            <div className="flex flex-col gap-1.5">
              {nonReferences.map((a) => (
                <button
                  key={a.id}
                  onClick={() => toggleReference(a, true)}
                  className="flex items-center gap-2 rounded-control border border-line-0 bg-bg-2 px-2 py-1.5 text-left hover:border-line-1"
                >
                  <Film className="h-3.5 w-3.5 shrink-0 text-ink-2" />
                  <span className="min-w-0 flex-1 truncate text-[11px] text-ink-1">
                    {a.filename}
                  </span>
                  <Sparkles className="h-3 w-3 shrink-0 text-ai" />
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ReferenceCard({
  asset,
  projectId,
  runOps,
  onUnmark,
}: {
  asset: EngineAsset;
  projectId: string | null;
  runOps: (ops: Array<{ op: string; args: Record<string, unknown> }>) => Promise<void>;
  onUnmark: () => void;
}) {
  const thumb = absoluteUrl(asset.thumbUrl);
  const [report, setReport] = React.useState<string | null>(null);
  const [moves, setMoves] = React.useState<MovesProfile | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [open, setOpen] = React.useState(false);
  const [matchingPacing, setMatchingPacing] = React.useState(false);
  // Two-stage local progress: the server call is one round trip, but "plan"
  // (storyboard + scoring) and "apply" (runOps against the timeline) are
  // distinct enough waits that a single spinner would read as hung.
  const [draftStage, setDraftStage] = React.useState<"planning" | "applying" | null>(null);

  const loadReport = async () => {
    if (!projectId || report != null) {
      setOpen((o) => !o);
      return;
    }
    setLoading(true);
    setOpen(true);
    try {
      const r = await engine.referenceReport(projectId, asset.id);
      setReport(r.report);
    } catch {
      setReport("Style report unavailable — see the analysis state above.");
    } finally {
      setLoading(false);
    }
    // Best-effort — a reference with no shots/clip frames yet just gets no
    // moves block, same as the report's own "Moves:" section.
    try {
      const m = await engine.referenceMoves(projectId, asset.id);
      setMoves(m.profile);
    } catch {
      setMoves(null);
    }
  };

  // A reference with no tags/scene cuts produces a report full of "analysis has
  // not run" — which used to be a dead end, since analysis only ever ran once at
  // upload. Surface the state and let the user re-run it.
  const analysisState = asset.analysis?.state;
  const busy = analysisState === "queued" || analysisState === "running";
  const unanalysed = !busy && (asset.tags?.length ?? 0) === 0;

  // No scene-cut data means buildStoryboard has nothing to derive shots from —
  // check it client-side so the control disables with a stated reason instead
  // of firing and taking a 422 (NO_REFERENCE_RHYTHM) round trip.
  const noSceneCuts = !asset.sceneCuts || asset.sceneCuts.length === 0;

  // The selection half of reference-driven editing: cut the user's OWN footage
  // into a rough draft matching this reference's shot count/order/durations —
  // the only path from an empty timeline to a populated one without
  // hand-placing every clip first. Ops go through runOps so the whole draft
  // lands as one undo, same as Captions/Brand/Match pacing.
  const buildDraft = async () => {
    if (!projectId) return;
    setDraftStage("planning");
    try {
      const { ops, shotCount } = await engine.planDraft(projectId, { assetId: asset.id });
      setDraftStage("applying");
      await runOps(ops);
      toast.success(`Built a ${shotCount}-shot draft from ${asset.filename}.`);
    } catch (e) {
      // Each failure mode gets its own readable message, same pattern as
      // matchPacing below.
      if (e instanceof EngineError) {
        if (e.code === "NO_REFERENCE") {
          toast.error("No analyzed reference video — mark one and run analysis first.");
        } else if (e.code === "NO_REFERENCE_RHYTHM") {
          toast.error("This reference has no scene-cut data yet — run analysis on it first.");
        } else if (e.code === "NO_FOOTAGE") {
          toast.error("No analyzed footage on this project to cut the draft from.");
        } else if (e.code === "NOTHING_TO_PLACE") {
          toast.error("No footage span could be matched to any reference shot.");
        } else {
          toast.error(e.message || "Could not build draft");
        }
      } else {
        toast.error("Could not build draft");
      }
    } finally {
      setDraftStage(null);
    }
  };

  const reanalyze = async () => {
    if (!projectId) return;
    try {
      await engine.analyzeAsset(projectId, asset.id);
      setReport(null); // force a rebuild next time it is opened
      toast.message(`Re-analyzing ${asset.filename}…`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not start analysis");
    }
  };

  // The cut half of reference-driven editing: retime the timeline's placed
  // clips toward this reference's measured median shot length. Ops go through
  // runOps so the whole retime lands as one undo, same as Captions/Brand.
  const matchPacing = async () => {
    if (!projectId) return;
    setMatchingPacing(true);
    try {
      const { ops, changes, secondsRemoved, targetShotLength } =
        await engine.planPacing(projectId, { assetId: asset.id });
      await runOps(ops);
      toast.success(
        `Retimed ${changes.length} clip${changes.length === 1 ? "" : "s"} toward ` +
          `${targetShotLength}s shots — ${secondsRemoved}s removed.`,
      );
    } catch (e) {
      // Each planPacing failure mode gets its own readable message rather than
      // a generic "could not match pacing" — the fix differs per code.
      if (e instanceof EngineError) {
        if (e.code === "NO_REFERENCE") {
          toast.error("No analyzed reference video — mark one and run analysis first.");
        } else if (e.code === "NO_REFERENCE_RHYTHM") {
          toast.error("This reference has no scene-cut data yet — run analysis on it first.");
        } else if (e.code === "NOTHING_TO_TIGHTEN") {
          toast.error("Every placed clip is already at or under the reference's pace.");
        } else {
          toast.error(e.message || "Could not match reference pacing");
        }
      } else {
        toast.error("Could not match reference pacing");
      }
    } finally {
      setMatchingPacing(false);
    }
  };

  return (
    <div className="rounded-card border border-line-0 bg-bg-2">
      <div className="flex items-center gap-2 p-2">
        <div className="flex h-10 w-14 shrink-0 items-center justify-center overflow-hidden rounded-control bg-bg-1">
          {thumb ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={thumb} alt="" className="h-full w-full object-cover" />
          ) : (
            <Film className="h-4 w-4 text-ink-1" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium text-ink-0">
            {asset.filename}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={loadReport}
              className="text-[11px] text-ai hover:text-ai-dim"
            >
              {open ? "Hide style report" : "View AI style report"}
            </button>
            {busy ? (
              <span className="flex items-center gap-1 text-[11px] text-ink-2">
                <Loader2 className="h-3 w-3 animate-spin" />
                {analysisState === "queued" ? "queued" : "analyzing…"}
              </span>
            ) : unanalysed ? (
              <button
                onClick={() => void reanalyze()}
                className="flex items-center gap-1 text-[11px] text-warn hover:underline"
                title="This reference has no tags or scene data — the style report will be empty until analysis runs."
              >
                <RefreshCw className="h-3 w-3" /> not analyzed — run analysis
              </button>
            ) : null}
          </div>
          {/* The answer to "how do I know the style is applied?" — these are the
              exact colours captions will take from this reference. */}
          {asset.palette && (
            <div
              className="mt-1 flex items-center gap-1"
              title={`Captions use these colours — text ${asset.palette.text}, highlight ${asset.palette.accent}, outline ${asset.palette.background}`}
            >
              {asset.palette.colors.slice(0, 6).map((c) => (
                <span
                  key={c}
                  className="h-3 w-3 rounded-full border border-line-1"
                  style={{ backgroundColor: c }}
                />
              ))}
              <span className="ml-1 text-[10px] text-ink-2">
                drives caption colour
              </span>
            </div>
          )}
        </div>
        <button
          onClick={() => void buildDraft()}
          disabled={draftStage !== null || noSceneCuts}
          className="flex shrink-0 items-center gap-1 rounded-control border border-line-0 px-1.5 py-1 text-[11px] text-ink-1 hover:border-line-1 disabled:opacity-50"
          title={
            noSceneCuts
              ? "This reference has no scene-cut data yet — run analysis on it first."
              : "Cut your own footage into a rough draft matching this reference's shots"
          }
        >
          {draftStage ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <Clapperboard className="h-3 w-3" />
          )}
          {draftStage === "planning"
            ? "Storyboarding…"
            : draftStage === "applying"
              ? "Placing clips…"
              : "Build draft"}
        </button>
        <button
          onClick={() => void matchPacing()}
          disabled={matchingPacing}
          className="flex shrink-0 items-center gap-1 rounded-control border border-line-0 px-1.5 py-1 text-[11px] text-ink-1 hover:border-line-1 disabled:opacity-50"
          title="Retime placed clips toward this reference's cutting rhythm"
        >
          {matchingPacing ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <Scissors className="h-3 w-3" />
          )}
          Match pacing
        </button>
        <button
          onClick={onUnmark}
          className="rounded-control p-1 text-ink-2 hover:bg-danger/20 hover:text-danger"
          aria-label="Unmark reference"
          title="Remove from references"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
      {open && (
        <div className="border-t border-line-0 px-2.5 py-2">
          {loading ? (
            <div className="flex items-center gap-1.5 text-[11px] text-ink-2">
              <Loader2 className="h-3 w-3 animate-spin" /> building report…
            </div>
          ) : (
            <pre className="whitespace-pre-wrap break-words text-[11px] leading-snug text-ink-1">
              {report}
            </pre>
          )}
          {moves && moves.lines.length > 0 && (
            <ul className="mt-2 list-disc space-y-0.5 pl-4 text-[11px] text-ink-1">
              {moves.lines.map((l, i) => (
                <li key={i}>{l}</li>
              ))}
              {moves.suggest.punchIns && (
                <li className="text-ink-2">
                  Match punch-ins: cadence {moves.suggest.punchIns.cadence}s, intensity{" "}
                  {moves.suggest.punchIns.intensity}.
                </li>
              )}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
