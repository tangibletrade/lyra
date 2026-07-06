import type { Project, Item, VideoItem, AudioItem, Track } from "@lyra/timeline";

/**
 * G2 — FCPXML 1.9 export.
 *
 * Pure, dependency-free timeline-doc → XML string. The result imports into both
 * DaVinci Resolve and Adobe Premiere Pro ("Import > XML / Final Cut Pro XML").
 *
 * Shape (FCPXML 1.9):
 *   <fcpxml version="1.9">
 *     <resources>
 *       <format .../>                      one project format (fps + WxH)
 *       <asset .../> ...                   one per referenced media file
 *     </resources>
 *     <library>
 *       <event>
 *         <project>
 *           <sequence>
 *             <spine>
 *               <asset-clip .../> | <gap>  main video lane, positioned by offset
 *                 <asset-clip lane="…"/>   overlapping / overlay items connect here
 *             </spine>
 *
 * ─────────────────────────── Time model ───────────────────────────
 * FCPXML times are RATIONAL, expressed as `"<num>/<den>s"` (or `"0s"`). We use a
 * frame-accurate timebase of `frames/fps` where the denominator is the project
 * fps expressed as a rational. For integer fps (30) a frame is `1/30s`; for
 * NTSC-style fps (29.97 = 30000/1001) a frame is `1001/30000s`. Every timeline
 * value (offset/duration/start) is first quantized to a whole frame at the
 * project fps, then emitted as `frames*frameNum / frameDen` reduced — so cuts
 * land exactly on frame boundaries in the destination NLE.
 *
 * ─────────────────────────── Mapping ──────────────────────────────
 *   video/audio item  → <asset-clip> (offset=timeline start, duration=length,
 *                        start=source trimStart). Audio-only items carry
 *                        audioRole="dialogue"; video with audio uses default.
 *   image item        → <asset-clip> against an image asset (no source start).
 *   text item         → <title> in the spine (best-effort: text string only;
 *                        font/color/position are NOT represented in FCPXML here).
 *   shape / caption /
 *   motionGraphic     → NOT representable → emitted as a <gap> placeholder with
 *                        a <note> documenting what was dropped (keeps timing).
 *
 * Multiple items on one video track share the spine sequentially. Items that
 * overlap an earlier spine clip (overlays / picture-in-picture / a track that
 * layers above) attach as CONNECTED clips with a `lane` > 0, offset to their
 * timeline start — the standard FCPXML way to express layering.
 */

/* -------------------------------------------------------------------------- */
/* XML escaping                                                               */
/* -------------------------------------------------------------------------- */

/** Escape a string for use in XML text / attribute values. */
export function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/* -------------------------------------------------------------------------- */
/* Rational time                                                              */
/* -------------------------------------------------------------------------- */

function gcd(a: number, b: number): number {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) {
    [a, b] = [b, a % b];
  }
  return a || 1;
}

/**
 * The per-frame duration as an integer rational {num, den} for a given fps.
 * Integer fps → 1/fps. NTSC 29.97 → 1001/30000, 23.976 → 1001/24000, etc.
 */
export function frameDurationRational(fps: number): { num: number; den: number } {
  // Detect the common NTSC drop rates (…/1001) and emit their exact rational.
  const ntsc: Record<string, { num: number; den: number }> = {
    "23.976": { num: 1001, den: 24000 },
    "29.97": { num: 1001, den: 30000 },
    "59.94": { num: 1001, den: 60000 },
  };
  const key = fps.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
  const key2 = fps.toFixed(2);
  if (ntsc[key]) return ntsc[key];
  if (ntsc[key2]) return ntsc[key2];
  const rounded = Math.round(fps);
  if (Math.abs(fps - rounded) < 1e-6) return { num: 1, den: rounded };
  // Fallback: approximate to /1000 and reduce.
  const den = Math.round(fps * 1000);
  const g = gcd(1000, den);
  return { num: 1000 / g, den: den / g };
}

/** `frameDuration` attribute value, e.g. "1/30s" or "1001/30000s". */
export function frameDurationString(fps: number): string {
  const f = frameDurationRational(fps);
  return `${f.num}/${f.den}s`;
}

/**
 * Convert a time in SECONDS to a frame-accurate FCPXML rational string at the
 * project fps. Quantizes to the nearest whole frame, then emits
 * `frames*frameNum / frameDen` reduced. `0` → `"0s"`.
 */
export function secondsToRational(seconds: number, fps: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
  const f = frameDurationRational(fps);
  const frames = Math.round(seconds * (f.den / f.num));
  if (frames === 0) return "0s";
  const num = frames * f.num;
  const den = f.den;
  const g = gcd(num, den);
  const rn = num / g;
  const rd = den / g;
  return rd === 1 ? `${rn}s` : `${rn}/${rd}s`;
}

/* -------------------------------------------------------------------------- */
/* Asset file paths                                                           */
/* -------------------------------------------------------------------------- */

/** A resolved media file for a referenced asset. */
export interface FcpAssetFile {
  assetId: string;
  /** Absolute filesystem path to the ORIGINAL media file. */
  absPath: string;
  kind: "video" | "audio" | "image";
  filename: string;
  duration?: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
}

/** Turn an absolute OS path into a `file://` URL (Windows + POSIX). */
export function pathToFileUrl(absPath: string): string {
  let p = absPath.replace(/\\/g, "/");
  // Windows drive path: C:/foo → /C:/foo
  if (/^[a-zA-Z]:\//.test(p)) p = `/${p}`;
  // Encode each segment but keep the slashes + the drive colon.
  const encoded = p
    .split("/")
    .map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ":"))
    .join("/");
  return `file://${encoded}`;
}

/* -------------------------------------------------------------------------- */
/* Build                                                                      */
/* -------------------------------------------------------------------------- */

export interface FcpxmlOptions {
  /** Resolved media files, keyed by assetId. Missing ids are skipped (item → gap). */
  assetFiles: Map<string, FcpAssetFile>;
}

interface EmittedNote {
  itemType: string;
  reason: string;
}

/** Result of a FCPXML build: the XML plus what mapped / what didn't. */
export interface FcpxmlResult {
  xml: string;
  /** Items dropped (shape/caption/MG or unresolved asset) with a reason. */
  dropped: EmittedNote[];
  /** Count of clips actually written to the spine (+ connected lanes). */
  clipCount: number;
}

const XML_DECL = '<?xml version="1.0" encoding="UTF-8"?>';
const DOCTYPE = "<!DOCTYPE fcpxml>";

/** Is this a track/item that lays visual content over the base video lane? */
function isOverlayItem(item: Item): boolean {
  return (
    item.type === "text" ||
    item.type === "shape" ||
    item.type === "caption" ||
    item.type === "motionGraphic"
  );
}

/**
 * Build a FCPXML 1.9 document string from a project.
 *
 * Deterministic and pure. Video tracks (kind "video") form the main spine in
 * track-index order (index 1 = topmost → we place the LOWEST index, i.e. the
 * base video, on the spine and connect higher layers as lanes). Audio items go
 * on their own connected lanes. Everything is positioned by absolute timeline
 * offset so ordering is exact even with gaps.
 */
export function projectToFcpxml(
  project: Project,
  opts: FcpxmlOptions,
): FcpxmlResult {
  const fps = project.fps;
  const dropped: EmittedNote[] = [];
  let clipCount = 0;

  const fdStr = frameDurationString(fps);

  /* ---- resources: format + one asset per referenced media file ---- */
  const usedAssetIds = new Set<string>();
  for (const t of project.tracks) {
    for (const i of t.items) {
      if ("assetId" in i && typeof (i as { assetId?: unknown }).assetId === "string") {
        usedAssetIds.add((i as { assetId: string }).assetId);
      }
    }
  }

  const resourceLines: string[] = [];
  const formatId = "r0";
  resourceLines.push(
    `    <format id="${formatId}" name="FFVideoFormat${project.width}x${project.height}" ` +
      `frameDuration="${fdStr}" width="${project.width}" height="${project.height}"/>`,
  );

  // Map assetId → resource id ("r1", "r2", …), only for resolvable files.
  const assetResourceId = new Map<string, string>();
  let ridN = 1;
  for (const assetId of usedAssetIds) {
    const file = opts.assetFiles.get(assetId);
    if (!file) continue;
    const rid = `r${ridN++}`;
    assetResourceId.set(assetId, rid);
    const durStr =
      file.duration && file.duration > 0
        ? secondsToRational(file.duration, fps)
        : "0s";
    const src = escapeXml(pathToFileUrl(file.absPath));
    const hasAudioAttr =
      file.kind === "image"
        ? 'hasVideo="1" videoSources="1"'
        : file.kind === "audio"
          ? 'hasAudio="1" audioSources="1" audioChannels="2"'
          : `hasVideo="1" videoSources="1"${
              file.hasAudio === false ? "" : ' hasAudio="1" audioSources="1" audioChannels="2"'
            }`;
    const dims =
      file.width && file.height
        ? ` width="${file.width}" height="${file.height}"`
        : "";
    resourceLines.push(
      `    <asset id="${rid}" name="${escapeXml(file.filename)}" ` +
        `start="0s" duration="${durStr}"${dims} ${hasAudioAttr}>`,
    );
    resourceLines.push(
      `      <media-rep kind="original-media" src="${src}"/>`,
    );
    resourceLines.push(`    </asset>`);
  }

  /* ---- spine: base video lane + connected overlays/audio ---- */

  // Order tracks: video tracks by index desc (higher index = base/bottom layer
  // goes on the spine at lane 0; lower index = on top → higher lanes). Audio +
  // overlay tracks contribute connected clips.
  const videoTracks = project.tracks
    .filter((t) => t.kind === "video")
    .sort((a, b) => b.index - a.index);
  const otherTracks = project.tracks
    .filter((t) => t.kind !== "video")
    .sort((a, b) => a.index - b.index);

  // Base spine = the bottom-most video track (highest index). Everything else
  // (upper video tracks, overlay tracks, audio tracks) connects as lanes.
  const baseTrack: Track | undefined = videoTracks[0];
  const connectedTracks: Track[] = [
    ...videoTracks.slice(1),
    ...otherTracks,
  ];

  const spineLines: string[] = [];

  // Assign a positive lane number per connected track, deterministically.
  let laneCounter = 0;
  const laneForTrack = new Map<string, number>();
  for (const t of connectedTracks) laneForTrack.set(t.id, ++laneCounter);

  /** Render a single media/text/other item to its clip XML lines. */
  function renderItem(item: Item, lane: number | null): string[] {
    const indent = "        ";
    const offset = secondsToRational(item.start, fps);
    const duration = secondsToRational(item.end - item.start, fps);
    const laneAttr = lane != null ? ` lane="${lane}"` : "";
    const name = escapeXml(itemName(item));

    if (item.type === "video" || item.type === "image") {
      const rid = assetResourceId.get((item as VideoItem).assetId);
      if (!rid) {
        dropped.push({
          itemType: item.type,
          reason: `asset "${(item as VideoItem).assetId}" has no resolvable media file`,
        });
        return [
          `${indent}<gap name="missing ${escapeXml(item.type)}" offset="${offset}" duration="${duration}"${laneAttr}>`,
          `${indent}  <note>Lyra: ${escapeXml(item.type)} item ${escapeXml(item.id)} dropped — unresolved asset ${escapeXml((item as VideoItem).assetId)}</note>`,
          `${indent}</gap>`,
        ];
      }
      const startAttr =
        item.type === "video"
          ? ` start="${secondsToRational((item as VideoItem).trimStart ?? 0, fps)}"`
          : "";
      clipCount++;
      return [
        `${indent}<asset-clip ref="${rid}" name="${name}" offset="${offset}"${startAttr} duration="${duration}"${laneAttr} format="${formatId}"/>`,
      ];
    }

    if (item.type === "audio") {
      const rid = assetResourceId.get((item as AudioItem).assetId);
      if (!rid) {
        dropped.push({
          itemType: "audio",
          reason: `asset "${(item as AudioItem).assetId}" has no resolvable media file`,
        });
        return [
          `${indent}<gap name="missing audio" offset="${offset}" duration="${duration}"${laneAttr}/>`,
        ];
      }
      const startAttr = ` start="${secondsToRational((item as AudioItem).trimStart ?? 0, fps)}"`;
      clipCount++;
      return [
        `${indent}<asset-clip ref="${rid}" name="${name}" offset="${offset}"${startAttr} duration="${duration}"${laneAttr} audioRole="dialogue"/>`,
      ];
    }

    if (item.type === "text") {
      // Best-effort: a <title> carrying the text string. Font/color/pos not mapped.
      clipCount++;
      const text = escapeXml((item as { text: string }).text ?? "");
      dropped.push({
        itemType: "text",
        reason: "styling (font/color/position) not represented — text string only",
      });
      return [
        `${indent}<title name="${name}" offset="${offset}" duration="${duration}"${laneAttr}>`,
        `${indent}  <text><text-style>${text}</text-style></text>`,
        `${indent}</title>`,
      ];
    }

    // shape / caption / motionGraphic — not representable in FCPXML.
    dropped.push({
      itemType: item.type,
      reason: "not representable in FCPXML (emitted as a gap placeholder)",
    });
    return [
      `${indent}<gap name="${escapeXml(item.type)} placeholder" offset="${offset}" duration="${duration}"${laneAttr}>`,
      `${indent}  <note>Lyra: ${escapeXml(item.type)} item ${escapeXml(item.id)} — no FCPXML equivalent</note>`,
      `${indent}</gap>`,
    ];
  }

  // Base spine items (sequential, lane null).
  if (baseTrack) {
    const items = [...baseTrack.items].sort((a, b) => a.start - b.start);
    for (const item of items) {
      spineLines.push(...renderItem(item, null));
    }
  }

  // Connected items on positive lanes.
  for (const t of connectedTracks) {
    const lane = laneForTrack.get(t.id)!;
    const items = [...t.items].sort((a, b) => a.start - b.start);
    for (const item of items) {
      void isOverlayItem(item); // (documented mapping; all connect the same way)
      spineLines.push(...renderItem(item, lane));
    }
  }

  // Sequence duration = project duration (quantized).
  const seqDuration = secondsToRational(projectEnd(project), fps);
  const projName = escapeXml(project.name || "Untitled");
  const eventName = escapeXml(`${project.name || "Untitled"} — Lyra`);

  const lines: string[] = [];
  lines.push(XML_DECL);
  lines.push(DOCTYPE);
  lines.push('<fcpxml version="1.9">');
  lines.push("  <resources>");
  lines.push(...resourceLines);
  lines.push("  </resources>");
  lines.push("  <library>");
  lines.push(`    <event name="${eventName}">`);
  lines.push(`      <project name="${projName}">`);
  lines.push(
    `        <sequence format="${formatId}" duration="${seqDuration}" ` +
      `tcStart="0s" tcFormat="NDF">`,
  );
  lines.push("          <spine>");
  // Re-indent spine item lines (they were built at 8-space; nest under spine).
  for (const l of spineLines) lines.push(`    ${l}`);
  lines.push("          </spine>");
  lines.push("        </sequence>");
  lines.push("      </project>");
  lines.push("    </event>");
  lines.push("  </library>");
  lines.push("</fcpxml>");

  return { xml: lines.join("\n") + "\n", dropped, clipCount };
}

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

function itemName(item: Item): string {
  if ("assetId" in item) return (item as { assetId: string }).assetId;
  if (item.type === "text") {
    const t = (item as { text?: string }).text ?? "";
    return t.slice(0, 40) || "text";
  }
  return item.type;
}

function projectEnd(project: Project): number {
  if (project.durationOverride != null) return project.durationOverride;
  let max = 0;
  for (const t of project.tracks) {
    for (const i of t.items) if (i.end > max) max = i.end;
  }
  return max;
}
