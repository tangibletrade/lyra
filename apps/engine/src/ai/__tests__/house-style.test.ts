import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

/**
 * `canvasAspect` is pure and needs no bootstrap; `resolveHouseStyle` reads
 * personas through the engine's real store, so it needs the same
 * LYRA_DATA_DIR-before-any-engine-import + initDb/ensureOwnerColumns
 * bootstrap every other engine test uses (see routes/__tests__/vlog.test.ts).
 */

const scratch = mkdtempSync(resolve(tmpdir(), "lyra-house-style-"));
process.env.LYRA_DATA_DIR = scratch;
process.env.LYRA_MODELS_OFFLINE = "1";

type Mod = {
  canvasAspect: typeof import("../house-style.js").canvasAspect;
  resolveHouseStyle: typeof import("../house-style.js").resolveHouseStyle;
  createPersona: typeof import("../../personas/store.js").createPersona;
  initDb: typeof import("../../db/client.js").initDb;
  ensureOwnerColumns: typeof import("../../auth/ownership.js").ensureOwnerColumns;
};
let m: Mod;

beforeAll(async () => {
  const houseStyle = await import("../house-style.js");
  const personas = await import("../../personas/store.js");
  const client = await import("../../db/client.js");
  const ownership = await import("../../auth/ownership.js");
  m = {
    canvasAspect: houseStyle.canvasAspect,
    resolveHouseStyle: houseStyle.resolveHouseStyle,
    createPersona: personas.createPersona,
    initDb: client.initDb,
    ensureOwnerColumns: ownership.ensureOwnerColumns,
  };
  await m.initDb();
  await m.ensureOwnerColumns();
});

describe("canvasAspect", () => {
  it("classifies a vertical canvas as 9:16", () => {
    expect(m.canvasAspect(1080, 1920)).toBe("9:16");
  });

  it("classifies a horizontal canvas as 16:9", () => {
    expect(m.canvasAspect(1920, 1080)).toBe("16:9");
  });

  it("classifies a square canvas as 1:1", () => {
    expect(m.canvasAspect(1080, 1080)).toBe("1:1");
  });
});

describe("resolveHouseStyle", () => {
  it("returns {} when the project has no personaId", async () => {
    const house = await m.resolveHouseStyle({ width: 1080, height: 1920 });
    expect(house).toEqual({});
  });

  it("returns {} when the personaId does not resolve to a persona", async () => {
    const house = await m.resolveHouseStyle({ personaId: "does-not-exist", width: 1080, height: 1920 });
    expect(house).toEqual({});
  });

  it("derives target length from the platform matching the canvas, style notes from tone, and sound level from meme intensity", async () => {
    const persona = await m.createPersona({
      name: "Test Persona",
      description: "A test persona for vlog defaults.",
      tonePrompt: "Fast, punchy, self-deprecating",
      platforms: [
        { platform: "instagram", aspect: "9:16", durationTargetSec: 45 },
        { platform: "youtube", aspect: "16:9", durationTargetSec: 90 },
      ],
      memeIntensity: 1,
    });

    const vertical = await m.resolveHouseStyle({ personaId: persona.id, width: 1080, height: 1920 });
    expect(vertical.personaId).toBe(persona.id);
    expect(vertical.personaName).toBe("Test Persona");
    expect(vertical.targetSeconds).toBe(45);
    expect(vertical.styleNotes).toContain("Fast, punchy, self-deprecating");
    expect(vertical.styleNotes).toContain("A test persona for vlog defaults.");
    expect(vertical.styleNotes!.length).toBeLessThanOrEqual(600);
    expect(vertical.soundLevel).toBeCloseTo(0.7);

    const horizontal = await m.resolveHouseStyle({ personaId: persona.id, width: 1920, height: 1080 });
    expect(horizontal.targetSeconds).toBe(90);

    // No platform matches a square canvas for this persona.
    const square = await m.resolveHouseStyle({ personaId: persona.id, width: 1080, height: 1080 });
    expect(square.targetSeconds).toBeUndefined();
  });

  it("maps meme intensity to a sound-design level across the full range", async () => {
    const levels: Array<[number, number]> = [
      [0, 0.5],
      [1, 0.7],
      [2, 0.85],
      [3, 1],
    ];
    for (const [intensity, expected] of levels) {
      const persona = await m.createPersona({
        name: `Intensity ${intensity}`,
        tonePrompt: "tone",
        memeIntensity: intensity,
      });
      const house = await m.resolveHouseStyle({ personaId: persona.id, width: 1080, height: 1920 });
      expect(house.soundLevel).toBeCloseTo(expected);
    }
  });
});
