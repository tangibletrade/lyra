import { describe, it, expect } from "vitest";
import { PRESET_REGISTRY } from "../items/preset-registry.js";
import { MOTION_PRESETS } from "../../../../apps/engine/src/mcp/presets.js";

/**
 * The preset library is defined twice on purpose.
 *
 * `packages/compositions/src/items/preset-registry.ts` is the real registry —
 * it carries `defaultProps` and drives the preset browser, the command palette
 * and the thumbnail renderer. `apps/engine/src/mcp/presets.ts` is a data-only
 * mirror, because the Node engine must not import React + Remotion just to name
 * a preset; it carries `props: string[]` for the MCP tool docs instead.
 *
 * That file's header declares a "SYNC CONTRACT" and, until this test, nothing
 * enforced it. The failure it lets through is quiet and annoying: a preset that
 * exists in the registry but not the mirror renders fine in the editor and is
 * rejected by `addMotionGraphic` with UNKNOWN_PRESET, so the preset works for a
 * human and is invisible to an agent. A prop added to a component but not
 * listed in the mirror is worse — an agent has no way to learn the prop exists.
 *
 * Keep this test cheap and total: it is the only thing standing between the two
 * lists and drift.
 */
describe("preset registry ↔ MCP mirror parity", () => {
  const registryByName = new Map(PRESET_REGISTRY.map((d) => [d.name, d]));
  const mirrorByName = new Map(MOTION_PRESETS.map((d) => [d.name, d]));

  it("covers exactly the same preset names", () => {
    const inRegistry = [...registryByName.keys()].sort();
    const inMirror = [...mirrorByName.keys()].sort();
    expect(inMirror).toEqual(inRegistry);
  });

  it("agrees on every mirrored field", () => {
    const mismatches: string[] = [];
    for (const [name, reg] of registryByName) {
      const mir = mirrorByName.get(name);
      if (!mir) continue; // reported by the name test above
      for (const field of ["title", "category", "description", "durationHint"] as const) {
        if (reg[field] !== mir[field]) {
          mismatches.push(`${name}.${field}: registry ${JSON.stringify(reg[field])} vs mirror ${JSON.stringify(mir[field])}`);
        }
      }
      // usesAssets is optional on both sides; compare it as a boolean so
      // `undefined` and `false` are the same answer.
      if (Boolean(reg.usesAssets) !== Boolean(mir.usesAssets)) {
        mismatches.push(`${name}.usesAssets: registry ${Boolean(reg.usesAssets)} vs mirror ${Boolean(mir.usesAssets)}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("lists every defaultProps key in the mirror's props", () => {
    const missing: string[] = [];
    for (const [name, reg] of registryByName) {
      const mir = mirrorByName.get(name);
      if (!mir) continue;
      const declared = new Set(mir.props);
      for (const key of Object.keys(reg.defaultProps)) {
        // `preset` is the discriminator the renderer injects, not a tunable.
        if (key === "preset") continue;
        if (!declared.has(key)) missing.push(`${name}.${key}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
