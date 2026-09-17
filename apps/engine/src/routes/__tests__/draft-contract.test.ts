import { describe, it, expect } from "vitest";
import { missingFeatures } from "../draft.js";
import { addItem, addTrack, emptyProject, type Project } from "@lyra/timeline";

function withPicture(): Project {
  let p = emptyProject("proj_1", "T");
  p = addTrack(p, { kind: "video", id: "v", index: 1 });
  return addItem(p, { trackId: "v", item: {
    id: "c", type: "video", assetId: "video_1", trackId: "v",
    start: 0, end: 5, trimStart: 0, trimEnd: 5 } as never });
}
const withCaption = (p: Project) => {
  let q = addTrack(p, { kind: "overlay", id: "o", index: 2 });
  return addItem(q, { trackId: "o", item: {
    id: "cap", type: "caption", trackId: "o", start: 0, end: 2,
    words: [{ text: "hi", start: 0, end: 2 }] } as never });
};
const stage = (s: string, status: "applied" | "skipped", code?: string) =>
  ({ stage: s, status, message: code ?? "", code }) as never;

describe("draft completion contract", () => {
  it("reports nothing missing when the cut carries what was asked for", () => {
    const stages = [stage("analysis", "applied"), stage("captions", "applied"), stage("music", "applied")];
    let p = withCaption(withPicture());
    p = addTrack(p, { kind: "audio", id: "a", index: 3 });
    p = addItem(p, { trackId: "a", item: {
      id: "m", type: "audio", assetId: "audio_1", trackId: "a",
      start: 0, end: 5, trimStart: 0, trimEnd: 5 } as never });
    expect(missingFeatures(p, stages)).toEqual([]);
  });

  it("names the failed analysis, which is why the rest is absent", () => {
    const stages = [stage("analysis", "skipped", "ANALYSIS_FAILED"), stage("captions", "skipped", "NO_UTTERANCES")];
    const out = missingFeatures(withPicture(), stages);
    expect(out.map((m) => m.feature)).toContain("analysis");
    expect(out[0]!.why).toMatch(/ANALYSIS_FAILED/);
  });

  it("flags captions that were attempted and are not on the timeline", () => {
    const stages = [stage("analysis", "applied"), stage("captions", "skipped", "NO_UTTERANCES")];
    expect(missingFeatures(withPicture(), stages).map((m) => m.feature)).toContain("captions");
  });

  it("judges the DOCUMENT, not the stage report — 'applied' with no captions still counts as missing", () => {
    const stages = [stage("analysis", "applied"), stage("captions", "applied")];
    expect(missingFeatures(withPicture(), stages).map((m) => m.feature)).toContain("captions");
  });

  it("does not demand music when music was not requested", () => {
    const stages = [stage("analysis", "applied"), stage("music", "skipped", "NO_MUSIC")];
    expect(missingFeatures(withPicture(), stages, { music: false }).map((m) => m.feature)).not.toContain("music");
    expect(missingFeatures(withPicture(), stages, { music: true }).map((m) => m.feature)).toContain("music");
  });
});
