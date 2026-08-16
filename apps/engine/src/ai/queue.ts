/**
 * AI job queue. Separate from the ffmpeg media queue (queue.ts) because AI jobs
 * (Whisper / CLIP / MiniLM on CPU) are heavy and single-threaded — we bound
 * them to concurrency 1 so we never run two model inferences at once, which on
 * a CPU-only box would just thrash. Media (ffmpeg) work keeps its own
 * concurrency-2 queue and runs in parallel with this one.
 */

type Task = () => Promise<void>;

interface Entry {
  task: Task;
  label: string;
  /** ms epoch when this entry started running; undefined while queued. */
  startedAt?: number;
}

export interface AiQueueSnapshot {
  pending: number;
  running: Array<{ label: string; startedAt: number }>;
  queued: string[];
}

class AiQueue {
  private queue: Entry[] = [];
  private activeEntries = new Set<Entry>();
  constructor(private readonly concurrency: number) {}

  /**
   * `label` names the work for the activity view. These jobs are long (Whisper
   * on CPU, CLIP model loads) and until now ran completely invisibly — a bare
   * pending count cannot distinguish "transcribing a 40-minute file" from
   * "wedged", which is the exact ambiguity that made stalls so hard to spot.
   */
  push(task: Task, label = "AI job"): void {
    this.queue.push({ task, label });
    this.pump();
  }

  get pending(): number {
    return this.queue.length + this.activeEntries.size;
  }

  snapshot(): AiQueueSnapshot {
    return {
      pending: this.pending,
      running: [...this.activeEntries].map((e) => ({
        label: e.label,
        startedAt: e.startedAt ?? Date.now(),
      })),
      queued: this.queue.map((e) => e.label),
    };
  }

  private pump(): void {
    while (this.activeEntries.size < this.concurrency && this.queue.length > 0) {
      const entry = this.queue.shift()!;
      entry.startedAt = Date.now();
      this.activeEntries.add(entry);
      entry
        .task()
        .catch(() => {
          /* task owns its errors; never crash the queue */
        })
        .finally(() => {
          this.activeEntries.delete(entry);
          this.pump();
        });
    }
  }
}

export const aiQueue = new AiQueue(1);
