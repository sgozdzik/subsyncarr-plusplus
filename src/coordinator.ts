import { ProcessingEngine, RunRequest, SEARCH_STEP } from './processingEngine';
import { StateManager } from './stateManager';
import { findMatchingVideoFile } from './findMatchingVideoFile';
import { Run, RunSource } from './database';
import { once } from 'events';
import { ALL_ENGINES, getEnabledEngines } from './engines';

const MAX_QUEUED_RUNS = 20;

export interface SubmitResult {
  runId?: string;
  queued?: boolean;
  position?: number;
}

/** Engines for a request, in the canonical order; unknown names are ignored. */
export function resolveEngines(requested?: string[]): string[] {
  if (!requested || requested.length === 0) {
    return getEnabledEngines();
  }
  return ALL_ENGINES.filter((engine) => requested.includes(engine));
}

export interface FileActivity {
  srtPath: string;
  engine: string;
  /** When the current engine started on this file. */
  startedAt: number;
  /** Last line the engine printed, and when (a long silence may mean it is stuck). */
  line: string;
  at: number;
  /** Last percentage the engine printed (0-100), null when it prints none. */
  percent: number | null;
}

const ACTIVITY_EVERY_MS = 1000;

export class ProcessingCoordinator {
  private processingPromise: Promise<void> | null = null;
  private currentEngines: string[] = getEnabledEngines();
  private currentSource: RunSource = 'scheduled';
  private currentRequest: RunRequest | null = null;
  private currentRunId: string | null = null;
  private stopRequested: boolean = false;
  private queue: RunRequest[] = [];
  /** What each file in the run is doing right now (last output line, progress), for the Overview. */
  private activity = new Map<string, FileActivity>();
  private activitySent = new Map<string, number>();
  private activityTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private engine: ProcessingEngine,
    private stateManager: StateManager,
  ) {
    // Inject stateManager into engine so it can check skip status
    this.engine.stateManager = this.stateManager;

    this.setupEventHandlers();
  }

  private setupEventHandlers() {
    this.engine.on('log', (message: string) => {
      if (this.currentRunId) {
        this.stateManager.appendLog(this.currentRunId, message);
      }
    });

    this.engine.on('run:files_found', (files: string[]) => {
      // A subtitle search run has one more step per file (the search) before the engines.
      const steps = this.currentRequest?.videos ? [SEARCH_STEP, ...this.currentEngines] : this.currentEngines;
      this.currentRunId = this.stateManager.startRun(files.length, steps, this.currentSource);

      // Add all files to database as pending
      files.forEach((filePath) => {
        const videoPath = findMatchingVideoFile(filePath);
        this.stateManager.addFile(this.currentRunId!, filePath, videoPath);
      });
    });

    this.engine.on('file:started', ({ srtPath }: { srtPath: string }) => {
      if (this.currentRunId) {
        this.stateManager.updateFileStatus(this.currentRunId, srtPath, 'processing', null);
      }
    });

    this.engine.on('file:activity', ({ srtPath, engine, line }: { srtPath: string; engine: string; line: string }) => {
      const now = Date.now();
      const previous = this.activity.get(srtPath);
      const sameEngine = previous && previous.engine === engine;
      // tqdm and similar bars: "42%|████" — the last number before % is the progress.
      const matches = [...line.matchAll(/(\d{1,3}(?:\.\d+)?)\s?%/g)];
      const percent = matches.length ? Math.min(100, Number(matches[matches.length - 1][1])) : null;
      this.setActivity({
        srtPath,
        engine,
        startedAt: sameEngine ? previous.startedAt : now,
        line: line.replace(/\s+/g, ' ').trim().slice(0, 300),
        at: now,
        percent: percent ?? (sameEngine ? previous.percent : null),
      });
    });

    this.engine.on('file:engine_started', ({ srtPath, engine }: { srtPath: string; engine: string }) => {
      const now = Date.now();
      this.setActivity({ srtPath, engine, startedAt: now, line: `Starting ${engine}`, at: now, percent: null }, true);
      if (this.currentRunId) {
        this.stateManager.updateFileStatus(this.currentRunId, srtPath, 'processing', engine);
      }
    });

    this.engine.on(
      'file:engine_completed',
      ({
        srtPath,
        engine,
        result,
      }: {
        srtPath: string;
        engine: string;
        result: {
          success: boolean;
          duration: number;
          message: string;
          stdout?: string;
          stderr?: string;
          skipped?: boolean;
        };
      }) => {
        if (this.currentRunId) {
          this.stateManager.updateFileEngine(this.currentRunId, srtPath, engine, result);
          this.stateManager.incrementCompletedEngines(this.currentRunId);
        }
      },
    );

    this.engine.on('file:completed', ({ srtPath }: { srtPath: string }) => {
      this.clearActivity(srtPath);
      if (this.currentRunId) {
        this.stateManager.updateFileStatus(this.currentRunId, srtPath, 'completed', null);
        this.stateManager.incrementRunCounter(this.currentRunId, 'completed');
      }
    });

    this.engine.on('file:skipped', ({ srtPath }: { srtPath: string }) => {
      this.clearActivity(srtPath);
      if (this.currentRunId) {
        this.stateManager.updateFileStatus(this.currentRunId, srtPath, 'skipped', null);
        this.stateManager.incrementRunCounter(this.currentRunId, 'skipped');
      }
    });

    this.engine.on('file:no_video', ({ srtPath }: { srtPath: string }) => {
      this.clearActivity(srtPath);
      if (this.currentRunId) {
        this.stateManager.updateFileStatus(this.currentRunId, srtPath, 'error', null);
        this.stateManager.incrementRunCounter(this.currentRunId, 'failed');
      }
    });

    this.engine.on('file:failed', ({ srtPath }: { srtPath: string }) => {
      this.clearActivity(srtPath);
      if (this.currentRunId) {
        this.stateManager.updateFileStatus(this.currentRunId, srtPath, 'error', null);
        this.stateManager.incrementRunCounter(this.currentRunId, 'failed');
      }
    });
  }

  /** Live activity of the files being processed. */
  getActivity(): FileActivity[] {
    return [...this.activity.values()];
  }

  /** Stores the latest state and sends it to the browsers at most once a second per file. */
  private setActivity(entry: FileActivity, now = false): void {
    this.activity.set(entry.srtPath, entry);
    const send = () => {
      this.activityTimers.delete(entry.srtPath);
      this.activitySent.set(entry.srtPath, Date.now());
      const latest = this.activity.get(entry.srtPath);
      if (latest) {
        this.stateManager.emit('file:activity', latest);
      }
    };
    const wait = ACTIVITY_EVERY_MS - (Date.now() - (this.activitySent.get(entry.srtPath) ?? 0));
    if (now || wait <= 0) {
      clearTimeout(this.activityTimers.get(entry.srtPath));
      send();
    } else if (!this.activityTimers.has(entry.srtPath)) {
      this.activityTimers.set(entry.srtPath, setTimeout(send, wait));
    }
  }

  private clearActivity(srtPath: string): void {
    clearTimeout(this.activityTimers.get(srtPath));
    this.activityTimers.delete(srtPath);
    this.activity.delete(srtPath);
    this.activitySent.delete(srtPath);
  }

  /** Starts a run now, or queues it behind the run in progress (manual runs). */
  async submit(request: RunRequest): Promise<SubmitResult> {
    if (this.processingPromise) {
      if (this.queue.length >= MAX_QUEUED_RUNS) {
        throw new Error(`Too many queued runs (${MAX_QUEUED_RUNS})`);
      }
      this.queue.push(request);
      console.log(`[${new Date().toISOString()}] Run queued (${request.source}), position ${this.queue.length}`);
      return { queued: true, position: this.queue.length };
    }
    return { runId: await this.startRun(request) };
  }

  getQueue(): RunRequest[] {
    return [...this.queue];
  }

  /** The request being processed (null when idle). */
  getCurrentRequest(): RunRequest | null {
    return this.processingPromise ? this.currentRequest : null;
  }

  private startNextQueued(): void {
    const next = this.queue.shift();
    if (next) {
      setImmediate(() => {
        this.startRun(next).catch((error) => {
          console.error(`[${new Date().toISOString()}] Queued run failed to start:`, error);
        });
      });
    }
  }

  async startRun(request: RunRequest = { source: 'manual' }): Promise<string> {
    if (this.processingPromise) {
      console.log(`[${new Date().toISOString()}] Cannot start run: Another run is already in progress`);
      throw new Error('A run is already in progress');
    }

    console.log(`[${new Date().toISOString()}] Starting new processing run (${request.source})...`);
    this.engine.reset();
    this.currentRunId = null;
    this.stopRequested = false;
    this.currentEngines = resolveEngines(request.engines);
    this.currentSource = request.source;
    this.currentRequest = request;

    const ac = new AbortController();
    // Use events.once for cleaner listener handling with AbortSignal support
    const runStartedPromise = once(this.stateManager, 'run:started', { signal: ac.signal }).then(
      ([run]) => (run as Run).id,
    );

    // Suppress unhandled rejection when we abort this promise
    runStartedPromise.catch(() => {});

    const processPromise = this.engine.processRun(request, this.currentEngines);

    this.processingPromise = processPromise.finally(() => {
      this.processingPromise = null;
      const run = this.stateManager.getCurrentRun();
      if (run) {
        console.log(
          `[${new Date().toISOString()}] Run completed - Total: ${run.total_files}, Completed: ${run.completed}, Skipped: ${run.skipped}, Failed: ${run.failed}`,
        );
        this.stateManager.completeRun(run.id);
      }
      this.currentRunId = null;
      this.startNextQueued();
    });
    // Prevent unhandled rejection on the background promise property,
    // as the error is handled by the main startRun awaiter.
    this.processingPromise.catch(() => {});

    try {
      // Wait for run to be created or process to fail/finish
      const runId = await Promise.race([
        runStartedPromise,
        processPromise.then(() => {
          // Process finished. If run started, we should have the ID.
          const run = this.stateManager.getCurrentRun();
          if (!run) {
            throw new Error('Process completed without starting a run');
          }
          return run.id;
        }),
      ]);

      if (this.stopRequested) {
        console.log(`[${new Date().toISOString()}] Stop was requested during scan. Cancelling run: ${runId}`);
        this.stopRun();
        throw new Error('Run was stopped during initialization');
      }

      console.log(`[${new Date().toISOString()}] Run created with ID: ${runId}`);
      return runId;
    } finally {
      // Clean up the event listener if it hasn't fired yet
      ac.abort();
    }
  }

  skipFile(filePath: string): void {
    const fileName = filePath.split('/').pop();
    console.log(`[${new Date().toISOString()}] Skip requested for: ${fileName}`);
    this.engine.skipFile(filePath);
  }

  stopRun(): void {
    console.log(`[${new Date().toISOString()}] Stop run requested`);
    // Stopping also drops runs waiting in the queue.
    this.queue = [];
    const run = this.stateManager.getCurrentRun();
    if (!run) {
      if (this.isRunning()) {
        console.log(`[${new Date().toISOString()}] No run active yet (still scanning). Queuing stop...`);
        this.stopRequested = true;
        return;
      }
      throw new Error('No run is currently in progress');
    }

    // Get all files and cancel them
    const files = this.stateManager.getFileResults(run.id);
    const allFilePaths = files.map((f) => f.file_path);
    this.engine.stopAllProcessing(allFilePaths);

    // Mark run as cancelled
    this.stateManager.cancelRun(run.id);
  }

  isRunning(): boolean {
    return this.processingPromise !== null;
  }
}
