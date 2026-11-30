import { captureConsole } from './debugLog';
import { ProcessingEngine } from './processingEngine';
import { StateManager } from './stateManager';
import { ProcessingCoordinator } from './coordinator';
import { SubsyncarrPlusServer } from './server';
import { getRetentionConfig } from './config';
import { Scheduler } from './scheduler';
import { Library } from './library';
import { ensureEngineDirsOnPath } from './helpers';
import { SubtitleSearchService } from './subtitleSearch';
import { ReleaseCheckService } from './release/service';
import { ReleaseCheckSettings } from './release/settings';
import { ArrImportHandler } from './release/importHandler';
import { ArrLibrary } from './release/arrLibrary';
import { JellyfinNotifier } from './release/jellyfin';
import { getScanConfig } from './config';

// Keep recent log lines for the Diagnostics page.
captureConsole();

async function main() {
  const dbPath = process.env.DB_PATH || '/app/data/subsyncarr-plus.db';
  const port = parseInt(process.env.WEB_PORT || '3000', 10);
  const host = process.env.WEB_HOST || '127.0.0.1';

  console.log(`[${new Date().toISOString()}] Initializing Subsyncarr Plus Server...`);

  const addedToPath = ensureEngineDirsOnPath();
  if (addedToPath.length > 0) {
    console.log(
      `[${new Date().toISOString()}] PATH from the container settings was missing engine folders, added: ${addedToPath.join(', ')}`,
    );
  }

  const stateManager = new StateManager(dbPath);
  const engine = new ProcessingEngine();
  const coordinator = new ProcessingCoordinator(engine, stateManager);
  // Scheduled runs: daily time set in the UI (Warsaw time) or CRON_SCHEDULE
  const scheduler = new Scheduler(stateManager.settings, async () => {
    console.log(`[${new Date().toISOString()}] Starting scheduled run`);
    try {
      await coordinator.startRun({ source: 'scheduled' });
    } catch (error) {
      console.error(`[${new Date().toISOString()}] Scheduled run failed:`, error);
    }
  });
  scheduler.apply();

  const library = new Library(stateManager);
  // Finding subtitles: manual searches from the Subtitles page and the automatic search (if turned on)
  const subtitleSearch = new SubtitleSearchService(stateManager, library);
  subtitleSearch.attach(coordinator);
  engine.subtitleSearch = subtitleSearch;
  subtitleSearch.start();
  // Releases: marks Usenet releases with Polish subtitles inside for Sonarr/Radarr (newznab proxy)
  const releaseCheck = new ReleaseCheckService(
    stateManager.getDatabase(),
    new ReleaseCheckSettings(stateManager.getDatabase()),
  );
  // When no release has Polish subtitles inside: which versions do napisy24/OpenSubtitles have them for?
  releaseCheck.subtitleLookup = (query, folder) => subtitleSearch.lookup(query, folder);
  const arrLibrary = new ArrLibrary(
    stateManager.getDatabase(),
    (kind) => releaseCheck.arr(kind),
    (kind, keys) => releaseCheck.hunt(kind, keys),
  );
  subtitleSearch.metadata = (video) => arrLibrary.metadataFor(video);
  const jellyfin = new JellyfinNotifier(
    () => releaseCheck.settings.config().jellyfin,
    () => getScanConfig().includePaths,
  );
  releaseCheck.jellyfinTest = () => jellyfin.test();
  subtitleSearch.onSaved = (_video, subtitle, kind) => jellyfin.notify(subtitle, kind);
  arrLibrary.items().catch(() => undefined);

  // Videos still without Polish subtitles after N days: grab a release that has them inside.
  let replacing = false;
  const replaceTick = async () => {
    const config = releaseCheck.settings.config();
    if (!config.replaceEnabled || replacing) {
      return;
    }
    replacing = true;
    try {
      const { videos } = await subtitleSearch.listVideos();
      // Videos without Polish subtitles first, then those whose subtitles match the video weakly
      // (not marked as fine): a release with Polish subtitles inside is better than both.
      const byAge = (a: (typeof videos)[number], b: (typeof videos)[number]) =>
        (a.state?.first_seen ?? 0) - (b.state?.first_seen ?? 0);
      const missing = [
        ...videos.filter((v) => v.target === 'no' && v.state?.status === 'not-found' && !v.state.ignored).sort(byAge),
        ...videos.filter((v) => v.review === 'weak' && !v.state?.ignored).sort(byAge),
      ].map((v) => {
        const g = v.guess;
        const label =
          g.season != null && g.episode != null
            ? `${g.title} S${String(g.season).padStart(2, '0')}E${String(g.episode).padStart(2, '0')}`
            : `${g.title}${g.year ? ` (${g.year})` : ''}`;
        return { path: v.path, label, since: v.state?.first_seen ?? Date.now() };
      });
      await arrLibrary.autoReplace(missing, { afterDays: config.replaceAfterDays, perDay: config.replacePerDay });
    } catch (error) {
      console.log(
        `[${new Date().toISOString()}] [pl-replace] failed: ${error instanceof Error ? error.message : error}`,
      );
    } finally {
      replacing = false;
    }
  };
  setTimeout(replaceTick, 5 * 60 * 1000).unref?.();
  setInterval(replaceTick, 60 * 60 * 1000).unref?.();
  const server = new SubsyncarrPlusServer(
    coordinator,
    stateManager,
    scheduler,
    library,
    dbPath,
    subtitleSearch,
    releaseCheck,
    new ArrImportHandler(subtitleSearch, library),
    arrLibrary,
    jellyfin,
  );

  // Start HTTP server
  server.start(port, host);

  // Setup periodic database cleanup
  const retentionConfig = getRetentionConfig();
  const cleanupIntervalMs = retentionConfig.cleanupIntervalHours * 60 * 60 * 1000;

  setInterval(() => {
    console.log(`[${new Date().toISOString()}] Running database cleanup...`);

    const db = stateManager.getDatabase();
    const logFileManager = stateManager.getLogFileManager();

    // Trim old logs first (database field is now unused but kept for compatibility)
    const trimmed = db.trimOldLogs(retentionConfig.trimLogsDays, retentionConfig.maxLogSizeBytes);
    if (trimmed > 0) {
      console.log(`[${new Date().toISOString()}] Trimmed logs for ${trimmed} runs`);
    }

    // Delete old log files
    const deletedLogFiles = logFileManager.deleteOldLogs(retentionConfig.keepRunsDays);
    if (deletedLogFiles > 0) {
      console.log(`[${new Date().toISOString()}] Deleted ${deletedLogFiles} old log files`);
    }

    // Delete very old runs
    const deleted = db.deleteOldRuns(retentionConfig.keepRunsDays);
    if (deleted > 0) {
      console.log(`[${new Date().toISOString()}] Deleted ${deleted} old runs`);
      db.vacuum(); // Reclaim space
      console.log(`[${new Date().toISOString()}] Database vacuumed`);
    }

    const stats = db.getDatabaseStats();
    console.log(`[${new Date().toISOString()}] Database size: ${(stats.sizeBytes / 1024 / 1024).toFixed(2)} MB`);
  }, cleanupIntervalMs);

  // Run cleanup on startup after 5 seconds
  setTimeout(() => {
    console.log(`[${new Date().toISOString()}] Running initial database cleanup...`);
    const db = stateManager.getDatabase();
    const logFileManager = stateManager.getLogFileManager();
    db.trimOldLogs(retentionConfig.trimLogsDays, retentionConfig.maxLogSizeBytes);
    logFileManager.deleteOldLogs(retentionConfig.keepRunsDays);
    db.deleteOldRuns(retentionConfig.keepRunsDays);
    db.vacuum();
  }, 5000);

  // Log memory usage periodically
  setInterval(
    () => {
      const usage = process.memoryUsage();
      console.log(
        `[${new Date().toISOString()}] Memory: RSS=${(usage.rss / 1024 / 1024).toFixed(1)}MB, Heap=${(usage.heapUsed / 1024 / 1024).toFixed(1)}MB/${(usage.heapTotal / 1024 / 1024).toFixed(1)}MB`,
      );
    },
    5 * 60 * 1000,
  ); // Every 5 minutes

  // Graceful shutdown
  process.on('SIGTERM', () => {
    console.log(`[${new Date().toISOString()}] SIGTERM received, shutting down gracefully...`);
    subtitleSearch.stop();
    releaseCheck.close();
    server.close();
    stateManager.close();
    process.exit(0);
  });
}

main().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
