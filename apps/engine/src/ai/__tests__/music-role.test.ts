import { describe, it, expect } from "vitest";
import { pickLibraryMusic } from "../music.js";
import type { AssetMeta } from "../../db/repo.js";

const asset = (over: Partial<AssetMeta>): AssetMeta => ({
  id: "a", projectId: "p", kind: "audio", status: "ready",
  filename: "x.mp3", duration: 60, ...over,
} as AssetMeta);

const brief = { bpm: { target: 100 }, mood: "upbeat", durationSeconds: 30 } as never;

describe("music selection", () => {
  it("never picks a recording that transcribes as speech", () => {
    const voice = asset({ id: "vo", transcript: { words: [{}, {}, {}, {}] }, beats: { bpm: 100 } as never });
    expect(pickLibraryMusic(brief, [voice])).toBeNull();
  });

  it("refuses an asset explicitly marked as voice, even with a perfect tempo", () => {
    const voice = asset({ id: "vo", audioRole: "voice", beats: { bpm: 100 } as never });
    expect(pickLibraryMusic(brief, [voice])).toBeNull();
  });

  it("accepts an asset explicitly marked as music even when it has a transcript", () => {
    // lyrics transcribe; that must not disqualify a declared music track
    const song = asset({ id: "song", audioRole: "music", transcript: { words: [{}, {}, {}, {}] } });
    expect(pickLibraryMusic(brief, [song])?.assetId).toBe("song");
  });

  it("prefers declared music over a merely-plausible candidate", () => {
    const guess = asset({ id: "guess", beats: { bpm: 100 } as never });
    const declared = asset({ id: "declared", audioRole: "music", beats: { bpm: 60 } as never });
    expect(pickLibraryMusic(brief, [guess, declared])?.assetId).toBe("declared");
  });

  it("still ignores library sound effects", () => {
    expect(pickLibraryMusic(brief, [asset({ id: "s", sfxName: "whoosh" })])).toBeNull();
  });
});
