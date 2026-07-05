/// <reference lib="webworker" />
/**
 * scope-worker — off-main-thread scope math. Receives downsampled RGBA frame
 * bytes, computes whichever instruments are requested, and posts typed-array
 * results back (transferred, zero-copy). Pure math lives in scope-math.ts so it
 * can be unit tested without a worker context.
 *
 * Bundled by Next 14 via `new Worker(new URL('./scope-worker.ts', import.meta.url))`.
 */
import {
  computeHistogram,
  computeParade,
  computeVectorscope,
} from "./scope-math";

export type ScopeKind = "histogram" | "parade" | "vectorscope";

export interface ScopeRequest {
  /** Correlation id echoed back so the client can drop stale frames. */
  seq: number;
  width: number;
  height: number;
  /** Raw RGBA bytes (ImageData.data). Transferred in. */
  buffer: ArrayBuffer;
  kinds: ScopeKind[];
}

export interface ScopeResponse {
  seq: number;
  histogram?: ReturnType<typeof computeHistogram>;
  parade?: ReturnType<typeof computeParade>;
  vectorscope?: ReturnType<typeof computeVectorscope>;
}

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (e: MessageEvent<ScopeRequest>) => {
  const { seq, width, height, buffer, kinds } = e.data;
  const data = new Uint8ClampedArray(buffer);
  const out: ScopeResponse = { seq };
  const transfer: Transferable[] = [];
  const buf = (b: ArrayBufferLike) => b as ArrayBuffer;

  if (kinds.includes("histogram")) {
    const h = computeHistogram(data, width, height);
    out.histogram = h;
    transfer.push(buf(h.r.buffer), buf(h.g.buffer), buf(h.b.buffer), buf(h.luma.buffer));
  }
  if (kinds.includes("parade")) {
    const p = computeParade(data, width, height);
    out.parade = p;
    transfer.push(buf(p.r.buffer), buf(p.g.buffer), buf(p.b.buffer));
  }
  if (kinds.includes("vectorscope")) {
    const v = computeVectorscope(data, width, height);
    out.vectorscope = v;
    transfer.push(buf(v.grid.buffer));
  }

  ctx.postMessage(out, transfer);
};
