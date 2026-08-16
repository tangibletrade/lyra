/**
 * Verification for the lumetri-color-lite wheels (lift/gamma/gain) + vibrance
 * extension to applyEffects (see effects/apply.ts).
 *
 * Like dynamic-mg.test.ts, @lyra/compositions has no vitest/jest setup — this
 * is a plain assertion script; exported `run()` returns a summary the runner
 * prints. No Remotion/browser is available here, so this checks the DATA
 * apply.ts hands to render-item.tsx (filter string + svgFilters XML), not
 * actual rendered pixels — the pixel-level acceptance checks (frame identity,
 * bluer highlights / less-red shadows, vibrance's low-vs-high-sat split) are
 * exercised against the live engine per the item's acceptance criteria.
 */
import { applyEffects } from "../effects/apply.js";
import type { Effect } from "@lyra/timeline";

interface Case {
  name: string;
  pass: boolean;
  detail: string;
}

function lumetri(id: string, params: Record<string, number>): Effect {
  return { id, name: "lumetri-color-lite", params, enabled: true };
}

export function run(): { ok: boolean; cases: Case[] } {
  const cases: Case[] = [];

  // (a) All-neutral params -> no svg filter emitted at all (not just a
  // no-op one) and no url(#...) in the filter string — the frame-identity
  // acceptance check depends on this exact absence.
  {
    const r = applyEffects([lumetri("fx1", {})], "item_a");
    const pass = r.svgFilters.length === 0 && !r.filter.includes("url(#");
    cases.push({
      name: "(a) neutral lumetri params emit no SVG filter",
      pass,
      detail: `svgFilters=${r.svgFilters.length} filter="${r.filter}"`,
    });
  }

  // (b) A wheel param off-neutral -> exactly one svg filter, id contains the
  // item id (collision-safety requirement) and the effect id.
  {
    const r = applyEffects(
      [lumetri("fx1", { gainB: 0.3, liftR: -0.2 })],
      "item_b",
    );
    const def = r.svgFilters[0];
    const pass =
      r.svgFilters.length === 1 &&
      !!def &&
      def.id.includes("item_b") &&
      def.id.includes("fx1") &&
      r.filter.includes(`url(#${def.id})`) &&
      def.svgFilterXml.includes('color-interpolation-filters="sRGB"');
    cases.push({
      name: "(b) wheel params emit one id-scoped sRGB SVG filter",
      pass,
      detail: `id=${def?.id} filter="${r.filter}"`,
    });
  }

  // (c) Two different items both using lumetri-color-lite must not collide:
  // ids must differ so clip 2 can't inherit clip 1's grade in the shared DOM.
  {
    const r1 = applyEffects([lumetri("fx1", { gainB: 0.3 })], "item_c1");
    const r2 = applyEffects([lumetri("fx1", { gainB: 0.3 })], "item_c2");
    const pass =
      r1.svgFilters[0] !== undefined &&
      r2.svgFilters[0] !== undefined &&
      r1.svgFilters[0]!.id !== r2.svgFilters[0]!.id;
    cases.push({
      name: "(c) same effect id on two items yields distinct filter ids",
      pass,
      detail: `${r1.svgFilters[0]?.id} vs ${r2.svgFilters[0]?.id}`,
    });
  }

  // (d) gainB should scale the B channel's slope UP without touching the
  // intercept (gain is multiplicative -> biggest absolute effect on bright
  // pixels), and liftR should shift the R channel's intercept DOWN (lift is
  // additive -> biggest absolute effect on dark pixels). Assert this from
  // the generated feFunc attributes directly rather than re-deriving the
  // channelCurve math, so the test catches a mis-wired formula.
  {
    const r = applyEffects(
      [lumetri("fx1", { gainB: 0.3, liftR: -0.2 })],
      "item_d",
    );
    const xml = r.svgFilters[0]?.svgFilterXml ?? "";
    const hasGainSlope = xml.includes('slope="1.3"'); // 1 + gainB(0.3) - liftB(0)
    const hasLiftIntercept = xml.includes('intercept="-0.2"');
    cases.push({
      name: "(d) gain scales slope, lift shifts intercept",
      pass: hasGainSlope && hasLiftIntercept,
      detail: xml,
    });
  }

  // (e) Vibrance != 0 chains the pos/neg luminance-diff decomposition (the
  // only way to make the boost depend on each pixel's own existing
  // saturation, per the file-level comment in apply.ts) and vibrance=0
  // adds none of it even when wheels are also active.
  {
    const withVibrance = applyEffects(
      [lumetri("fx1", { vibrance: 0.6 })],
      "item_e",
    );
    const withoutVibrance = applyEffects(
      [lumetri("fx1", { gainR: 0.1, vibrance: 0 })],
      "item_e2",
    );
    const xml = withVibrance.svgFilters[0]?.svgFilterXml ?? "";
    const pass =
      xml.includes("vibPosBoost") &&
      xml.includes("vibNegBoost") &&
      !(withoutVibrance.svgFilters[0]?.svgFilterXml ?? "").includes("vibPosBoost");
    cases.push({
      name: "(e) vibrance adds the saturation-dependent decomposition chain",
      pass,
      detail: `with=${xml.includes("vibPosBoost")} without=${(withoutVibrance.svgFilters[0]?.svgFilterXml ?? "").includes("vibPosBoost")}`,
    });
  }

  // (f) Existing scalar effects (unrelated to lumetri) are untouched by this
  // change — backward-compat smoke check.
  {
    const r = applyEffects(
      [{ id: "fx2", name: "brightness", params: { amount: 1.2 }, enabled: true }],
      "item_f",
    );
    const pass = r.filter === "brightness(1.2)" && r.svgFilters.length === 0;
    cases.push({
      name: "(f) non-lumetri effects unaffected",
      pass,
      detail: r.filter,
    });
  }

  return { ok: cases.every((c) => c.pass), cases };
}
