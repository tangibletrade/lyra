/**
 * AI job queue. Separate from the ffmpeg media queue (queue.ts) because AI jobs
 * (Whisper / CLIP / MiniLM on CPU) are heavy and single-threaded — we bound
 * them to concurrency 1 so we never run two model inferences at once, which on
 * a CPU-only box would just thrash. Media (ffmpeg) work keeps its own
 * concurrency-2 queue and runs in parallel with this one.
 */

type Task = () => Promise<void>;

class AiQueue {
  private queue: Task[] = [];
  private active = 0;
  constructor(private readonly concurrency: number) {}

  push(task: Task): void {
    this.queue.push(task);
    this.pump();
  }

  get pending(): number {
    return this.queue.length + this.active;
  }

  private pump(): void {
    while (this.active < this.concurrency && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.active++;
      task()
        .catch(() => {
          /* task owns its errors; never crash the queue */
        })
        .finally(() => {
          this.active--;
          this.pump();
        });
    }
  }
}

export const aiQueue = new AiQueue(1);
