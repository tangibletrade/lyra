import { describe, it, expect } from "vitest";
import { cameraMoveKeyframes, CAMERA_MOVES, type CameraMove } from "../index.js";

const scales = (kfs: ReturnType<typeof cameraMoveKeyframes>) => kfs.map((k) => k.value);
const times = (kfs: ReturnType<typeof cameraMoveKeyframes>) => kfs.map((k) => k.time);

describe("camera moves", () => {
  it("scales relative to the item's own base, never to an absolute 1", () => {
    // a cover-fitted clip already sits above 1; animating to 1 would letterbox it
    const kfs = cameraMoveKeyframes("punchIn", { durationSeconds: 3, baseScale: 1.8 });
    expect(kfs[0]!.value).toBe(1.8);
    expect(kfs[1]!.value).toBeGreaterThan(1.8);
  });

  it("punchIn drives in and holds", () => {
    const kfs = cameraMoveKeyframes("punchIn", { durationSeconds: 4 });
    expect(kfs).toHaveLength(2);
    expect(kfs[1]!.value).toBeGreaterThan(kfs[0]!.value);
    expect(kfs[1]!.time).toBeLessThan(0.4);           // fast, then it just sits there
  });

  it("snapZoom overshoots and settles — that is what makes it a snap", () => {
    const s = scales(cameraMoveKeyframes("snapZoom", { durationSeconds: 3 }));
    expect(s).toHaveLength(3);
    expect(s[1]).toBeGreaterThan(s[2]!);              // peak above the landing
    expect(s[2]).toBeGreaterThan(s[0]!);              // ends tighter than it began
  });

  it("pulse returns exactly to base", () => {
    const s = scales(cameraMoveKeyframes("pulse", { durationSeconds: 3, baseScale: 1.2 }));
    expect(s[0]).toBe(1.2);
    expect(s[2]).toBe(1.2);
    expect(s[1]).toBeGreaterThan(1.2);
  });

  it("pullBack opens up; driftOut ends at base", () => {
    const back = scales(cameraMoveKeyframes("pullBack", { durationSeconds: 3 }));
    expect(back[0]).toBeGreaterThan(back[1]!);
    const drift = scales(cameraMoveKeyframes("driftOut", { durationSeconds: 3 }));
    expect(drift[drift.length - 1]).toBe(1);
  });

  it("intensity scales how far the move travels, and 0 does nothing", () => {
    const soft = cameraMoveKeyframes("punchIn", { durationSeconds: 3, intensity: 0.5 })[1]!.value;
    const hard = cameraMoveKeyframes("punchIn", { durationSeconds: 3, intensity: 2 })[1]!.value;
    expect(hard).toBeGreaterThan(soft);
    expect(cameraMoveKeyframes("punchIn", { durationSeconds: 3, intensity: 0 })).toEqual([]);
  });

  it("emits nothing rather than a flicker nobody can see", () => {
    for (const { name } of CAMERA_MOVES) {
      expect(cameraMoveKeyframes(name as CameraMove, { durationSeconds: 0.05 })).toEqual([]);
    }
  });

  it("never writes a keyframe past the end of the item", () => {
    for (const { name } of CAMERA_MOVES) {
      const dur = 1.5;
      for (const t of times(cameraMoveKeyframes(name as CameraMove, { durationSeconds: dur, atSeconds: 1.2 }))) {
        expect(t).toBeLessThanOrEqual(dur + 1e-9);
      }
    }
  });

  it("uses eased curves, not linear — the ease is the whole character", () => {
    for (const k of cameraMoveKeyframes("snapZoom", { durationSeconds: 3 })) {
      expect(Array.isArray(k.easing)).toBe(true);
    }
  });
});
