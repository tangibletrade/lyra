import { describe, it, expect } from "vitest";
import { addItem, addTrack, emptyProject, detachAudio, OpError, type Project } from "../index.js";

function fixture(opts: { withAudioTrack?: boolean; speed?: number; volume?: number } = {}): Project {
  let p = emptyProject("proj_1", "T");
  p = addTrack(p, { kind: "video", id: "v", index: 1 });
  if (opts.withAudioTrack) p = addTrack(p, { kind: "audio", id: "a", index: 2 });
  p = addItem(p, { trackId: "v", item: {
    id: "clip", type: "video", assetId: "video_1", trackId: "v",
    start: 2, end: 6, trimStart: 10, trimEnd: 14,
    volume: opts.volume ?? 0.8,
    ...(opts.speed ? { timeRemap: { speed: opts.speed, reverse: false } } : {}),
  } as never });
  return p;
}
const items = (p: Project) => p.tracks.flatMap((t) => t.items);
const byId = (p: Project, id: string) => items(p).find((i) => i.id === id)!;
const audioOf = (p: Project) => items(p).find((i) => i.type === "audio")!;

describe("detachAudio", () => {
  it("mutes the picture and makes a matching audio clip", () => {
    const out = detachAudio(fixture({ withAudioTrack: true }), { itemId: "clip" });
    const vid = byId(out, "clip") as { volume: number };
    const aud = audioOf(out) as unknown as { start: number; end: number; trimStart: number; trimEnd: number; volume: number; assetId: string };
    expect(vid.volume).toBe(0);                 // picture silenced, not deleted
    expect(aud.assetId).toBe("video_1");        // plays the same source
    expect(aud.start).toBe(2);
    expect(aud.end).toBe(6);
    expect(aud.trimStart).toBe(10);
    expect(aud.trimEnd).toBe(14);
    expect(aud.volume).toBe(0.8);               // level carries across, so nothing jumps
  });

  it("lands on the existing audio track", () => {
    const out = detachAudio(fixture({ withAudioTrack: true }), { itemId: "clip" });
    expect(out.tracks.find((t) => t.id === "a")!.items).toHaveLength(1);
    expect(out.tracks.filter((t) => t.kind === "audio")).toHaveLength(1);
  });

  it("creates an audio track when there is none", () => {
    const out = detachAudio(fixture(), { itemId: "clip" });
    const audio = out.tracks.filter((t) => t.kind === "audio");
    expect(audio).toHaveLength(1);
    expect(audio[0]!.items).toHaveLength(1);
  });

  it("carries the speed across, or the sound drifts against the picture", () => {
    const out = detachAudio(fixture({ withAudioTrack: true, speed: 0.5 }), { itemId: "clip" });
    expect((audioOf(out) as unknown as { timeRemap?: { speed: number } }).timeRemap?.speed).toBe(0.5);
  });

  it("refuses to detach twice rather than stacking a second copy", () => {
    const once = detachAudio(fixture({ withAudioTrack: true }), { itemId: "clip" });
    expect(() => detachAudio(once, { itemId: "clip" })).toThrow(OpError);
  });

  it("refuses a non-video item", () => {
    let p = fixture({ withAudioTrack: true });
    p = addItem(p, { trackId: "a", item: {
      id: "music", type: "audio", assetId: "audio_1", trackId: "a",
      start: 0, end: 3, trimStart: 0, trimEnd: 3 } as never });
    expect(() => detachAudio(p, { itemId: "music" })).toThrow(OpError);
  });

  it("refuses a track that is not audio", () => {
    expect(() => detachAudio(fixture({ withAudioTrack: true }), { itemId: "clip", trackId: "v" })).toThrow(OpError);
  });
});
