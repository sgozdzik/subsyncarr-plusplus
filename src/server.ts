import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'http';
import { ProcessingCoordinator } from './coordinator';
import { StateManager } from './stateManager';
import { dirname, join } from 'path';
import { existsSync } from 'fs';
import { getScanConfig } from './config';
import { readFile } from 'fs/promises';
import { claudesynchroReportPath } from './generateClaudesynchroSubtitles';
import { Scheduler } from './scheduler';
import { Library, isInsideScanPaths } from './library';
import { collectDiagnostics, diskUsage, renderReport } from './diagnostics';
import { SCHEDULE_TIMEZONE } from './settings';
import { getEnabledEngines } from './engines';
import { SubtitleSearchService } from './subtitleSearch';
import { ReleaseCheckService } from './release/service';
import { ArrImportHandler } from './release/importHandler';
import { ArrLibrary } from './release/arrLibrary';
import { JellyfinNotifier } from './release/jellyfin';

export class SubsyncarrPlusServer {
  private app = express();
  private httpServer = createServer(this.app);
  private wss = new WebSocketServer({ server: this.httpServer, path: '/ws' });
  private clients: Set<WebSocket> = new Set();

  constructor(
    private coordinator: ProcessingCoordinator,
    private stateManager: StateManager,
    private scheduler: Scheduler,
    private library: Library,
    private dbPath: string,
    private subtitleSearch: SubtitleSearchService,
    private releaseCheck: ReleaseCheckService,
    private arrImports: ArrImportHandler,
    private arrLibrary: ArrLibrary | null = null,
    private jellyfin: JellyfinNotifier | null = null,
  ) {
    this.setupMiddleware();
    this.setupRoutes();
    this.setupWebSocket();
  }

  private setupMiddleware() {
    // Sonarr/Radarr webhooks carry the whole series/movie, larger than the default 100 KB.
    this.app.use(express.json({ limit: '5mb' }));
    // `extensions` lets /library, /settings and /diagnostics serve the matching .html pages.
    this.app.use(express.static(join(__dirname, '../public'), { extensions: ['html'] }));
  }

  private setupRoutes() {
    // Get configuration status
    this.app.get('/api/config', (req, res) => {
      console.log(`[${new Date().toISOString()}] GET /api/config`);
      const config = getScanConfig();
      const isDefaultPath = config.includePaths.length === 1 && config.includePaths[0] === '/scan_dir';

      res.json({
        paths: config.includePaths,
        excludePaths: config.excludePaths,
        isConfigured: !isDefaultPath,
        schedule: this.scheduler.info(),
        timezone: SCHEDULE_TIMEZONE,
        engines: getEnabledEngines(),
      });
    });

    // Get current status
    this.app.get('/api/status', (req, res) => {
      console.log(`[${new Date().toISOString()}] GET /api/status`);
      const currentRun = this.stateManager.getCurrentRun();
      res.json({
        currentRun,
        files: currentRun ? this.stateManager.getFileResults(currentRun.id) : [],
        isRunning: this.coordinator.isRunning(),
        queued: this.coordinator.getQueue().length,
        activity: this.coordinator.getActivity(),
      });
    });

    // Get run history
    this.app.get('/api/history', (req, res) => {
      const limit = parseInt(req.query.limit as string, 10) || 50;
      console.log(`[${new Date().toISOString()}] GET /api/history (limit: ${limit})`);
      res.json(this.stateManager.getRunHistory(limit));
    });

    // Get specific run details
    this.app.get('/api/runs/:id', (req, res) => {
      console.log(`[${new Date().toISOString()}] GET /api/runs/${req.params.id}`);
      const currentRun = this.stateManager.getCurrentRun();
      const requestedId = req.params.id;

      // Check current run first
      if (currentRun && currentRun.id === requestedId) {
        return res.json({
          run: currentRun,
          files: this.stateManager.getFileResults(currentRun.id),
        });
      }

      // Check history
      const history = this.stateManager.getRunHistory(1000);
      const run = history.find((r) => r.id === requestedId);

      if (!run) {
        return res.status(404).json({ error: 'Run not found' });
      }

      res.json({
        run,
        files: this.stateManager.getFileResults(run.id),
      });
    });

    // Get logs for a specific run
    this.app.get('/api/runs/:id/logs', (req, res) => {
      console.log(`[${new Date().toISOString()}] GET /api/runs/${req.params.id}/logs`);
      const requestedId = req.params.id;

      // Check if run exists (current or historical)
      const currentRun = this.stateManager.getCurrentRun();
      const history = this.stateManager.getRunHistory(1000);
      const run = currentRun?.id === requestedId ? currentRun : history.find((r) => r.id === requestedId);

      if (!run) {
        return res.status(404).json({ error: 'Run not found' });
      }

      // Read logs from file
      const logs = this.stateManager.getRunLogs(requestedId);
      res.json({ logs });
    });

    // Start a new run (queued if another run is in progress)
    this.app.post('/api/run/start', async (req, res) => {
      const { paths } = req.body as { paths?: string[] };
      console.log(
        `[${new Date().toISOString()}] POST /api/run/start${paths ? ` (custom paths: ${paths.join(', ')})` : ' (default paths)'}`,
      );
      try {
        const result = await this.coordinator.submit(
          paths && paths.length > 0 ? { source: 'manual-paths', paths } : { source: 'manual' },
        );
        res.status(result.queued ? 202 : 200).json(result);
      } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
      }
    });

    // Run selected files from the Library. These also run engines that were auto-skipped after failures.
    this.app.post('/api/run/files', async (req, res) => {
      const { files, engines, force } = req.body as { files?: unknown; engines?: unknown; force?: unknown };
      if (!Array.isArray(files) || files.length === 0 || !files.every((f) => typeof f === 'string')) {
        return res.status(400).json({ error: 'files must be a non-empty list of paths' });
      }
      const outside = (files as string[]).filter((f) => !isInsideScanPaths(f) || !existsSync(f));
      if (outside.length > 0) {
        return res.status(400).json({ error: `Not a subtitle file in the scan paths: ${outside[0]}` });
      }
      console.log(`[${new Date().toISOString()}] POST /api/run/files (${files.length} file(s))`);
      try {
        const result = await this.coordinator.submit({
          source: 'library',
          files: files as string[],
          engines: Array.isArray(engines) ? (engines as string[]) : undefined,
          force: force === true,
        });
        res.status(result.queued ? 202 : 200).json(result);
      } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
      }
    });

    // Settings edited in the UI (schedule in Warsaw time, timeouts, failure policy)
    this.app.get('/api/settings', (_req, res) => {
      res.json({
        ...this.stateManager.settings.snapshot(),
        scheduleInfo: this.scheduler.info(),
        timezone: SCHEDULE_TIMEZONE,
        envCron: process.env.CRON_SCHEDULE || '0 0 * * *',
      });
    });

    this.app.put('/api/settings', (req, res) => {
      try {
        this.stateManager.settings.update(req.body ?? {});
        this.scheduler.apply();
        this.library.invalidate();
        // Logins and keys never go into the log (it is shown on the Diagnostics page).
        const logged = JSON.stringify(req.body, (key, value) =>
          /password|apikey|api_key|token|secret/i.test(key) && value ? '***' : value,
        );
        console.log(`[${new Date().toISOString()}] Settings updated: ${logged}`);
        res.json({
          ...this.stateManager.settings.snapshot(),
          scheduleInfo: this.scheduler.info(),
          timezone: SCHEDULE_TIMEZONE,
          envCron: process.env.CRON_SCHEDULE || '0 0 * * *',
        });
      } catch (error) {
        res.status(400).json({ error: error instanceof Error ? error.message : 'Invalid settings' });
      }
    });

    // Library: every subtitle file in the scan paths with per-engine status
    this.app.get('/api/library', async (req, res) => {
      try {
        res.json(await this.library.get(req.query.refresh === '1'));
      } catch (error) {
        res.status(500).json({ error: error instanceof Error ? error.message : 'Scan failed' });
      }
    });

    this.app.get('/api/library/file', async (req, res) => {
      const filePath = typeof req.query.path === 'string' ? req.query.path : '';
      if (!filePath || !isInsideScanPaths(filePath)) {
        return res.status(400).json({ error: 'path must be inside the scan paths' });
      }
      const library = await this.library.get();
      const db = this.stateManager.getDatabase();
      let report: unknown = null;
      try {
        report = JSON.parse(await readFile(claudesynchroReportPath(filePath), 'utf8'));
      } catch {
        report = null;
      }
      res.json({
        file: library.files.find((f) => f.path === filePath) ?? null,
        engineStates: db.getEngineStatesForFile(filePath),
        history: db.getFileHistory(filePath, 10).map((h) => ({ ...h, engines: JSON.parse(h.engines || '{}') })),
        claudesynchroReport: report,
        maxFailures: this.stateManager.settings.maxFailures(),
      });
    });

    this.setupSubtitleRoutes();

    // Diagnostics for remote debugging
    this.app.get('/api/diagnostics', async (_req, res) => {
      res.json(
        await collectDiagnostics({
          stateManager: this.stateManager,
          coordinator: this.coordinator,
          scheduler: this.scheduler,
          dbPath: this.dbPath,
          subtitleSearch: this.subtitleSearch,
        }),
      );
    });

    // Used/free space of the media folders' filesystem(s) and the app data, for the Overview header
    this.app.get('/api/disk', (_req, res) => {
      res.json(diskUsage(getScanConfig().includePaths, [dirname(this.dbPath)]));
    });

    this.app.get('/api/diagnostics/report', async (req, res) => {
      const report = renderReport(
        await collectDiagnostics({
          stateManager: this.stateManager,
          coordinator: this.coordinator,
          scheduler: this.scheduler,
          dbPath: this.dbPath,
          subtitleSearch: this.subtitleSearch,
        }),
      );
      if (req.query.download === '1') {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        res.setHeader('Content-Disposition', `attachment; filename="subsyncarr-debug-${stamp}.md"`);
      }
      res.type('text/plain; charset=utf-8').send(report);
    });

    // Stop current run
    this.app.post('/api/run/stop', (_req, res) => {
      console.log(`[${new Date().toISOString()}] POST /api/run/stop`);
      try {
        this.coordinator.stopRun();
        res.json({ success: true });
      } catch (error) {
        console.log(
          `[${new Date().toISOString()}] Error stopping run: ${error instanceof Error ? error.message : 'Unknown error'}`,
        );
        res.status(500).json({
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    });

    // Skip a file
    this.app.post('/api/file/skip', (req, res) => {
      const { filePath } = req.body;

      if (!filePath) {
        console.log(`[${new Date().toISOString()}] POST /api/file/skip - Missing filePath`);
        return res.status(400).json({ error: 'filePath required' });
      }

      console.log(`[${new Date().toISOString()}] POST /api/file/skip - ${filePath.split('/').pop()}`);
      this.coordinator.skipFile(filePath);
      res.json({ success: true });
    });

    // Clear completed files
    this.app.post('/api/files/clear', (req, res) => {
      console.log(`[${new Date().toISOString()}] POST /api/files/clear`);
      this.stateManager.clearCompletedFiles();

      // Broadcast updated state to all clients
      const currentRun = this.stateManager.getCurrentRun();
      this.broadcast({
        type: 'files:cleared',
        data: {
          currentRun,
          files: currentRun
            ? this.stateManager.getFileResults(currentRun.id).filter((f) => f.status === 'processing')
            : [],
        },
      });

      res.json({ success: true });
    });

    // claudesynchro report for one subtitle file (cuts found, dropped/filled lines, confidence)
    this.app.get('/api/claudesynchro/report', async (req, res) => {
      const filePath = typeof req.query.file === 'string' ? req.query.file : '';
      if (!filePath) {
        return res.status(400).json({ error: 'file required' });
      }
      try {
        const report = await readFile(claudesynchroReportPath(filePath), 'utf8');
        res.type('application/json').send(report);
      } catch {
        res.status(404).json({ error: 'No claudesynchro report for this file yet' });
      }
    });

    // Get skip status statistics
    this.app.get('/api/skip-status', (_req, res) => {
      console.log(`[${new Date().toISOString()}] GET /api/skip-status`);
      const stats = this.stateManager.getFailureStats();
      res.json(stats);
    });

    // Get skip status for specific file
    this.app.get('/api/skip-status/:filePath(*)', (req, res) => {
      const filePath = decodeURIComponent(req.params.filePath);
      console.log(`[${new Date().toISOString()}] GET /api/skip-status/${filePath.split('/').pop()}`);

      const skippedEngines = this.stateManager.getSkippedEngines(filePath);
      res.json({ filePath, skippedEngines });
    });

    // Reset skip status for a file
    this.app.post('/api/skip-status/reset', (req, res) => {
      const { filePath, engine } = req.body;

      if (!filePath) {
        return res.status(400).json({ error: 'filePath required' });
      }

      console.log(
        `[${new Date().toISOString()}] POST /api/skip-status/reset - ${filePath.split('/').pop()}${engine ? ` (${engine})` : ' (all engines)'}`,
      );

      this.stateManager.resetSkipStatus(filePath, engine);
      res.json({ success: true });
    });
  }

  /** Subtitles page: videos without subtitles, search by title, downloads, search runs. */
  private setupSubtitleRoutes() {
    const handle =
      (action: (req: express.Request) => Promise<unknown> | unknown) =>
      async (req: express.Request, res: express.Response) => {
        try {
          res.json(await action(req));
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Unknown error';
          console.log(`[${new Date().toISOString()}] ${req.method} ${req.path} failed: ${message}`);
          res.status(/must be|required|not a |already exists/i.test(message) ? 400 : 500).json({ error: message });
        }
      };
    const body = (req: express.Request) => (req.body ?? {}) as Record<string, unknown>;

    this.app.get(
      '/api/subtitles',
      handle((req) => this.subtitleSearch.listVideos(req.query.refresh === '1')),
    );
    this.app.post(
      '/api/subtitles/search',
      handle((req) => {
        console.log(
          `[${new Date().toISOString()}] POST /api/subtitles/search ${String(body(req).video).split('/').pop()}`,
        );
        return this.subtitleSearch.searchCandidates(body(req).video, body(req).query as Record<string, unknown>);
      }),
    );
    this.app.post(
      '/api/subtitles/download',
      handle((req) => {
        const b = body(req);
        console.log(`[${new Date().toISOString()}] POST /api/subtitles/download ${String(b.video).split('/').pop()}`);
        return this.subtitleSearch.download(
          b.video,
          b.candidate,
          b.query as Record<string, unknown>,
          b.replace === true,
        );
      }),
    );
    this.app.post(
      '/api/subtitles/find',
      handle((req) => {
        const b = body(req);
        console.log(
          `[${new Date().toISOString()}] POST /api/subtitles/find (${Array.isArray(b.videos) ? b.videos.length : 0} video(s))`,
        );
        return this.subtitleSearch.queueFind(b.videos, {
          overrides: b.query as Record<string, unknown>,
          candidates: b.candidates,
        });
      }),
    );
    this.app.post(
      '/api/subtitles/run-due',
      handle(() => this.subtitleSearch.runDue('subtitles')),
    );
    this.app.put(
      '/api/subtitles/title',
      handle((req) => {
        const b = body(req);
        this.subtitleSearch.setTitle(b.titleKey, b.clear === true ? null : b);
        return { success: true };
      }),
    );
    this.app.post(
      '/api/subtitles/ignore',
      handle((req) => {
        this.subtitleSearch.setIgnored(body(req).video, body(req).ignored === true);
        return { success: true };
      }),
    );
    this.app.post(
      '/api/subtitles/review',
      handle((req) => {
        this.subtitleSearch.setReviewed(body(req).video, body(req).ok !== false);
        return { success: true };
      }),
    );
    this.app.post(
      '/api/subtitles/improve',
      handle((req) => {
        console.log(
          `[${new Date().toISOString()}] POST /api/subtitles/improve ${String(body(req).video).split('/').pop()}`,
        );
        return this.subtitleSearch.queueImprove(body(req).video);
      }),
    );
    this.app.post(
      '/api/subtitles/reset',
      handle((req) => {
        this.subtitleSearch.reset(body(req).video);
        return { success: true };
      }),
    );
    this.app.post(
      '/api/subtitles/check',
      handle((req) => this.subtitleSearch.check(body(req).provider)),
    );

    // Releases: newznab proxy for Sonarr/Radarr that marks releases with Polish subtitles inside
    const indexerProxy = async (req: express.Request, res: express.Response) => {
      const arr = String(req.params.arr).toLowerCase();
      if (arr !== 'sonarr' && arr !== 'radarr') {
        res
          .status(404)
          .type('application/xml')
          .send('<error code="300" description="Use /indexer/sonarr/... or /indexer/radarr/..."/>');
        return;
      }
      const query: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.query)) {
        query[key] = Array.isArray(value) ? String(value[0]) : String(value ?? '');
      }
      const result = await this.releaseCheck.handleIndexerRequest(arr, String(req.params.indexer), query);
      res.status(result.status).type(result.contentType).send(result.body);
    };
    this.app.get('/indexer/:arr/:indexer/api', indexerProxy);
    this.app.get('/indexer/:arr/:indexer', indexerProxy);

    this.app.get(
      '/api/releases',
      handle(() => ({
        ...this.releaseCheck.overview(),
        imports: this.arrImports.events,
        hunts: this.arrLibrary?.huntLog().slice(0, 50) ?? [],
        jellyfin: this.jellyfin?.events ?? [],
      })),
    );

    // Sonarr/Radarr library: posters, calendar, and finding a release with Polish subtitles inside.
    this.app.get(
      '/api/arr/items',
      handle(async (req) => {
        const items = this.arrLibrary ? await this.arrLibrary.items(req.query.refresh === '1') : [];
        return { items };
      }),
    );
    this.app.get('/api/arr/poster/:kind/:id', async (req, res) => {
      const kind = req.params.kind;
      const id = Number(req.params.id);
      if ((kind !== 'sonarr' && kind !== 'radarr') || !Number.isInteger(id) || !this.arrLibrary) {
        res.status(404).end();
        return;
      }
      try {
        const image = await this.arrLibrary.poster(kind, id);
        if (!image) {
          res.status(404).end();
          return;
        }
        res.set('Cache-Control', 'public, max-age=86400').type(image.type).send(image.body);
      } catch {
        res.status(404).end();
      }
    });
    this.app.get(
      '/api/arr/calendar',
      handle(async (req) => {
        const days = Math.min(30, Math.max(1, parseInt(String(req.query.days ?? '7'), 10) || 7));
        return this.arrLibrary ? this.arrLibrary.calendar(days) : { entries: [], errors: [] };
      }),
    );
    this.app.get(
      '/api/arr/recent',
      handle(async (req) => {
        const days = Math.min(60, Math.max(1, parseInt(String(req.query.days ?? '14'), 10) || 14));
        return this.arrLibrary ? this.arrLibrary.recent(days) : { imports: [], queue: [], errors: [] };
      }),
    );
    this.app.post(
      '/api/arr/releases',
      handle(async (req) => {
        const video = body(req).video;
        if (typeof video !== 'string' || !isInsideScanPaths(video) || !this.arrLibrary) {
          throw new Error('video must be a file in the scan paths');
        }
        console.log(`[${new Date().toISOString()}] POST /api/arr/releases ${video.split('/').pop()}`);
        const found = await this.arrLibrary.releasesFor(video);
        return { kind: found.item.kind, itemId: found.item.id, label: found.label, releases: found.releases };
      }),
    );
    this.app.post(
      '/api/arr/grab',
      handle(async (req) => {
        const b = body(req);
        if ((b.kind !== 'sonarr' && b.kind !== 'radarr') || !this.arrLibrary) {
          throw new Error('kind must be sonarr or radarr');
        }
        await this.arrLibrary.grab(b.kind, String(b.guid ?? ''), Number(b.indexerId));
        this.arrLibrary.logHunt({
          at: Date.now(),
          video: String(b.video ?? ''),
          label: String(b.label ?? ''),
          how: 'manual',
          outcome: 'grabbed',
          release: String(b.title ?? ''),
          message: 'picked by hand',
        });
        return { success: true };
      }),
    );
    // Sonarr/Radarr Connect → Webhook (On Import, On Upgrade): search subtitles for the new file now.
    this.app.post(
      '/api/hooks/arr',
      handle((req) => {
        const source = String(req.body?.instanceName || req.get('user-agent')?.split('/')[0] || 'unknown');
        return this.arrImports.receive(body(req), source);
      }),
    );
    this.app.put(
      '/api/releases/settings',
      handle((req) => {
        this.releaseCheck.settings.update(body(req));
        return this.releaseCheck.settings.snapshot();
      }),
    );
    this.app.post(
      '/api/releases/test',
      handle((req) => this.releaseCheck.test(String(body(req).what))),
    );
    this.app.post(
      '/api/releases/probe',
      handle((req) => this.releaseCheck.probeManual(body(req).link)),
    );
    this.app.post(
      '/api/releases/forget',
      handle((req) => ({ forgotten: this.releaseCheck.forget(body(req).key) })),
    );
  }

  private setupWebSocket() {
    this.wss.on('connection', (ws) => {
      console.log(`[${new Date().toISOString()}] WebSocket client connected (total: ${this.clients.size + 1})`);
      this.clients.add(ws);

      // Send initial state
      const currentRun = this.stateManager.getCurrentRun();
      ws.send(
        JSON.stringify({
          type: 'state',
          data: {
            currentRun,
            files: currentRun ? this.stateManager.getFileResults(currentRun.id) : [],
            isRunning: this.coordinator.isRunning(),
          },
        }),
      );

      ws.on('close', () => {
        this.clients.delete(ws);
        console.log(`[${new Date().toISOString()}] WebSocket client disconnected (total: ${this.clients.size})`);
      });
    });

    // Broadcast state changes to all clients
    this.stateManager.on('run:started', (run) => {
      console.log(`[${new Date().toISOString()}] Broadcasting run:started to ${this.clients.size} clients`);
      this.broadcast({ type: 'run:started', data: run });
    });

    this.stateManager.on('run:completed', (run) => {
      console.log(`[${new Date().toISOString()}] Broadcasting run:completed to ${this.clients.size} clients`);
      this.library.invalidate();
      this.broadcast({ type: 'run:completed', data: run });
    });

    this.stateManager.on('run:cancelled', (run) => {
      console.log(`[${new Date().toISOString()}] Broadcasting run:cancelled to ${this.clients.size} clients`);
      this.library.invalidate();
      this.broadcast({ type: 'run:cancelled', data: run });
    });

    this.stateManager.on('file:activity', (activity) => {
      this.broadcast({ type: 'file:activity', data: activity });
    });

    this.stateManager.on('file:updated', ({ file, run }) => {
      this.broadcast({ type: 'file:updated', data: { file, run } });
    });
  }

  private broadcast(message: unknown) {
    const data = JSON.stringify(message);
    this.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(data);
      }
    });
  }

  start(port: number = 3000, host: string = '127.0.0.1') {
    this.httpServer.listen(port, host, () => {
      console.log(`[${new Date().toISOString()}] Subsyncarr Plus UI available at http://${host}:${port}`);
    });
  }

  close() {
    this.httpServer.close();
    this.wss.close();
  }
}
