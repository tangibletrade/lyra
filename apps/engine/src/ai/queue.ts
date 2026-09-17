/**
 * AI job queue. Separate from the ffmpeg media queue (queue.ts) because AI jobs
 * (Whisper / CLIP / MiniLM on CPU) are heavy and single-threaded — we bound
 * them to concurrency 1 so we never run two model inferences at once, which on
 * a CPU-only box would just thrash. Media (ffmpeg) work keeps its own
 * concurrency-2 queue and runs in parallel with this one.
 *
 * Concurrency 1 has a failure mode of its own: ONE wedged job (a model
 * download that never completes, a decoder stuck on a corrupt file) holds
 * every job behind it forever, and nothing ever says so. Each entry therefore
 * carries a deadline. When it passes, the queue gives up on the entry —
 * releases its slot, fires `onTimeout` so the owner can mark the work failed,
 * and moves on. The underlying promise is not cancellable (the work is
 * in-process CPU inference), so it is left to finish or die on its own; what
 * changes is that it no longer blocks the line.
 */

/**
 * A queued unit of work.
 *
 * `isAbandoned()` tells the task that its deadline passed and the queue moved
 * on WITHOUT it. The work itself cannot be stopped — these are long native
 * calls (Whisper, ONNX) with no cancellation token — so the next best thing is
 * that a zombie never writes. Check it immediately before persisting anything;
 * results computed against state the queue has since reused are stale by
 * definition, and writing them silently overwrites whatever ran in the slot
 * afterwards.
 */
export type TaskContext = { isAbandoned: () => boolean };
type Task = (ctx: TaskContext) => Promise<void>;

export interface AiJobOptions {
  /** Give up waiting on the job after this long. Default AI_JOB_TIMEOUT_MS. */
  timeoutMs?: number;
  /**
   * Lower runs first (default 1). The analysis orchestrator queues each
   * asset's speech pass at 0 and its picture pass at 1, so on a forty-clip
   * upload every transcript exists before any frame is embedded — the cut
   * needs the words; the thumbnail can wait.
   */
  priority?: number;
  /** Called once if the deadline passes before the task settles. */
  onTimeout?: () => void | Promise<void>;
}

interface Entry {
  task: Task;
  label: string;
  timeoutMs: number;
  priority: number;
  /** Insertion order, so equal priorities stay FIFO. */
  seq: number;
  onTimeout?: AiJobOptions["onTimeout"];
  /** ms epoch when this entry started running; undefined while queued. */
  startedAt?: number;
  timedOut?: boolean;
}

export interface AiQueueSnapshot {
  pending: number;
  running: Array<{ label: string; startedAt: number; deadlineAt: number }>;
  queued: string[];
  /** Jobs the watchdog gave up on since boot. */
  timedOut: number;
  /**
   * Timed-out jobs whose native call is STILL RUNNING while the queue has
   * moved on. The concurrency limit does not bound these, so a non-zero value
   * means more heavy work is in flight than the memory limit allows.
   */
  abandoned: number;
}

/**
 * Default deadline for one analysis job. Whisper on CPU runs at roughly
 * real-time on a slow box, so a 40-minute file legitimately needs most of an
 * hour; anything past this is not "slow", it is stuck. Override with
 * LYRA_AI_JOB_TIMEOUT_MS.
 */
export const AI_JOB_TIMEOUT_MS = (() => {
  const raw = Number(process.env.LYRA_AI_JOB_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 60 * 60 * 1000;
})();

export class AiQueue {
  private queue: Entry[] = [];
  private activeEntries = new Set<Entry>();
  private timedOutCount = 0;
  private abandoned = 0;
  private seq = 0;
  constructor(
    private readonly concurrency: number,
    private readonly defaultTimeoutMs = AI_JOB_TIMEOUT_MS,
  ) {}

  /**
   * `label` names the work for the activity view. These jobs are long (Whisper
   * on CPU, CLIP model loads) and until now ran completely invisibly — a bare
   * pending count cannot distinguish "transcribing a 40-minute file" from
   * "wedged", which is the exact ambiguity that made stalls so hard to spot.
   */
  push(task: Task, label = "AI job", opts: AiJobOptions = {}): void {
    this.queue.push({
      task,
      label,
      timeoutMs: opts.timeoutMs ?? this.defaultTimeoutMs,
      onTimeout: opts.onTimeout,
      priority: opts.priority ?? 1,
      seq: this.seq++,
    });
    this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    this.pump();
  }

  /**
   * Drop every job that has not started yet, returning how many were dropped.
   *
   * Jobs already running are left alone on purpose: analysis stages are long
   * native calls (Whisper, ONNX) with no cancellation token, so the only honest
   * options are "let the current one finish" or "kill the process". The caller
   * is expected to clear the durable `ai_jobs` rows too — otherwise
   * `resumeAnalysisJobs` re-queues at the next boot exactly what was cancelled.
   */
  clearPending(predicate?: (label: string) => boolean): number {
    const before = this.queue.length;
    this.queue = predicate ? this.queue.filter((e) => !predicate(e.label)) : [];
    return before - this.queue.length;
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
        deadlineAt: (e.startedAt ?? Date.now()) + e.timeoutMs,
      })),
      queued: this.queue.map((e) => e.label),
      // Jobs whose deadline passed and whose slot was reused, but whose native
      // call is still running. The concurrency limit does not bound these.
      abandoned: this.abandoned,
      timedOut: this.timedOutCount,
    };
  }

  private pump(): void {
    while (this.activeEntries.size < this.concurrency && this.queue.length > 0) {
      const entry = this.queue.shift()!;
      entry.startedAt = Date.now();
      this.activeEntries.add(entry);

      const work = entry.task({ isAbandoned: () => entry.timedOut === true }).catch(() => {
        /* task owns its errors; never crash the queue */
      });

      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>((resolveDeadline) => {
        timer = setTimeout(() => {
          entry.timedOut = true;
          this.timedOutCount++;
          this.abandoned++;
          // eslint-disable-next-line no-console
          console.warn(
            `[lyra-ai] "${entry.label}" exceeded its ${Math.round(entry.timeoutMs / 1000)}s deadline — releasing the queue`,
          );
          Promise.resolve()
            .then(() => entry.onTimeout?.())
            .catch(() => {})
            .finally(resolveDeadline);
        }, entry.timeoutMs);
        // Never keep the process alive just to time out an idle job.
        timer.unref?.();
      });

      // When the abandoned work eventually settles, stop counting it.
      void work.finally(() => {
        if (entry.timedOut) this.abandoned = Math.max(0, this.abandoned - 1);
      });

      Promise.race([work, deadline]).finally(() => {
        if (timer) clearTimeout(timer);
        this.activeEntries.delete(entry);
        this.pump();
      });
    }
  }
}

export const aiQueue = new AiQueue(1);
