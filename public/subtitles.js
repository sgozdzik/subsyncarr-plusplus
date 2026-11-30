// Subtitles page: videos without subtitles, search by title, download by hand or pick the best match by content.
(function () {
  const { api, escapeHtml, formatDateTime, formatRelative, formatBytes, toast, connectLive } = window.UI;

  const state = {
    data: null,
    byPath: new Map(),
    roots: [],
    titleKeys: new Set(),
    expanded: new Set(load('subtitles.expanded', [])),
    selected: new Set(),
    running: new Map(),
    search: '',
    filter: load('subtitles.filter', 'missing'),
    modal: null,
  };

  function load(key, fallback) {
    try {
      const value = localStorage.getItem(key);
      return value ? JSON.parse(value) : fallback;
    } catch {
      return fallback;
    }
  }

  function save(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // storage unavailable (private mode); not critical
    }
  }

  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------- data

  async function fetchVideos(refresh) {
    $('libraryInfo').textContent = refresh ? 'Scanning folders…' : 'Loading…';
    $('rescan').disabled = true;
    try {
      state.data = await api(`/api/subtitles${refresh ? '?refresh=1' : ''}`);
      state.byPath = new Map(state.data.videos.map((v) => [v.path, v]));
      state.titleKeys = new Set(state.data.videos.map((v) => v.guess.titleKey));
      for (const path of [...state.selected]) {
        if (!state.byPath.has(path)) state.selected.delete(path);
      }
      buildTree();
      render();
    } catch (error) {
      $('libraryInfo').textContent = `Could not load the videos: ${error.message}`;
      toast(error.message, 'error');
    } finally {
      $('rescan').disabled = false;
    }
  }

  function buildTree() {
    const roots = state.data.roots.map((root) => ({
      path: root,
      name: root,
      folders: new Map(),
      videos: [],
      root: true,
    }));
    for (const video of state.data.videos) {
      const root = roots.find((r) => r.path === video.root);
      if (!root) continue;
      let node = root;
      let path = root.path.replace(/\/$/, '');
      for (const part of video.dir.slice(path.length).split('/').filter(Boolean)) {
        path = `${path}/${part}`;
        if (!node.folders.has(part)) {
          node.folders.set(part, { path, name: part, folders: new Map(), videos: [] });
        }
        node = node.folders.get(part);
      }
      node.videos.push(video);
    }
    state.roots = roots;
  }

  /** has | found | downloaded | untagged | missing | notfound | error | embedded | ignored */
  function statusOf(v) {
    const st = v.state;
    if (st && st.ignored) return 'ignored';
    if (v.target === 'yes') return st && ['found', 'downloaded'].includes(st.status) ? st.status : 'has';
    if (v.target === 'untagged') return 'untagged';
    if (!st) return 'missing';
    if (st.status === 'embedded') return 'embedded';
    if (st.status === 'not-found') return 'notfound';
    if (st.status === 'error') return 'error';
    return 'missing';
  }

  const NEEDS = ['missing', 'notfound', 'error'];

  function matches(v) {
    if (state.search && !v.path.toLowerCase().includes(state.search)) return false;
    const s = statusOf(v);
    switch (state.filter) {
      case 'missing':
        return NEEDS.includes(s);
      case 'found':
        return s === 'found' || s === 'downloaded';
      case 'notfound':
        return s === 'notfound' || s === 'error';
      case 'embedded':
        return s === 'embedded';
      case 'ignored':
        return s === 'ignored';
      default:
        return true;
    }
  }

  function videosUnder(node, out = []) {
    for (const v of node.videos) if (matches(v)) out.push(v);
    for (const child of node.folders.values()) videosUnder(child, out);
    return out;
  }

  function findFolder(path, nodes = state.roots) {
    for (const node of nodes) {
      if (node.path === path) return node;
      const found = findFolder(path, [...node.folders.values()]);
      if (found) return found;
    }
    return null;
  }

  // ---------------------------------------------------------------- rendering

  function lang() {
    return (state.data?.language || 'pl').toUpperCase();
  }

  function episodeLabel(v) {
    const g = v.guess;
    if (g.kind === 'episode' && g.season !== null && g.episode !== null) {
      return `S${String(g.season).padStart(2, '0')}E${String(g.episode).padStart(2, '0')}`;
    }
    return g.kind === 'movie' ? `${v.query.title || '?'}${v.query.year ? ` (${v.query.year})` : ''}` : '';
  }

  function statusBadge(v) {
    const st = v.state;
    const s = statusOf(v);
    const conf = st?.best_confidence != null ? ` ${Math.round(st.best_confidence * 100)}%` : '';
    const from = st?.provider ? ` from ${st.provider}${st.release_name ? ` (${st.release_name})` : ''}` : '';
    const when = st?.last_search ? ` on ${formatDateTime(st.last_search)}` : '';
    switch (s) {
      case 'has':
        return `<span class="pill pill-done" title="${escapeHtml(v.subtitles.map((x) => x.name).join('\n'))}">${lang()}</span>`;
      case 'found':
        return `<span class="pill pill-done" title="${escapeHtml(`Found by content${conf}${from}${when}\n${st.last_message || ''}`)}">${lang()} ✓${conf}</span>`;
      case 'downloaded':
        return `<span class="pill pill-done" title="${escapeHtml(`Downloaded by hand${from}${when}`)}">${lang()} ⬇</span>`;
      case 'untagged':
        return `<span class="pill pill-n-a" title="${escapeHtml(`Subtitles without a language tag:\n${v.subtitles.map((x) => x.name).join('\n')}`)}">untagged</span>`;
      case 'embedded':
        return `<span class="badge" title="${escapeHtml(st.last_message || '')}">embedded ${lang()}</span>`;
      case 'ignored':
        return '<span class="pill pill-n-a" title="Not searched automatically">ignored</span>';
      case 'notfound':
        return `<span class="pill pill-auto-skipped" title="${escapeHtml(`${st.attempts} search(es)${when}\n${st.last_message || ''}`)}">not found${st.attempts > 1 ? ` ×${st.attempts}` : ''}</span>`;
      case 'error':
        return `<span class="pill pill-failed" title="${escapeHtml(st.last_message || '')}">error</span>`;
      default:
        return `<span class="pill pill-not-run" title="${escapeHtml(st?.last_message || 'No subtitles in this language yet')}">missing</span>`;
    }
  }

  function autoHint(v) {
    if (!NEEDS.includes(statusOf(v)) || v.autoAt == null) return '';
    return v.autoAt <= Date.now()
      ? '<span class="muted small" title="The next automatic search will look at this video">auto: due</span>'
      : `<span class="muted small" title="${escapeHtml(formatDateTime(v.autoAt))}">auto ${escapeHtml(formatRelative(v.autoAt))}</span>`;
  }

  function renderVideo(v, depth) {
    const running = state.running.get(v.path);
    const s = statusOf(v);
    return `
      <div class="tree-row file${running ? ' running' : ''}" style="--depth:${depth}" data-video="${escapeHtml(v.path)}">
        <span class="caret-spacer"></span>
        <input type="checkbox" class="sel-video" ${state.selected.has(v.path) ? 'checked' : ''} />
        <span class="file-name" title="${escapeHtml(v.path)}">${escapeHtml(v.name)}</span>
        <span class="muted small nowrap">${escapeHtml(episodeLabel(v))}</span>
        ${statusBadge(v)} ${autoHint(v)}
        <span class="running-label">${running ? `⚙ ${escapeHtml(running)}` : ''}</span>
        <span class="row-actions">
          <button class="icon-btn" data-action="search" title="Search and pick by hand">🔍</button>
          <button class="icon-btn" data-action="find" title="Find the best match by content now">✨</button>
          ${v.guess.titleKey === v.path ? '<button class="icon-btn" data-action="title" title="Search title">✏</button>' : ''}
          <button class="icon-btn" data-action="ignore" title="${s === 'ignored' ? 'Search this video again' : 'Ignore: never search automatically'}">${s === 'ignored' ? '↺' : '⊘'}</button>
        </span>
      </div>`;
  }

  function renderFolder(node, depth, filtering) {
    const shown = videosUnder(node);
    if (shown.length === 0 && (filtering || !node.root)) return '';
    const open = filtering || state.expanded.has(node.path) || (node.root && !state.expanded.has(`!${node.path}`));
    const selectedCount = shown.filter((v) => state.selected.has(v.path)).length;
    const checked = shown.length > 0 && selectedCount === shown.length;
    const partial = selectedCount > 0 && !checked;
    const missing = shown.filter((v) => NEEDS.includes(statusOf(v))).length;
    const saved = state.data.titles.find((t) => t.title_key === node.path);
    const titleInfo = saved?.title ? ` · searched as “${escapeHtml(saved.title)}”` : '';
    let html = `
      <div class="tree-row folder${node.root ? ' root' : ''}" style="--depth:${depth}" data-folder="${escapeHtml(node.path)}">
        <button class="caret" data-action="toggle">${open ? '▾' : '▸'}</button>
        <input type="checkbox" class="sel-folder" ${checked ? 'checked' : ''} ${partial ? 'data-partial="1"' : ''} />
        <span class="folder-name" data-action="toggle">📁 ${escapeHtml(node.name)}</span>
        <span class="folder-count">${shown.length} video${shown.length === 1 ? '' : 's'}</span>
        <span class="folder-summary">${missing ? `<span class="warn">${missing} missing</span>` : ''}${titleInfo}</span>
        <span class="row-actions">
          ${state.titleKeys.has(node.path) ? '<button class="icon-btn" data-action="title" title="Search title for this show / film">✏</button>' : ''}
          ${missing ? '<button class="icon-btn" data-action="find-folder" title="Find subtitles for every missing video here">✨</button>' : ''}
        </span>
      </div>`;
    if (open) {
      const folders = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
      html += folders.map((child) => renderFolder(child, depth + 1, filtering)).join('');
      html += node.videos
        .filter(matches)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((v) => renderVideo(v, depth + 1))
        .join('');
    }
    return html;
  }

  function renderAuto() {
    const a = state.data.auto;
    let text;
    if (!a.enabled) {
      text =
        'Off. Turn it on in <a href="/settings#subtitle-search">Settings</a> to search for missing subtitles on a schedule.';
    } else {
      text = `On: every ${a.intervalHours} h, up to ${a.maxPerRun} videos per run${a.delayHours ? `; videos found by the scan wait ${a.delayHours} h first` : ''}. Imports from Sonarr/Radarr are searched right away.`;
      text += ` Last run: <strong>${a.lastRun ? escapeHtml(formatDateTime(a.lastRun)) : 'never'}</strong>`;
      text += ` · next: <strong>${a.nextRun ? escapeHtml(formatRelative(a.nextRun)) : '-'}</strong>`;
      text += ` · due now: <strong>${a.due ?? '?'}</strong> · waiting: ${a.waiting ?? '?'}`;
    }
    $('autoInfo').innerHTML = text;
    $('providers').innerHTML = state.data.providers
      .map((p) => {
        const cls = !p.enabled ? 'pill-n-a' : p.ready ? 'pill-done' : 'pill-auto-skipped';
        return `<span class="pill ${cls}" title="${escapeHtml(p.note)}">${escapeHtml(p.name)}${p.enabled ? '' : ' (off)'}</span> <span class="muted small">${escapeHtml(p.note)}</span>`;
      })
      .join(' &nbsp; ');
  }

  function render() {
    if (!state.data) return;
    renderAuto();
    const filtering = Boolean(state.search) || state.filter !== 'all';
    const videos = state.data.videos;
    const missing = videos.filter((v) => NEEDS.includes(statusOf(v))).length;
    const found = videos.filter((v) => ['found', 'downloaded'].includes(statusOf(v))).length;
    const shown = state.roots.reduce((n, root) => n + videosUnder(root).length, 0);
    let info = `${videos.length} video(s) · ${missing} without ${lang()} subtitles · ${found} found by Subsyncarr++`;
    if (filtering) info += ` · ${shown} shown`;
    info += ` · scanned ${formatDateTime(state.data.scannedAt)}`;
    if (state.data.errors.length) info += ` · ⚠ ${state.data.errors.length} folder(s) could not be read`;
    $('libraryInfo').textContent = info;
    $('statusFilter').value = state.filter;

    const html = state.roots.map((root) => renderFolder(root, 0, filtering)).join('');
    $('tree').innerHTML =
      html || `<p class="no-data">${filtering ? 'No videos match.' : 'No videos found in the scan paths.'}</p>`;
    $('tree')
      .querySelectorAll('[data-partial]')
      .forEach((el) => (el.indeterminate = true));
    const count = state.selected.size;
    $('selectionBar').classList.toggle('hidden', count === 0);
    document.body.classList.toggle('has-selection', count > 0);
    $('selectionCount').textContent = `${count} video${count === 1 ? '' : 's'} selected`;
  }

  function setRunning(videoPath, step) {
    if (step) state.running.set(videoPath, step);
    else state.running.delete(videoPath);
    const row = $('tree').querySelector(`[data-video="${CSS.escape(videoPath)}"]`);
    if (row) {
      row.classList.toggle('running', Boolean(step));
      row.querySelector('.running-label').textContent = step ? `⚙ ${step}` : '';
    }
  }

  function showBanner(text) {
    $('runBanner').classList.toggle('hidden', !text);
    $('runBanner').innerHTML = text || '';
  }

  // ---------------------------------------------------------------- actions

  function queuedText(result, what) {
    return result.queued
      ? `${what}: queued behind the current run (position ${result.position})`
      : `${what}: started — progress on the dashboard`;
  }

  async function findVideos(videos, extra = {}) {
    if (videos.length === 0) return;
    try {
      const result = await api('/api/subtitles/find', { method: 'POST', body: { videos, ...extra } });
      toast(queuedText(result, `Finding subtitles for ${result.count} video(s)`), 'success');
    } catch (error) {
      toast(`Could not start: ${error.message}`, 'error');
    }
  }

  async function toggleIgnore(v) {
    try {
      await api('/api/subtitles/ignore', {
        method: 'POST',
        body: { video: v.path, ignored: statusOf(v) !== 'ignored' },
      });
      await fetchVideos(false);
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  function toggleFolder(path) {
    const node = findFolder(path);
    const isOpen = state.expanded.has(path) || (node && node.root && !state.expanded.has(`!${path}`));
    if (node && node.root) {
      if (isOpen) state.expanded.add(`!${path}`);
      else state.expanded.delete(`!${path}`);
    } else if (isOpen) state.expanded.delete(path);
    else state.expanded.add(path);
    save('subtitles.expanded', [...state.expanded]);
    render();
  }

  function onTreeClick(event) {
    const row = event.target.closest('.tree-row');
    if (!row) return;
    const action = event.target.closest('[data-action]')?.dataset.action;
    const folderPath = row.dataset.folder;
    const video = row.dataset.video ? state.byPath.get(row.dataset.video) : null;

    if (event.target.classList.contains('sel-folder')) {
      const select = event.target.checked;
      videosUnder(findFolder(folderPath)).forEach((v) =>
        select ? state.selected.add(v.path) : state.selected.delete(v.path),
      );
      render();
      return;
    }
    if (event.target.classList.contains('sel-video')) {
      if (event.target.checked) state.selected.add(video.path);
      else state.selected.delete(video.path);
      render();
      return;
    }
    if (action === 'toggle' && folderPath) {
      toggleFolder(folderPath);
    } else if (action === 'find-folder') {
      const videos = videosUnder(findFolder(folderPath))
        .filter((v) => NEEDS.includes(statusOf(v)))
        .map((v) => v.path);
      if (videos.length > 20 && !confirm(`Find subtitles for ${videos.length} videos?`)) return;
      findVideos(videos);
    } else if (action === 'title') {
      openTitle(folderPath || video.path);
    } else if (action === 'search' && video) {
      openSearch(video);
    } else if (action === 'find' && video) {
      findVideos([video.path]);
    } else if (action === 'ignore' && video) {
      toggleIgnore(video);
    }
  }

  // ---------------------------------------------------------------- search dialog

  function relativeKey(key) {
    const root = state.data.roots.find((r) => key.startsWith(r));
    return root ? key.slice(root.length).replace(/^\//, '') || key : key;
  }

  function openSearch(v) {
    state.modal = { video: v, result: null };
    $('searchTitle').textContent = `Search subtitles: ${v.name}`;
    $('searchVideo').textContent = v.path;
    $('qTitle').value = v.query.title || '';
    $('qYear').value = v.query.year ?? '';
    $('qSeason').value = v.query.season ?? '';
    $('qEpisode').value = v.query.episode ?? '';
    $('qImdb').value = v.query.imdbId || '';
    $('rememberTitle').checked = false;
    $('rememberKey').textContent = relativeKey(v.guess.titleKey);
    $('searchNotes').innerHTML = '';
    $('searchResults').innerHTML = '';
    $('searchFindAll').disabled = true;
    $('searchModal').classList.remove('hidden');
    runSearch();
  }

  function formQuery() {
    const num = (id) => ($(id).value === '' ? null : Number($(id).value));
    return {
      title: $('qTitle').value.trim(),
      year: num('qYear'),
      season: num('qSeason'),
      episode: num('qEpisode'),
      imdbId: $('qImdb').value.trim() || null,
    };
  }

  async function runSearch() {
    const v = state.modal.video;
    const query = formQuery();
    $('searchResults').innerHTML = '<p class="no-data">Searching… (napisy24 is asked one request per second)</p>';
    $('searchFindAll').disabled = true;
    try {
      if ($('rememberTitle').checked) {
        await api('/api/subtitles/title', {
          method: 'PUT',
          body: { titleKey: v.guess.titleKey, title: query.title, year: query.year, imdbId: query.imdbId },
        });
      }
      const result = await api('/api/subtitles/search', { method: 'POST', body: { video: v.path, query } });
      if (state.modal?.video !== v) return;
      state.modal.result = result;
      state.modal.query = query;
      renderResults();
    } catch (error) {
      $('searchResults').innerHTML = `<p class="error-text">${escapeHtml(error.message)}</p>`;
    }
  }

  function renderResults() {
    const r = state.modal.result;
    const notes = [];
    if (r.embedded) notes.push(`The video already has an embedded ${lang()} subtitle track.`);
    if (r.targetExists)
      notes.push(`<code>${escapeHtml(r.target.split('/').pop())}</code> already exists; downloading replaces it.`);
    for (const [name, message] of Object.entries({ ...r.errors, ...r.skipped })) {
      notes.push(`${escapeHtml(name)}: ${escapeHtml(message)}`);
    }
    $('searchNotes').innerHTML = notes.map((n) => `<div class="warning-box small">${n}</div>`).join('');
    if (r.candidates.length === 0) {
      $('searchResults').innerHTML =
        '<p class="no-data">Nothing found. Try another title (the original or the Polish one), without the year, or with the IMDb id.</p>';
      return;
    }
    const rows = r.candidates
      .map((c, i) => {
        const releases = c.releases?.length ? c.releases : [c.title || ''];
        const more =
          releases.length > 1
            ? `<details><summary>+${releases.length - 1} more</summary>${releases.slice(1).map(escapeHtml).join('<br>')}</details>`
            : '';
        const hints = [
          ...(c.hints || []).map((h) => `<span class="hint">${escapeHtml(h)}</span>`),
          ...(c.flags || []).map((f) => `<span class="hint hint-bad">${escapeHtml(f)}</span>`),
          c.rejected
            ? `<span class="hint hint-bad" title="${escapeHtml(c.rejected.message || '')}">checked before${c.rejected.confidence != null ? `: ${Math.round(c.rejected.confidence * 100)}%` : ''}</span>`
            : '',
        ].join(' ');
        return `<tr>
          <td>${escapeHtml(c.provider)}</td>
          <td class="message-cell">${escapeHtml(releases[0])}${more}</td>
          <td>${c.fps ? escapeHtml(String(c.fps)) : ''}</td>
          <td class="nowrap">${c.video_size ? formatBytes(c.video_size) : ''}</td>
          <td>${c.downloads ?? ''}</td>
          <td>${escapeHtml(c.author || '')}</td>
          <td>${hints}</td>
          <td><button class="btn btn-secondary btn-sm" data-use="${i}">⬇ Use</button></td>
        </tr>`;
      })
      .join('');
    $('searchResults').innerHTML = `
      <p class="muted small">${r.candidates.length} result(s), best guess first. “Use” saves the file as
        <code>${escapeHtml(r.target.split('/').pop())}</code> and syncs it; “Check by content” downloads up to the
        configured number of candidates and keeps the one that matches the video.</p>
      <table class="details-table"><thead><tr><th>Site</th><th>Release</th><th>FPS</th><th title="Size of the video file the subtitles were made for">Video size</th><th>Downloads</th><th>By</th><th>Fit</th><th></th></tr></thead>
      <tbody>${rows}</tbody></table>`;
    $('searchFindAll').disabled = false;
  }

  async function useCandidate(index) {
    const { video, result, query } = state.modal;
    const candidate = result.candidates[index];
    if (result.targetExists && !confirm(`Replace ${result.target.split('/').pop()}?`)) return;
    try {
      const out = await api('/api/subtitles/download', {
        method: 'POST',
        body: { video: video.path, candidate, query, replace: result.targetExists },
      });
      toast(`${out.message}${out.run ? (out.run.queued ? ' · sync queued' : ' · syncing now') : ''}`, 'success');
      $('searchModal').classList.add('hidden');
      fetchVideos(false);
    } catch (error) {
      toast(`Download failed: ${error.message}`, 'error');
    }
  }

  // ---------------------------------------------------------------- title dialog

  function openTitle(key) {
    const saved = state.data.titles.find((t) => t.title_key === key);
    const sample = state.data.videos.find((v) => v.guess.titleKey === key);
    state.titleKey = key;
    $('titleKey').textContent = relativeKey(key);
    $('tTitle').value = saved?.title || sample?.guess.title || '';
    $('tYear').value = saved?.year ?? sample?.guess.year ?? '';
    $('tImdb').value = saved?.imdb_id || sample?.guess.imdbId || '';
    $('titleModal').classList.remove('hidden');
  }

  async function saveTitle(clear) {
    try {
      await api('/api/subtitles/title', {
        method: 'PUT',
        body: clear
          ? { titleKey: state.titleKey, clear: true }
          : {
              titleKey: state.titleKey,
              title: $('tTitle').value.trim(),
              year: $('tYear').value === '' ? null : Number($('tYear').value),
              imdbId: $('tImdb').value.trim() || null,
            },
      });
      $('titleModal').classList.add('hidden');
      toast(clear ? 'Using the folder name again' : 'Search title saved', 'success');
      fetchVideos(false);
    } catch (error) {
      toast(error.message, 'error');
    }
  }

  // ---------------------------------------------------------------- wiring

  function setup() {
    $('tree').addEventListener('click', onTreeClick);
    $('rescan').addEventListener('click', () => fetchVideos(true));
    let searchTimer;
    $('search').addEventListener('input', (e) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.search = e.target.value.trim().toLowerCase();
        render();
      }, 200);
    });
    $('statusFilter').addEventListener('change', (e) => {
      state.filter = e.target.value;
      save('subtitles.filter', state.filter);
      render();
    });
    $('expandAll').addEventListener('click', () => {
      const walk = (node) => {
        state.expanded.add(node.path);
        state.expanded.delete(`!${node.path}`);
        node.folders.forEach(walk);
      };
      state.roots.forEach(walk);
      save('subtitles.expanded', [...state.expanded]);
      render();
    });
    $('collapseAll').addEventListener('click', () => {
      state.expanded = new Set(state.roots.map((r) => `!${r.path}`));
      save('subtitles.expanded', [...state.expanded]);
      render();
    });
    $('clearSelection').addEventListener('click', () => {
      state.selected.clear();
      render();
    });
    $('findSelected').addEventListener('click', async () => {
      await findVideos([...state.selected]);
      state.selected.clear();
      render();
    });
    $('runDue').addEventListener('click', async () => {
      try {
        const result = await api('/api/subtitles/run-due', { method: 'POST' });
        toast(
          result.count ? queuedText(result, `Searching ${result.count} video(s)`) : 'No videos need subtitles',
          result.count ? 'success' : 'info',
        );
      } catch (error) {
        toast(error.message, 'error');
      }
    });

    for (const id of ['searchModal', 'titleModal']) {
      const modal = $(id);
      modal.addEventListener('click', (e) => {
        if (e.target === modal || e.target.hasAttribute('data-close')) modal.classList.add('hidden');
      });
    }
    $('searchForm').addEventListener('submit', (e) => {
      e.preventDefault();
      runSearch();
    });
    $('searchResults').addEventListener('click', (e) => {
      const button = e.target.closest('[data-use]');
      if (button) useCandidate(Number(button.dataset.use));
    });
    $('searchFindAll').addEventListener('click', async () => {
      const { video, result, query } = state.modal;
      await findVideos([video.path], { query, candidates: result.candidates });
      $('searchModal').classList.add('hidden');
    });
    $('searchReset').addEventListener('click', async () => {
      try {
        await api('/api/subtitles/reset', { method: 'POST', body: { video: state.modal.video.path } });
        toast('Earlier attempts forgotten', 'success');
        fetchVideos(false);
      } catch (error) {
        toast(error.message, 'error');
      }
    });
    $('titleForm').addEventListener('submit', (e) => {
      e.preventDefault();
      saveTitle(false);
    });
    $('titleClear').addEventListener('click', () => saveTitle(true));

    connectLive((msg) => {
      if (msg.type === 'file:updated') {
        const file = msg.data.file;
        if (file.video_path) {
          setRunning(file.video_path, file.status === 'processing' ? file.current_engine || 'starting' : null);
        }
      } else if (msg.type === 'run:started') {
        showBanner(
          `⚙ A run is in progress (${escapeHtml(msg.data.source || '')}). <a href="/">Open the dashboard</a>`,
        );
      } else if (msg.type === 'run:completed' || msg.type === 'run:cancelled') {
        showBanner('');
        state.running.clear();
        fetchVideos(false);
      } else if (msg.type === 'state' && msg.data.isRunning) {
        showBanner('⚙ A run is in progress. <a href="/">Open the dashboard</a>');
      }
    });

    fetchVideos(false);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setup);
  } else {
    setup();
  }
})();
