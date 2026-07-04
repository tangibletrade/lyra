"use client";
import * as React from "react";
import { FileText } from "lucide-react";
import type { Item } from "@lyra/timeline";
import { useEditorStore } from "@/state/editor-store";
import { formatTimecode } from "@/lib/format";
import type { EngineAsset } from "@/lib/engine-client";

/**
 * "Transcript" tab. Asset meta may contain
 * `transcript: {text, utterances: [{start, end, text, words: [...]}]}` (added
 * by the AI pipeline after upload). Pick a video/audio asset that has one and
 * click an utterance to seek: if the asset is placed on the timeline the
 * playhead jumps to `item.start + (utterance.start - trimStart)` of the FIRST
 * item using that asset; otherwise it seeks to the raw utterance time.
 */

interface TranscriptWord {
  text: string;
  start: number;
  end: number;
}
interface TranscriptUtterance {
  start: number;
  end: number;
  text: string;
  words?: TranscriptWord[];
}
interface Transcript {
  text?: string;
  utterances: TranscriptUtterance[];
}

function parseTranscript(t: unknown): Transcript | null {
  if (!t || typeof t !== "object") return null;
  const obj = t as Record<string, unknown>;
  const rawUtts = Array.isArray(obj.utterances) ? obj.utterances : [];
  const utterances = rawUtts.filter(
    (u): u is TranscriptUtterance =>
      !!u &&
      typeof u === "object" &&
      typeof (u as TranscriptUtterance).start === "number" &&
      typeof (u as TranscriptUtterance).end === "number" &&
      typeof (u as TranscriptUtterance).text === "string",
  );
  if (utterances.length === 0 && typeof obj.text !== "string") return null;
  return {
    text: typeof obj.text === "string" ? obj.text : undefined,
    utterances,
  };
}

export function TranscriptPanel() {
  const assets = useEditorStore((s) => s.assets);
  const project = useEditorStore((s) => s.project);
  const setPlayhead = useEditorStore((s) => s.setPlayhead);

  const withTranscript = React.useMemo(
    () =>
      assets
        .filter((a) => a.kind === "video" || a.kind === "audio")
        .map((a) => ({ asset: a, transcript: parseTranscript(a.transcript) }))
        .filter(
          (x): x is { asset: EngineAsset; transcript: Transcript } =>
            x.transcript !== null,
        ),
    [assets],
  );

  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const selected =
    withTranscript.find((x) => x.asset.id === selectedId) ?? withTranscript[0];

  if (withTranscript.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-4 text-center">
        <FileText className="h-6 w-6 text-zinc-700" />
        <p className="text-xs text-zinc-500">No transcript yet</p>
        <p className="text-[11px] text-zinc-600">
          Upload a video or audio file — transcripts appear here once the AI
          pipeline has processed the speech.
        </p>
      </div>
    );
  }

  const seekTo = (utt: TranscriptUtterance) => {
    if (!selected) return;
    let target = utt.start;
    if (project) {
      const placed = project.tracks
        .flatMap((t) => t.items)
        .filter(
          (i): i is Item & { assetId: string } =>
            (i.type === "video" || i.type === "audio") &&
            (i as { assetId?: string }).assetId === selected.asset.id,
        )
        .sort((a, b) => a.start - b.start);
      const first = placed[0];
      if (first) {
        const trimStart =
          "trimStart" in first
            ? ((first as { trimStart?: number }).trimStart ?? 0)
            : 0;
        target = first.start + (utt.start - trimStart);
      }
    }
    setPlayhead(Math.max(0, target));
  };

  const fps = project?.fps ?? 30;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {withTranscript.length > 1 && (
        <div className="shrink-0 border-b border-zinc-800 p-2">
          <select
            value={selected?.asset.id ?? ""}
            onChange={(e) => setSelectedId(e.target.value)}
            className="h-7 w-full rounded border border-zinc-700 bg-zinc-950 px-2 text-xs text-zinc-200 outline-none focus:border-violet-500"
          >
            {withTranscript.map((x) => (
              <option key={x.asset.id} value={x.asset.id}>
                {x.asset.filename}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {selected && selected.transcript.utterances.length === 0 && (
          <p className="p-2 text-xs text-zinc-500">
            {selected.transcript.text ?? "Transcript has no utterances."}
          </p>
        )}
        <div className="flex flex-col gap-1">
          {selected?.transcript.utterances.map((u, i) => (
            <button
              key={i}
              onClick={() => seekTo(u)}
              className="group rounded-md border border-transparent px-2 py-1.5 text-left transition-colors hover:border-zinc-700 hover:bg-zinc-800/60"
              title="Seek playhead here"
            >
              <span className="mr-2 font-mono text-[10px] text-violet-400/80">
                {formatTimecode(u.start, fps)}
              </span>
              <span className="text-xs leading-snug text-zinc-300 group-hover:text-zinc-100">
                {u.text}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
