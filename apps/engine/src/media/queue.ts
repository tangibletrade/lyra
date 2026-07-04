/**
 * Minimal in-process promise queue with fixed concurrency. Used to bound
 * simultaneous ffmpeg jobs (CONTRACT: concurrency 2).
 */

type Task = () => Promise<void>;

export class TaskQueue {
  private queue: Task[] = [];
  private active = 0;
  constructor(private readonly concurrency: number) {}

  push(task: Task): void {
    this.queue.push(task);
    this.pump();
  }

  private pump(): void {
    while (this.active < this.concurrency && this.queue.length > 0) {
      const task = this.queue.shift()!;
      this.active++;
      task()
        .catch(() => {
          /* task handles its own errors; never crash the queue */
        })
        .finally(() => {
          this.active--;
          this.pump();
        });
    }
  }
}

export const mediaQueue = new TaskQueue(2);
