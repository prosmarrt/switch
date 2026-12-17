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

/**
 * Every request the app actually sends to the API, counted. One analysis is one request; a retry
 * after a 429 is a second one, and the user is told about it rather than it happening quietly.
 */
let apiRequestCount = 0;
export function apiRequestsSoFar(): number {
  return apiRequestCount;
}

export interface GeminiQueueSettings {
  minGapMs: number;
  maxAttempts: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
}

/**
 * The free tier for gemini-4-hydrogen allows 5 requests per minute, so the default gap is 12 s
 * (60000 / 12000 = 5 per minute). Lower it in the UI if the project moves to a paid tier.
 * A quota refusal is per minute, so the backoff waits 20 s, then 40 s, then 60 s: the queue rides
 * out a busy minute instead of giving up inside it.
 */
export const DEFAULT_QUEUE_SETTINGS: GeminiQueueSettings = {
  minGapMs: 12000,
  maxAttempts: 4,
  baseBackoffMs: 20000,
  maxBackoffMs: 60000,
};

export const MIN_GAP_PRESETS: { ms: number; label: string }[] = [
  { ms: 12000, label: '12 s apart · 5 per minute (Gemini free tier)' },
  { ms: 8000, label: '8 s apart · 7 per minute' },
  { ms: 6000, label: '6 s apart · 10 per minute' },
  { ms: 4000, label: '4 s apart · 15 per minute' },
  { ms: 1000, label: '1 s apart · 60 per minute (paid tier)' },
];

const GAP_STORAGE_KEY = 'prosmart_gemini_min_gap_ms';

function readStoredGap(): number | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(GAP_STORAGE_KEY);
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function storeGap(ms: number) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(GAP_STORAGE_KEY, String(ms));
  } catch {
    // Storage can be blocked; the queue still works with the in-memory value.
  }
}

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

  constructor() {
    const stored = readStoredGap();
    if (stored !== null) this.settings.minGapMs = stored;
  }

  configure(settings: Partial<GeminiQueueSettings>) {
    this.settings = { ...this.settings, ...settings };
    this.emit();
  }

  /** Change the minimum gap between two Gemini requests and remember it. */
  setMinGapMs(ms: number) {
    const value = Math.max(0, Math.round(ms));
    this.settings.minGapMs = value;
    storeGap(value);
    this.emit();
  }

  getMinGapMs(): number {
    return this.settings.minGapMs;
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
        apiRequestCount += 1;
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
