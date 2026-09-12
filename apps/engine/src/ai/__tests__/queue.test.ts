import { describe, it, expect } from "vitest";
import { AiQueue } from "../queue.js";

/**
 * The AI queue runs one job at a time. Before the deadline existed, one job
 * that never settled held every job behind it forever — with nothing logged
 * and nothing in the UI but a spinner. These pin the watchdog's contract.
 */

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("AiQueue deadline", () => {
  it("releases the slot when a job exceeds its deadline and runs the next one", async () => {
    const q = new AiQueue(1, 50);
    const order: string[] = [];
    let timedOut = 0;

    // Never settles.
    q.push(() => new Promise<void>(() => {}), "stuck", {
      onTimeout: () => {
        timedOut++;
      },
    });
    q.push(async () => {
      order.push("second");
    }, "next");

    expect(q.snapshot().running.map((r) => r.label)).toEqual(["stuck"]);
    expect(q.snapshot().queued).toEqual(["next"]);

    await tick(120);
    expect(timedOut).toBe(1);
    expect(order).toEqual(["second"]);
    expect(q.snapshot().timedOut).toBe(1);
    expect(q.pending).toBe(0);
  });

  it("does not fire the timeout for a job that finishes in time", async () => {
    const q = new AiQueue(1, 200);
    let timedOut = 0;
    q.push(async () => {
      await tick(10);
    }, "quick", { onTimeout: () => void timedOut++ });
    await tick(60);
    expect(timedOut).toBe(0);
    expect(q.pending).toBe(0);
  });

  it("honours a per-job deadline over the queue default", async () => {
    const q = new AiQueue(1, 10_000);
    let timedOut = 0;
    q.push(() => new Promise<void>(() => {}), "stuck", {
      timeoutMs: 30,
      onTimeout: () => void timedOut++,
    });
    await tick(80);
    expect(timedOut).toBe(1);
  });
});

describe("AiQueue priority", () => {
  it("runs lower-priority numbers first, FIFO within a priority", async () => {
    const q = new AiQueue(1, 1000);
    const order: string[] = [];
    // Block the queue so everything below is queued, not started.
    let release!: () => void;
    q.push(() => new Promise<void>((r) => (release = r)), "gate");
    q.push(async () => void order.push("picture-a"), "a", { priority: 1 });
    q.push(async () => void order.push("speech-a"), "a", { priority: 0 });
    q.push(async () => void order.push("picture-b"), "b", { priority: 1 });
    q.push(async () => void order.push("speech-b"), "b", { priority: 0 });
    expect(q.snapshot().queued).toEqual(["a", "b", "a", "b"]);
    release();
    await tick(30);
    expect(order).toEqual(["speech-a", "speech-b", "picture-a", "picture-b"]);
  });
});
