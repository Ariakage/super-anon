/**
 * Session watchdog (V2-04, phase 1): periodically inspects active runs
 * and cancels stalled ones. A run is stalled when it has produced no
 * events for `idleTimeoutMs`, or when its total age reaches the
 * `maxRunMs` hard cap regardless of activity; when both have expired
 * the hard cap wins and the reason reports the total running time.
 * Cancellation is recorded as a system `router.decision` on the
 * session before the run is cancelled, so the event stream explains
 * why the run ended. Log lines carry only the session id and the
 * reason — never event or error content.
 */

export interface ActiveRunSnapshot {
  sessionId: string;
  startedAtMs: number;
  lastActivityMs: number;
}

export interface WatchdogDeps {
  listActiveRuns(): readonly ActiveRunSnapshot[];
  cancelRun(sessionId: string): Promise<unknown> | unknown;
  recordDecision(sessionId: string, summary: string): boolean;
  idleTimeoutMs?: number; // default 600_000 (10 min with no events)
  maxRunMs?: number; // default 7_200_000 (2 h hard cap)
  intervalMs?: number; // default 30_000
  now?: () => Date;
  logger?: (line: string) => void;
}

const DEFAULT_IDLE_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_RUN_MS = 7_200_000;
const DEFAULT_INTERVAL_MS = 30_000;

function resolveThreshold(
  name: string,
  value: number | undefined,
  fallback: number,
): number {
  const resolved: unknown = value === undefined ? fallback : value;
  if (
    typeof resolved !== "number" ||
    !Number.isFinite(resolved) ||
    resolved <= 0
  ) {
    throw new TypeError(
      `Watchdog ${name} must be a finite number > 0`,
    );
  }
  return resolved;
}

export class SessionWatchdog {
  readonly #deps: WatchdogDeps;
  readonly #idleTimeoutMs: number;
  readonly #maxRunMs: number;
  readonly #intervalMs: number;
  readonly #now: () => Date;
  readonly #logger: (line: string) => void;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: WatchdogDeps) {
    this.#deps = deps;
    this.#idleTimeoutMs = resolveThreshold(
      "idleTimeoutMs",
      deps.idleTimeoutMs,
      DEFAULT_IDLE_TIMEOUT_MS,
    );
    this.#maxRunMs = resolveThreshold(
      "maxRunMs",
      deps.maxRunMs,
      DEFAULT_MAX_RUN_MS,
    );
    this.#intervalMs = resolveThreshold(
      "intervalMs",
      deps.intervalMs,
      DEFAULT_INTERVAL_MS,
    );
    this.#now = deps.now ?? ((): Date => new Date());
    this.#logger = deps.logger ?? ((): void => {});
  }

  /**
   * Inspect active runs once; resolve with the session ids acted on, in
   * snapshot order. A throwing `listActiveRuns` propagates to the caller.
   */
  async checkNow(nowMs?: number): Promise<string[]> {
    const now = nowMs ?? this.#now().getTime();
    const snapshots = this.#deps.listActiveRuns();
    const acted: string[] = [];
    for (const snapshot of snapshots) {
      const idleFor = now - snapshot.lastActivityMs;
      const age = now - snapshot.startedAtMs;
      const idleExpired = idleFor >= this.#idleTimeoutMs;
      const maxExpired = age >= this.#maxRunMs;
      if (!idleExpired && !maxExpired) {
        continue;
      }
      const reason = maxExpired
        ? `running ${age}ms`
        : `idle ${idleFor}ms`;
      this.#deps.recordDecision(
        snapshot.sessionId,
        `Watchdog: cancelling stalled run (${reason})`,
      );
      try {
        await this.#deps.cancelRun(snapshot.sessionId);
        this.#log(
          `watchdog cancelling stalled session ${snapshot.sessionId} (${reason})`,
        );
      } catch {
        this.#log(
          `watchdog failed to cancel session ${snapshot.sessionId}`,
        );
      }
      acted.push(snapshot.sessionId);
    }
    return acted;
  }

  /** Start the periodic check. Idempotent while running. */
  start(): void {
    if (this.#timer !== null) {
      return;
    }
    const timer = setInterval((): void => {
      void this.checkNow().catch((): void => {
        this.#log("watchdog check failed");
      });
    }, this.#intervalMs);
    this.#timer = timer;
    timer.unref?.();
  }

  /** Stop the periodic check. Idempotent. */
  async stop(): Promise<void> {
    if (this.#timer === null) {
      return;
    }
    clearInterval(this.#timer);
    this.#timer = null;
  }

  #log(line: string): void {
    try {
      this.#logger(line);
    } catch {
      // A broken logger must not break the watchdog.
    }
  }
}
