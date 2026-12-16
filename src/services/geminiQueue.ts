/**
 * Client-side throttle in front of /api/analyze-drawing.
 *
 * Every Gemini call in the app goes through this queue so that dropping five drawings
 * cannot fire five vision requests at the same second:
 *
 *  - one request in flight at a time,
 *  - a minimum gap between two requests (default 4 s, configurable),
 *  - a retry with exponential backoff when the API answers 429 / quota / "models busy",
 *    retrying the same drawing instead of dropping it,
 *  - after the last attempt fails the caller gets the error and falls back to the local path.
 *
 * The queue publishes a snapshot so the UI can say which drawing is being analysed and
 * how many are still waiting.
 */

export type GeminiJobStatus = 'queued' | 'running' | 'retrying' | 'done' | 'failed';

export interface GeminiJobSnapshot {
  id: string;
  drawingId: string;
  label: string;
  status: GeminiJobStatus;
  attempt: number;
  maxAttempts: number;
  /** Milliseconds until the next retry, only set while status is 'retrying'. */
  retryInMs: number | null;
  /** How many jobs are ahead of this one in the queue. */
  aheadCount: number;
  error?: string;
}

export type GeminiQueueListener = (snapshot: GeminiJobSnapshot[]) => void;

export interface GeminiQueueSettings {
  minGapMs: number;
  maxAttempts: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
}

export const DEFAULT_QUEUE_SETTINGS: GeminiQueueSettings = {
  minGapMs: 4000,
  maxAttempts: 3,
  baseBackoffMs: 5000,
  maxBackoffMs: 30000,
};

interface QueueJob {
  id: string;
  drawingId: string;
  label: string;
  task: () => Promise<unknown>;
  status: GeminiJobStatus;
  attempt: number;
  retryAt: number | null;
  lastError?: string;
  resolve: (value: any) => void;
  reject: (error: unknown) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

class GeminiRequestQueue {
  private jobs: QueueJob[] = [];
  private listeners = new Set<GeminiQueueListener>();
  private processing = false;
  private lastFinishedAt = 0;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private settings: GeminiQueueSettings = { ...DEFAULT_QUEUE_SETTINGS };

  configure(settings: Partial<GeminiQueueSettings>) {
    this.settings = { ...this.settings, ...settings };
    this.emit();
  }

  getSettings(): GeminiQueueSettings {
    return { ...this.settings };
  }

  subscribe(listener: GeminiQueueListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): GeminiJobSnapshot[] {
    return this.jobs.map((job, index) => ({
      id: job.id,
      drawingId: job.drawingId,
      label: job.label,
      status: job.status,
      attempt: job.attempt,
      maxAttempts: this.settings.maxAttempts,
      retryInMs: job.status === 'retrying' && job.retryAt ? Math.max(0, job.retryAt - Date.now()) : null,
      aheadCount: index,
      error: job.lastError,
    }));
  }

  /** True while this drawing already has a job waiting or running. */
  hasJobFor(drawingId: string): boolean {
    return this.jobs.some(job => job.drawingId === drawingId);
  }

  enqueue<T>(options: {
    drawingId: string;
    label: string;
    task: () => Promise<T>;
  }): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const job: QueueJob = {
        id: `gem-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        drawingId: options.drawingId,
        label: options.label,
        task: options.task,
        status: 'queued',
        attempt: 0,
        retryAt: null,
        resolve,
        reject,
      };
      this.jobs.push(job);
      this.emit();
      this.ensureTicker();
      void this.pump();
    });
  }

  private emit() {
    const snapshot = this.snapshot();
    this.listeners.forEach(listener => listener(snapshot));
  }

  private ensureTicker() {
    if (this.ticker) return;
    // Keeps the "retrying in 8s" countdown and the waiting count moving.
    this.ticker = setInterval(() => {
      this.emit();
      const active = this.jobs.some(
        job => job.status === 'retrying' || job.status === 'queued' || job.status === 'running'
      );
      if (!active && this.ticker) {
        clearInterval(this.ticker);
        this.ticker = null;
      }
    }, 500);
  }

  private async pump() {
    if (this.processing) return;
    this.processing = true;

    try {
      while (this.jobs.length > 0) {
        const job = this.jobs[0];

        // Minimum gap between two requests, measured from the end of the previous one.
        const waitForGap = this.lastFinishedAt + this.settings.minGapMs - Date.now();
        if (waitForGap > 0) {
          // A brand-new job stays 'queued'; a job that just failed a retry keeps 'retrying'
          // so the UI keeps showing the backoff instead of dropping back to plain waiting.
          if (job.attempt === 0 && job.status !== 'queued') {
            job.status = 'queued';
            this.emit();
          }
          await sleep(waitForGap);
          continue;
        }

        job.attempt += 1;
        job.status = 'running';
        job.retryAt = null;
        this.emit();

        try {
          const result = await job.task();
          this.jobs.shift();
          job.status = 'done';
          this.lastFinishedAt = Date.now();
          this.emit();
          job.resolve(result);
        } catch (error: any) {
          this.lastFinishedAt = Date.now();
          const retryable = error?.isRateLimit === true || error?.kind === 'rate_limit';
          const attemptsLeft = job.attempt < this.settings.maxAttempts;

          if (retryable && attemptsLeft) {
            const backoff = Math.min(
              this.settings.maxBackoffMs,
              this.settings.baseBackoffMs * Math.pow(2, job.attempt - 1)
            );
            job.status = 'retrying';
            job.retryAt = Date.now() + backoff;
            job.lastError = error?.message || 'Rate limited';
            this.emit();
            await sleep(backoff);
            continue;
          }

          this.jobs.shift();
          job.status = 'failed';
          this.emit();
          job.reject(error);
        }
      }
    } finally {
      this.processing = false;
      this.emit();
    }
  }
}

export const geminiQueue = new GeminiRequestQueue();
