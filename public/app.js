class SubsyncarrPlusClient {
  constructor() {
    this.ws = null;
    this.state = { currentRun: null, files: [], isRunning: false };
    this.reconnectInterval = 3000;
    this.historyCache = {}; // Cache run data for file lookups
    this.activity = {}; // srtPath -> what the engine is doing right now (live)
    // Elapsed times and "last output … ago" tick every second.
    setInterval(() => this.state.isRunning && this.renderProcessing(), 1000);

    this.initWebSocket();
    this.setupEventHandlers();
    this.fetchInitialState();
  }

  initWebSocket() {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    this.ws = new WebSocket(`${protocol}//${location.host}/ws`);

    this.ws.onopen = () => {
      console.log('WebSocket connected');
    };

    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      this.handleMessage(msg);
    };

    this.ws.onclose = () => {
      console.log('WebSocket disconnected, reconnecting...');
      setTimeout(() => this.initWebSocket(), this.reconnectInterval);
    };

    this.ws.onerror = (error) => {
      console.error('WebSocket error:', error);
    };
  }

  handleMessage(msg) {
    switch (msg.type) {
      case 'state':
        this.state = msg.data;
        this.render();
        break;
      case 'run:started':
        this.state.currentRun = msg.data;
        this.state.isRunning = true;
        this.render();
        break;
      case 'run:completed':
        this.state.currentRun = msg.data;
        this.state.isRunning = false;
        this.render();
        this.fetchHistory();
        window.Overview?.refresh();
        break;
      case 'run:cancelled':
        this.state.currentRun = msg.data;
        this.state.isRunning = false;
        this.render();
        this.fetchHistory();
        break;
      case 'file:updated':
        this.updateFile(msg.data.file);
        if (msg.data.run) {
          this.state.currentRun = msg.data.run;
        }
        this.render();
        break;
      case 'file:activity':
        this.activity[msg.data.srtPath] = msg.data;
        this.renderProgress();
        this.renderProcessing();
        break;
      case 'files:cleared':
        this.state.currentRun = msg.data.currentRun;
        this.state.files = msg.data.files;
        this.render();
        break;
    }
  }

  updateFile(fileData) {
    const index = this.state.files.findIndex((f) => f.file_path === fileData.file_path);
    if (index >= 0) {
      this.state.files[index] = fileData;
    } else {
      this.state.files.push(fileData);
    }
  }

  async fetchInitialState() {
    const response = await fetch('/api/status');
    const data = await response.json();
    this.state = data;
    this.activity = Object.fromEntries((data.activity || []).map((a) => [a.srtPath, a]));
    this.render();
    this.fetchHistory();
  }

  async fetchHistory() {
    const response = await fetch('/api/history');
    const history = await response.json();

    // Fetch file results for each run to calculate engine stats
    const historyWithStats = await Promise.all(
      history.map(async (run) => {
        try {
          const filesResponse = await fetch(`/api/runs/${run.id}`);
          const data = await filesResponse.json();
          const runWithFiles = { ...run, files: data.files || [] };
          // Cache for file list lookups
          this.historyCache[run.id] = runWithFiles;
          return runWithFiles;
        } catch (error) {
          console.error(`Failed to fetch files for run ${run.id}:`, error);
          return { ...run, files: [] };
        }
      }),
    );

    this.renderHistory(historyWithStats);
  }

  setupEventHandlers() {
    document.getElementById('startRun').addEventListener('click', () => {
      this.startRun();
    });

    document.getElementById('startCustom').addEventListener('click', () => {
      document.getElementById('customPathModal').classList.remove('hidden');
      document.getElementById('customPaths').value = ''; // Clear previous input
    });

    document.getElementById('stopRun').addEventListener('click', () => {
      this.stopRun();
    });

    document.getElementById('closeModal').addEventListener('click', () => {
      console.log('Close button clicked');
      document.getElementById('customPathModal').classList.add('hidden');
      document.getElementById('customPaths').value = '';
    });

    document.getElementById('cancelCustom').addEventListener('click', () => {
      document.getElementById('customPathModal').classList.add('hidden');
      document.getElementById('customPaths').value = '';
    });

    document.getElementById('submitCustom').addEventListener('click', () => {
      const paths = document
        .getElementById('customPaths')
        .value.split('\n')
        .map((p) => p.trim())
        .filter((p) => p.length > 0);

      document.getElementById('customPathModal').classList.add('hidden');
      document.getElementById('customPaths').value = '';
      this.startRun(paths);
    });

    // Close modal when clicking outside
    document.getElementById('customPathModal').addEventListener('click', (e) => {
      if (e.target.id === 'customPathModal') {
        document.getElementById('customPathModal').classList.add('hidden');
        document.getElementById('customPaths').value = '';
      }
    });

    // Logs modal handlers
    document.getElementById('closeLogsModal').addEventListener('click', () => {
      document.getElementById('logsModal').classList.add('hidden');
    });

    document.getElementById('closeLogsButton').addEventListener('click', () => {
      document.getElementById('logsModal').classList.add('hidden');
    });

    document.getElementById('copyLogs').addEventListener('click', async () => {
      const logsContent = document.getElementById('logsContent').textContent;
      try {
        await navigator.clipboard.writeText(logsContent);
        const btn = document.getElementById('copyLogs');
        const originalText = btn.textContent;
        btn.textContent = '✓ Copied!';
        setTimeout(() => {
          btn.textContent = originalText;
        }, 2000);
      } catch (err) {
        console.error('Failed to copy logs:', err);
        // Fallback method for older browsers or permission issues
        const textArea = document.createElement('textarea');
        textArea.value = logsContent;
        textArea.style.position = 'fixed';
        textArea.style.left = '-999999px';
        document.body.appendChild(textArea);
        textArea.select();
        try {
          document.execCommand('copy');
          const btn = document.getElementById('copyLogs');
          const originalText = btn.textContent;
          btn.textContent = '✓ Copied!';
          setTimeout(() => {
            btn.textContent = originalText;
          }, 2000);
        } catch (execErr) {
          console.error('Fallback copy also failed:', execErr);
          alert('Failed to copy logs to clipboard');
        }
        document.body.removeChild(textArea);
      }
    });

    // Close logs modal when clicking outside
    document.getElementById('logsModal').addEventListener('click', (e) => {
      if (e.target.id === 'logsModal') {
        document.getElementById('logsModal').classList.add('hidden');
      }
    });

    // Clear completed files
    document.getElementById('clearCompleted').addEventListener('click', () => {
      this.clearCompleted();
    });

    // File list modal handlers
    document.getElementById('closeFileListModal').addEventListener('click', () => {
      document.getElementById('fileListModal').classList.add('hidden');
    });

    document.getElementById('closeFileListButton').addEventListener('click', () => {
      document.getElementById('fileListModal').classList.add('hidden');
    });

    // Close file list modal when clicking outside
    document.getElementById('fileListModal').addEventListener('click', (e) => {
      if (e.target.id === 'fileListModal') {
        document.getElementById('fileListModal').classList.add('hidden');
      }
    });
  }

  async startRun(paths = null) {
    try {
      const response = await fetch('/api/run/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths }),
      });

      if (!response.ok) {
        const error = await response.json();
        alert(`Failed to start run: ${error.error}`);
      }
    } catch (error) {
      alert(`Failed to start run: ${error.message}`);
    }
  }

  async stopRun() {
    if (!confirm('Are you sure you want to stop the current run? All processing will be halted.')) {
      return;
    }

    try {
      const response = await fetch('/api/run/stop', {
        method: 'POST',
      });

      if (!response.ok) {
        const error = await response.json();
        alert(`Failed to stop run: ${error.error}`);
      }
    } catch (error) {
      alert(`Failed to stop run: ${error.message}`);
    }
  }

  async skipFile(filePath) {
    try {
      await fetch('/api/file/skip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePath }),
      });
    } catch (error) {
      console.error('Failed to skip file:', error);
    }
  }

  async viewLogs(runId) {
    try {
      const response = await fetch(`/api/runs/${runId}/logs`);
      const data = await response.json();

      document.getElementById('logsContent').textContent = data.logs || 'No logs available';
      document.getElementById('logsModal').classList.remove('hidden');
    } catch (error) {
      console.error('Failed to fetch logs:', error);
      alert('Failed to load logs');
    }
  }

  async clearCompleted() {
    if (!confirm('Are you sure you want to clear all completed and skipped files?')) {
      return;
    }

    try {
      const response = await fetch('/api/files/clear', {
        method: 'POST',
      });

      if (!response.ok) {
        throw new Error('Failed to clear files');
      }

      // State will be updated via WebSocket message
    } catch (error) {
      console.error('Failed to clear files:', error);
      alert('Failed to clear files');
    }
  }

  render() {
    this.renderProgress();
    this.renderFiles();
    this.updateButtonVisibility();
  }

  updateButtonVisibility() {
    const stopButton = document.getElementById('stopRun');
    const startButton = document.getElementById('startRun');
    const customButton = document.getElementById('startCustom');

    if (this.state.isRunning) {
      stopButton.classList.remove('hidden');
      startButton.classList.add('hidden');
      customButton.classList.add('hidden');
    } else {
      stopButton.classList.add('hidden');
      startButton.classList.remove('hidden');
      customButton.classList.remove('hidden');
    }
  }

  renderProgress() {
    const { currentRun } = this.state;
    const section = document.getElementById('currentRun');

    if (!currentRun || currentRun.status === 'completed') {
      section.classList.add('hidden');
      return;
    }

    section.classList.remove('hidden');

    // Engine steps done, plus how far the running engines are (from the percentages they print).
    const partial = Object.values(this.activity).reduce((sum, a) => sum + (a.percent != null ? a.percent / 100 : 0), 0);
    const percent =
      currentRun.total_engines > 0
        ? Math.min(100, ((currentRun.completed_engines + partial) / currentRun.total_engines) * 100)
        : 0;
    document.getElementById('progressFill').style.width = `${percent}%`;
    const done = (currentRun.completed || 0) + (currentRun.skipped || 0) + (currentRun.failed || 0);
    document.getElementById('progressText').textContent =
      `all files ${Math.round(percent)}% · ${done} of ${currentRun.total_files} done`;
    const source = window.UI.RUN_SOURCES[currentRun.source] || 'manual';
    document.getElementById('currentRunNote').textContent =
      `${source} run · started ${window.UI.formatRelative(currentRun.start_time)}`;
  }

  renderFiles() {
    const completed = this.state.files.filter((f) => ['completed', 'skipped', 'error'].includes(f.status));

    this.renderProcessing();

    // Render completed files
    const completedHtml = completed
      .map((file) => {
        const engines = JSON.parse(file.engines);
        return `
        <div class="file-card ${file.status}">
          <div class="file-name">${this.basename(file.file_path)}</div>
          ${this.renderEngineResults(engines, file.file_path)}
        </div>
      `;
      })
      .join('');

    document.getElementById('completedList').innerHTML =
      completedHtml || '<p class="empty">Nothing yet. Files show up here while a run works through them.</p>';
  }

  /** Live cards of the files being worked on: step, elapsed time, progress and the engine's last output. */
  renderProcessing() {
    const esc = (t) => this.escapeHtml(t ?? '');
    const run = this.state.currentRun;
    const stepsPerFile = run && run.total_files ? Math.max(1, Math.round(run.total_engines / run.total_files)) : 1;
    const processing = this.state.files.filter((f) => f.status === 'processing');
    const html = processing
      .map((file) => {
        let engines = {};
        try {
          engines = JSON.parse(file.engines || '{}');
        } catch {
          engines = {};
        }
        const a = this.activity[file.file_path];
        const engine = (a && a.engine) || file.current_engine;
        const stepName = engine === 'search' ? 'searching subtitles' : engine ? `syncing with ${engine}` : 'starting';
        const step = Math.min(stepsPerFile, Object.keys(engines).length + 1);
        const elapsed = a ? window.UI.formatDuration(Date.now() - a.startedAt) : '';
        const silentMs = a ? Date.now() - a.at : 0;
        const silent =
          a && silentMs > 180000
            ? `<div class="activity-warn">No output for ${window.UI.formatDuration(silentMs)}. Long steps (transcribing a film) can be quiet, but this may be stuck; it stops by itself at the timeout.</div>`
            : '';
        // This file: steps done plus the running step's own percentage (when its engine prints one).
        const stepPct = a && a.percent != null ? a.percent : null;
        const filePct = Math.min(100, ((step - 1 + (stepPct ?? 0) / 100) / stepsPerFile) * 100);
        const bar = `<div class="progress-wrapper step-progress"><div class="progress-bar"><div class="progress-fill" style="width:${filePct}%"></div></div><span class="progress-text">${Math.round(filePct)}%${stepPct != null ? ` · this step ${Math.round(stepPct)}%` : ''}</span></div>`;
        return `
        <div class="file-card processing">
          <div class="file-header">
            <div class="file-name">${esc(this.basename(file.file_path))}</div>
            <button class="btn-skip" onclick="client.skipFile('${file.file_path.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}')">Skip</button>
          </div>
          <div class="engine-status">Step ${step} of ${stepsPerFile}: <b>${esc(stepName)}</b>${elapsed ? ` · running ${elapsed}` : ''}</div>
          ${bar}
          ${
            a
              ? `<div class="activity-line"><span class="mono">${esc(a.line)}</span><span class="faint"> · ${silentMs < 5000 ? 'just now' : `${window.UI.formatDuration(silentMs)} ago`}</span></div>`
              : ''
          }
          ${silent}
          ${this.renderEngineResults(engines, file.file_path)}
        </div>`;
      })
      .join('');
    document.getElementById('filesInProgress').innerHTML = html;
  }

  renderEngineResults(engines, filePath) {
    return Object.entries(engines)
      .map(([name, result]) => {
        const icon = result.skipped ? '⊘' : result.success ? '✓' : '✗';
        const className = result.success ? 'success' : 'error';
        const duration = (result.duration / 1000).toFixed(1);
        // claudesynchro explains what it did (confidence, cuts, dropped/filled lines) - show it.
        const details =
          name === 'claudesynchro' && result.message
            ? `<div class="engine-details">${this.escapeHtml(result.message)}${
                filePath && !result.skipped
                  ? ` · <a href="/api/claudesynchro/report?file=${encodeURIComponent(filePath)}" target="_blank">report</a>`
                  : ''
              }</div>`
            : '';

        return `
        <div class="engine-result ${className}" title="${this.escapeHtml(result.message || '')}">
          <span>${icon} ${name}</span>
          <span class="duration">${duration}s</span>
        </div>${details}
      `;
      })
      .join('');
  }

  escapeHtml(text) {
    return String(text).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  }

  calculateEngineStats(files) {
    const stats = {
      ffsubsync: { pass: 0, fail: 0 },
      autosubsync: { pass: 0, fail: 0 },
      alass: { pass: 0, fail: 0 },
      claudesynchro: { pass: 0, fail: 0 },
    };

    files.forEach((file) => {
      try {
        const engines = JSON.parse(file.engines);
        Object.entries(engines).forEach(([engineName, result]) => {
          if (stats[engineName]) {
            if (result.success) {
              stats[engineName].pass++;
            } else {
              stats[engineName].fail++;
            }
          }
        });
      } catch (error) {
        console.error('Error parsing engine data:', error);
      }
    });

    return stats;
  }

  renderEngineCell(engineStats) {
    if (engineStats.pass === 0 && engineStats.fail === 0) {
      return '<td class="engine-cell">-</td>';
    }

    const parts = [];
    if (engineStats.pass > 0) {
      parts.push(`<span class="engine-pass">${engineStats.pass}</span>`);
    }
    if (engineStats.fail > 0) {
      parts.push(`<span class="engine-fail">${engineStats.fail}</span>`);
    }

    return `<td class="engine-cell">${parts.join('/')}</td>`;
  }

  renderHistory(runs) {
    const html = runs
      .map((run) => {
        const duration = run.end_time ? window.UI.formatDuration(run.end_time - run.start_time) : 'running';
        const engineStats = this.calculateEngineStats(run.files || []);

        // Make stats clickable if there are files in that category
        const completedCell =
          run.completed > 0
            ? `<span class="stat-clickable stat-completed" onclick="client.showFileList('${run.id}', 'completed')">${run.completed}</span>`
            : run.completed;
        const skippedCell =
          run.skipped > 0
            ? `<span class="stat-clickable stat-skipped" onclick="client.showFileList('${run.id}', 'skipped')">${run.skipped}</span>`
            : run.skipped;
        const failedCell =
          run.failed > 0
            ? `<span class="stat-clickable stat-failed" onclick="client.showFileList('${run.id}', 'failed')">${run.failed}</span>`
            : run.failed;

        return `
        <tr>
          <td>${window.UI.formatDateTime(run.start_time)}</td>
          <td class="nowrap">${this.runLabel(run)}</td>
          <td>${run.total_files}</td>
          <td>${completedCell}</td>
          <td>${skippedCell}</td>
          <td>${failedCell}</td>
          ${this.renderEngineCell(engineStats.ffsubsync)}
          ${this.renderEngineCell(engineStats.autosubsync)}
          ${this.renderEngineCell(engineStats.alass)}
          ${this.renderEngineCell(engineStats.claudesynchro)}
          <td>${duration}</td>
          <td>
            <button class="btn-view-logs" onclick="client.viewLogs('${run.id}')">Log</button>
          </td>
        </tr>
      `;
      })
      .join('');

    document.getElementById('historyBody').innerHTML =
      html || '<tr><td colspan="12" class="no-data">No runs yet</td></tr>';
    window.Overview?.setHistory(runs);
  }

  /** "Daily sync", "Subtitle search (after import)", with the status when it is not a plain success. */
  runLabel(run) {
    const names = {
      scheduled: 'Daily sync',
      manual: 'Sync (started here)',
      'manual-paths': 'Sync of folders',
      library: 'Sync from Library',
      subtitles: 'Subtitle search',
      'subtitles-auto': 'Subtitle search (auto)',
    };
    const name = names[run.source] || 'Sync';
    const status = run.status === 'completed' ? '' : ` <span class="status-badge ${run.status}">${run.status}</span>`;
    return `${name}${status}`;
  }

  basename(path) {
    return path.split('/').pop();
  }

  // Extract clean movie/show title from filename
  cleanFileName(filePath) {
    // Get just the filename from the path
    let name = filePath.split('/').pop();

    // Remove file extension (.srt, .eng.srt, .eng.sdh.srt, etc.)
    name = name.replace(
      /\.(eng|spa|fre|ger|ita|por|jpn|kor|chi|rus|ara|hin|pol|dut|swe|nor|dan|fin|tur|heb|tha|vie|ind|msa|hun|ces|slk|ron|bul|ukr|ell|srp|hrv|slv|lit|lav|est|cat|eus|glg|sdh)?\.(srt|sub|ass|ssa|vtt)$/i,
      '',
    );
    name = name.replace(/\.(srt|sub|ass|ssa|vtt)$/i, '');

    // Try to extract just the title with year
    // Pattern: "Movie Title (Year)" followed by metadata in brackets
    const titleMatch = name.match(/^(.+?\s*\(\d{4}\))/);
    if (titleMatch) {
      return titleMatch[1].trim();
    }

    // Fallback: remove common metadata patterns
    // Remove [imdbid-...], [Bluray-...], [AAC ...], [x265], etc.
    name = name.replace(/\s*\[.*?\]/g, '');
    // Remove release group tags at the end like -DDR, -YTS.MX
    name = name.replace(/\s*-[A-Za-z0-9.]+$/, '');
    // Clean up extra whitespace
    name = name.replace(/\s+/g, ' ').trim();

    return name || filePath.split('/').pop();
  }

  // Show files in a category for a specific run
  showFileList(runId, category) {
    const run = this.historyCache[runId];
    if (!run || !run.files) {
      alert('File data not available for this run');
      return;
    }

    let files = [];
    let title = '';

    switch (category) {
      case 'completed':
        files = run.files.filter((f) => f.status === 'completed');
        title = `Completed Files (${files.length})`;
        break;
      case 'skipped':
        files = run.files.filter((f) => f.status === 'skipped');
        title = `Skipped Files (${files.length})`;
        break;
      case 'failed':
        files = run.files.filter((f) => f.status === 'error');
        title = `Failed Files (${files.length})`;
        break;
      default:
        return;
    }

    document.getElementById('fileListTitle').textContent = title;

    if (files.length === 0) {
      document.getElementById('fileListContent').innerHTML =
        '<div class="file-list-empty">No files in this category</div>';
    } else {
      const html = files
        .map((file) => `<div class="file-list-item">${this.cleanFileName(file.file_path)}</div>`)
        .join('');
      document.getElementById('fileListContent').innerHTML = html;
    }

    document.getElementById('fileListModal').classList.remove('hidden');
  }
}

// Initialize client when DOM is ready
let client;
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    client = new SubsyncarrPlusClient();
    window.client = client;
  });
} else {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  client = new SubsyncarrPlusClient();
  window.client = client;
}
