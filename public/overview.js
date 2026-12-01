// Overview: what the whole pipeline is doing (release check → import → subtitle search → sync), in one place.
(function () {
  const { api, escapeHtml: esc, formatRelative, formatDateTime, formatDuration, icon } = window.UI;

  const timeFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: window.UI.TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
  });
  const dayFmt = new Intl.DateTimeFormat('en-GB', { timeZone: window.UI.TIMEZONE, day: 'numeric', month: 'short' });
  const dayKey = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: window.UI.TIMEZONE }).format(new Date(t));

  /** "14:05", "yesterday 14:05", "28 Nov 14:05", "tomorrow 10:30". */
  function when(t) {
    if (!t) {
      return '—';
    }
    const today = dayKey(Date.now());
    const d = dayKey(t);
    const hm = timeFmt.format(new Date(t));
    if (d === today) {
      return hm;
    }
    if (d === dayKey(Date.now() - 86400000)) {
      return `yesterday ${hm}`;
    }
    if (d === dayKey(Date.now() + 86400000)) {
      return `tomorrow ${hm}`;
    }
    return `${dayFmt.format(new Date(t))} ${hm}`;
  }
  const ago = (t) => (t ? formatRelative(t) : 'never');
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const ARR = { sonarr: 'Sonarr', radarr: 'Radarr' };

  /** "Ted Lasso S04E08" / "Chocolat (2000)" from the subtitle search's guess. */
  function videoLabel(v) {
    const g = v.guess || {};
    if (g.title && g.season != null && g.episode != null) {
      return `${g.title} S${String(g.season).padStart(2, '0')}E${String(g.episode).padStart(2, '0')}`;
    }
    if (g.title) {
      return g.year ? `${g.title} (${g.year})` : g.title;
    }
    return v.name;
  }

  const state = { subs: null, releases: null, library: null, config: null, history: [], feedKind: '', feedLimit: 20 };

  // ------------------------------------------------------------------ data

  async function refresh() {
    const [subs, releases, library, config, calendar, recent, disk] = await Promise.allSettled([
      api('/api/subtitles'),
      api('/api/releases'),
      api('/api/library'),
      api('/api/config'),
      api('/api/arr/calendar?days=7'),
      api('/api/arr/recent?days=14'),
      api('/api/disk'),
    ]);
    state.disk = disk.status === 'fulfilled' ? disk.value : null;
    state.recent = recent.status === 'fulfilled' ? recent.value : null;
    state.calendar = calendar.status === 'fulfilled' ? calendar.value : null;
    state.subs = subs.status === 'fulfilled' ? subs.value : null;
    state.releases = releases.status === 'fulfilled' ? releases.value : null;
    state.library = library.status === 'fulfilled' ? library.value : null;
    state.config = config.status === 'fulfilled' ? config.value : null;
    state.errors = [subs, releases, library, config]
      .map((r, i) =>
        r.status === 'rejected' ? `${['Subtitles', 'Releases', 'Library', 'Config'][i]}: ${r.reason.message}` : null,
      )
      .filter(Boolean);
    render();
  }

  function setHistory(runs) {
    state.history = runs || [];
    render();
  }

  // ------------------------------------------------------------------ derived numbers

  function coverage() {
    const videos = state.subs?.videos || [];
    const c = { total: videos.length, file: 0, inside: 0, ignored: 0, notFound: 0, waiting: 0, missing: [] };
    for (const v of videos) {
      const st = v.state || {};
      if (v.target !== 'no') {
        c.file++;
      } else if (st.status === 'embedded') {
        c.inside++;
      } else if (st.ignored) {
        c.ignored++;
      } else {
        c.missing.push(v);
        if (st.status === 'not-found') {
          c.notFound++;
        } else {
          c.waiting++;
        }
      }
    }
    return c;
  }

  function syncStats() {
    const files = state.library?.files || [];
    const enabled = state.library?.enabledEngines || [];
    const s = { total: files.length, synced: 0, failed: 0, pending: 0, failedFiles: [] };
    for (const f of files) {
      const statuses = enabled.map((e) => f.engines?.[e]?.status).filter(Boolean);
      if (statuses.includes('done')) {
        s.synced++;
      } else if (statuses.includes('failed')) {
        s.failed++;
        s.failedFiles.push(f);
      } else {
        s.pending++;
      }
    }
    return s;
  }

  /** Provider failures quoted in "not found" messages, e.g. "napisy24 search failed: HTTP 403". */
  function providerErrors() {
    const found = new Map();
    for (const v of state.subs?.videos || []) {
      const msg = v.state?.last_message || '';
      for (const m of msg.matchAll(/(\w+) search failed: ([^);]+)/g)) {
        const key = `${m[1]}|${m[2].trim()}`;
        const entry = found.get(key) || { provider: m[1], error: m[2].trim(), count: 0, last: 0 };
        entry.count++;
        entry.last = Math.max(entry.last, v.state.last_search || 0);
        found.set(key, entry);
      }
    }
    return [...found.values()].sort((a, b) => b.last - a.last);
  }

  // ------------------------------------------------------------------ rendering

  function bar(parts) {
    const total = parts.reduce((n, p) => n + p.n, 0) || 1;
    return `<div class="stack-bar">${parts
      .filter((p) => p.n > 0)
      .map((p) => `<span class="${p.c}" style="width:${(p.n / total) * 100}%" title="${esc(p.label)}: ${p.n}"></span>`)
      .join('')}</div>
      <div class="legend">${parts
        .filter((p) => p.n > 0)
        .map((p) => `<span><i class="${p.c}"></i>${p.n} ${esc(p.label)}</span>`)
        .join('')}</div>`;
  }

  function renderKpis() {
    const el = document.getElementById('kpis');
    const cov = coverage();
    const sync = syncStats();
    const rel = state.releases;
    const auto = state.subs?.auto;
    const have = cov.file + cov.inside;
    const pct = cov.total ? Math.round((have / cov.total) * 100) : 0;

    const counts = rel?.counts7d || {};
    const checked = Object.values(counts).reduce((a, b) => a + b, 0);
    const nzbToday = Object.values(rel?.nzbToday || {}).reduce((a, b) => a + b, 0);
    const nzbLimit = (rel?.settings?.nzbPerDay || 0) * Math.max(1, (rel?.settings?.indexers || []).length);

    el.innerHTML = `
      <a class="kpi" href="/subtitles">
        <span class="eyebrow">Polish subtitles</span>
        <div class="kpi-value">${pct}%<small>${have} of ${cov.total} videos</small></div>
        ${bar([
          { n: cov.file, c: 'c-ok', label: 'subtitle file' },
          { n: cov.inside, c: 'c-info', label: 'inside the video' },
          { n: cov.missing.length, c: 'c-warn', label: 'missing' },
          { n: cov.ignored, c: 'c-muted', label: 'ignored' },
        ])}
      </a>
      <a class="kpi" href="/subtitles">
        <span class="eyebrow">Still missing</span>
        <div class="kpi-value">${cov.missing.length}<small>${cov.missing.length === 1 ? 'video' : 'videos'}</small></div>
        <div class="kpi-note">${cov.notFound} searched, nothing yet · ${cov.waiting} waiting</div>
        <div class="kpi-note">${
          auto?.enabled
            ? `Next automatic search <b>${when(auto.nextRun)}</b>${auto.due ? ` · ${auto.due} due` : ''}`
            : '<span class="warn">Automatic search is off</span>'
        }</div>
      </a>
      <a class="kpi" href="/releases">
        <span class="eyebrow">Releases checked · 7 days</span>
        <div class="kpi-value">${checked}<small>${checked === 1 ? 'release' : 'releases'}</small></div>
        ${bar([
          { n: counts.pl || 0, c: 'c-ok', label: 'PL text' },
          { n: counts['pl-image'] || 0, c: 'c-info', label: 'PL image' },
          { n: counts['no-pl'] || 0, c: 'c-muted', label: 'no PL' },
          { n: counts.unknown || 0, c: 'c-warn', label: 'unreadable' },
        ])}
        <div class="kpi-note">NZBs fetched today: ${nzbToday}${nzbLimit ? ` of ${nzbLimit}` : ''}</div>
      </a>
      <a class="kpi" href="/library">
        <span class="eyebrow">Synced subtitle files</span>
        <div class="kpi-value">${sync.synced}<small>of ${sync.total}</small></div>
        ${bar([
          { n: sync.synced, c: 'c-ok', label: 'synced' },
          { n: sync.pending, c: 'c-muted', label: 'not yet' },
          { n: sync.failed, c: 'c-bad', label: 'failed' },
        ])}
      </a>`;
    window.UI.setBadge('subtitles', cov.missing.length ? String(cov.missing.length) : '', 'warn');
  }

  function line(dotClass, html) {
    return `<div class="line"><span class="dot ${dotClass}"></span><span>${html}</span></div>`;
  }

  function renderPipeline() {
    const el = document.getElementById('pipeline');
    const rel = state.releases;
    const s = rel?.settings;
    const subs = state.subs;
    const auto = subs?.auto;
    const config = state.config;
    const lastSearch = (rel?.requests || []).find((r) => !/RSS/.test(r.type)) || rel?.requests?.[0];
    const quiet = rel?.quietPolls;
    const lastImport = (rel?.imports || []).find((e) => e.event === 'Download');
    const lastRun = state.history.find((r) => !String(r.source || '').startsWith('subtitles'));
    const lastAutoRun = state.history.find((r) => String(r.source || '').startsWith('subtitles'));

    // 1. Release check
    let search;
    if (!rel) {
      search = '<span class="bad">Could not load the release check</span>';
    } else if (lastSearch) {
      const st = lastSearch.stats || {};
      search = `<b>${ARR[lastSearch.arr] || lastSearch.arr}</b> searched <b>${esc(lastSearch.indexer)}</b> ${ago(lastSearch.at)}: ${plural(st.items || 0, 'release')}, ${st.wanted || 0} wanted, ${(st.probed || 0) + (st.cached || 0)} checked, <b>${st.tagged || 0} tagged</b>${st.srt ? `, ${st.srt} PLSRT` : ''}${st.txt ? `, ${st.txt} TXTSUBS` : ''}.`;
    } else {
      search = 'No searches from Sonarr or Radarr since the container started.';
    }
    const arrLine = (kind) =>
      s?.[kind]?.apiKeySet
        ? line('ok', `${ARR[kind]} connected <span class="faint">(${esc(s[kind].url)})</span>`)
        : line('bad', `${ARR[kind]}: API key missing`);
    const stage1 = `
      <div class="stage">
        <div class="stage-head"><span class="stage-num">1</span><span class="stage-title">Pick the release</span><span class="stage-where">Sonarr · Radarr</span></div>
        <div class="stage-main">${search}</div>
        <div class="stage-meta">
          ${s ? (s.enabled ? line('ok', 'Release check on') : line('warn', 'Release check is off: releases pass through untouched')) : ''}
          ${s ? arrLine('sonarr') + arrLine('radarr') : ''}
          ${s?.nntp?.host ? line(s.nntp.passwordSet ? 'ok' : 'bad', `Usenet ${esc(s.nntp.host)}, ${s.nntp.connections} connections`) : ''}
          ${
            s
              ? s.replaceEnabled
                ? line(
                    'ok',
                    `Still no subtitles after ${s.replaceAfterDays} days: a release with PL is grabbed (max ${s.replacePerDay}/day)`,
                  )
                : line('idle', 'Automatic replacement with a PL release is off')
              : ''
          }
          ${quiet?.count ? line('idle', `${plural(quiet.count, 'RSS poll')} with nothing wanted, last ${ago(quiet.lastAt)}`) : ''}
        </div>
        <div class="chips"><span class="chip ok">PLSUBS +50</span><span class="chip info">PLSRT +35</span><span class="chip accent">PLPGS +20</span><span class="chip" title="No Polish text track, but full text subtitles in another language: synced against them, Whisper not needed">TXTSUBS +10</span><span class="chip warn" title="Only Polish sound (dubbing, voice-over), no original track">PLAUDIO −60</span></div>
        <a class="more" href="/releases">Releases →</a>
      </div>`;

    // 2. Import
    let imp;
    if (lastImport) {
      const outcomes = [...new Set(lastImport.files.map((f) => f.outcome))].join('; ');
      imp = `<b>${esc(lastImport.source)}</b> imported <b>${esc(lastImport.title || 'a file')}</b> ${ago(lastImport.at)}${outcomes ? ` — ${esc(outcomes)}` : ''}.`;
    } else {
      imp = 'No imports since the container started. Sonarr and Radarr report each import here (Connect → Webhook).';
    }
    const tests = (rel?.imports || []).filter((e) => e.event === 'Test');
    const stage2 = `
      <div class="stage">
        <div class="stage-head"><span class="stage-num">2</span><span class="stage-title">Import</span><span class="stage-where">webhook</span></div>
        <div class="stage-main">${imp}</div>
        <div class="stage-meta">
          ${line('ok', 'New files are searched for subtitles 15 s after the import')}
          ${line('idle', 'Files with Polish subtitles inside are left alone')}
          ${tests.length ? line('ok', `Last test from ${esc(tests[0].source)} ${ago(tests[0].at)}`) : ''}
        </div>
      </div>`;

    // 3. Subtitle search
    let subsMain;
    if (!subs) {
      subsMain = '<span class="bad">Could not load the subtitle search</span>';
    } else if (auto?.enabled) {
      subsMain = `Next automatic search <b>${when(auto.nextRun)}</b>: ${auto.due ? `${auto.due} due` : 'nothing due'}${auto.waiting ? `, ${auto.waiting} waiting for a retry` : ''}.`;
    } else {
      subsMain =
        '<span class="warn">Automatic search is off.</span> Only imports and manual searches look for subtitles.';
    }
    const providers = (subs?.providers || [])
      .map(
        (p) =>
          `<span class="chip ${!p.enabled ? '' : p.ready ? 'ok' : 'bad'}" title="${esc(p.note || '')}">${esc(p.name)}${p.enabled ? '' : ' · off'}</span>`,
      )
      .join('');
    const stage3 = `
      <div class="stage">
        <div class="stage-head"><span class="stage-num">3</span><span class="stage-title">Find subtitles</span><span class="stage-where">napisy24 · OpenSubtitles</span></div>
        <div class="stage-main">${subsMain}</div>
        <div class="stage-meta">
          ${auto ? line(auto.enabled ? 'ok' : 'warn', `Every ${auto.intervalHours} h, up to ${auto.maxPerRun} videos per run`) : ''}
          ${lastAutoRun ? line('idle', `Last search run ${ago(lastAutoRun.start_time)}: ${plural(lastAutoRun.total_files, 'video')}`) : ''}
          ${line('idle', 'A subtitle is kept only when its text matches the video')}
          ${
            rel?.settings?.jellyfin?.apiKeySet
              ? line(
                  'ok',
                  `Jellyfin is told about new subtitles${rel.jellyfin?.[0] ? `, last ${ago(rel.jellyfin[0].at)}` : ''}`,
                )
              : line('idle', 'Jellyfin not connected (it finds new subtitles on its next scan)')
          }
        </div>
        <div class="chips">${providers}</div>
        <a class="more" href="/subtitles">Subtitles →</a>
      </div>`;

    // 4. Sync
    const sched = config?.schedule;
    const syncMain =
      sched && sched.enabled
        ? `Daily run <b>${when(sched.nextRun)}</b> (${formatRelative(sched.nextRun)}).`
        : 'No daily run: sync starts from Library or here.';
    const stage4 = `
      <div class="stage">
        <div class="stage-head"><span class="stage-num">4</span><span class="stage-title">Sync to the video</span><span class="stage-where">${(config?.engines || []).length} engines</span></div>
        <div class="stage-main">${syncMain}</div>
        <div class="stage-meta">
          ${
            lastRun
              ? line(
                  lastRun.failed ? 'warn' : 'ok',
                  `Last run ${ago(lastRun.start_time)}: ${lastRun.completed} synced, ${lastRun.skipped} skipped, ${lastRun.failed} failed`,
                )
              : line('idle', 'No sync runs yet')
          }
          ${config?.engines ? line('idle', esc(config.engines.join(' · '))) : ''}
          ${config?.paths ? line('idle', `Watching ${esc(config.paths.join(', '))}`) : ''}
        </div>
        <a class="more" href="/library">Library →</a>
      </div>`;

    el.innerHTML = stage1 + stage2 + stage3 + stage4;
    document.getElementById('pipelineUpdated').textContent = `updated ${timeFmt.format(new Date())}`;
  }

  // ------------------------------------------------------------------ activity feed

  function feedItems() {
    const items = [];
    const rel = state.releases;

    for (const r of rel?.requests || []) {
      const st = r.stats || {};
      if (/RSS/.test(r.type) && !st.wanted && !st.tagged) {
        continue; // Idle RSS polls every few minutes; counted in step 1 instead.
      }
      const chips = [
        `<span class="chip">${plural(st.items || 0, 'release')}</span>`,
        st.wanted ? `<span class="chip">${st.wanted} wanted</span>` : '',
        st.probed ? `<span class="chip">${st.probed} checked now</span>` : '',
        st.cached ? `<span class="chip">${st.cached} known</span>` : '',
        st.pending ? `<span class="chip warn">${st.pending} still checking</span>` : '',
        st.tagged ? `<span class="chip ok">${st.tagged} tagged</span>` : '',
        st.srt ? `<span class="chip info">${st.srt} PLSRT</span>` : '',
      ].join('');
      items.push({
        at: r.at,
        kind: 'release',
        cls: st.tagged ? 'release' : '',
        icon: 'search',
        title: `<b>${ARR[r.arr] || r.arr}</b> searched <b>${esc(r.indexer)}</b> <span class="faint">· ${esc(r.type)}</span>`,
        detail: `${chips} <span class="faint">${formatDuration(r.ms)}</span>`,
      });
    }

    for (const p of rel?.recent || []) {
      if (p.verdict !== 'pl' && p.verdict !== 'pl-image') {
        continue;
      }
      const pl = (p.tracks || []).filter((t) => /^(pol|pl)$/i.test(t.language || '')).length;
      items.push({
        at: p.created_at,
        kind: 'release',
        cls: 'release',
        icon: 'check',
        title:
          p.verdict === 'pl'
            ? `Polish subtitles inside <b>${esc(p.label || p.title)}</b>`
            : `Only image Polish subtitles in <b>${esc(p.label || p.title)}</b>`,
        detail: `<span class="mono">${esc(p.title)}</span>${pl ? ` · ${plural(pl, 'PL track')}` : ''}`,
      });
    }

    for (const h of rel?.hunts || []) {
      items.push({
        at: h.at,
        kind: 'release',
        cls: h.outcome === 'grabbed' ? 'release' : h.outcome === 'error' ? 'bad' : '',
        icon: h.outcome === 'grabbed' ? 'import' : 'search',
        title:
          h.outcome === 'grabbed'
            ? `Grabbed a release with Polish subtitles for <b>${esc(h.label)}</b>`
            : h.outcome === 'none'
              ? `No release with Polish subtitles for <b>${esc(h.label)}</b>`
              : `Replacing <b>${esc(h.label)}</b> failed`,
        detail: `${h.release ? `<span class="mono">${esc(h.release)}</span> · ` : ''}${esc(h.message || '')} · ${h.how === 'auto' ? 'automatic' : 'by hand'}`,
      });
    }

    for (const l of rel?.lookups || []) {
      items.push({
        at: l.at,
        kind: 'subs',
        cls: l.found ? 'subs' : '',
        icon: 'subtitles',
        title: `Asked subtitle sites about <b>${esc(l.label)}</b>`,
        detail: l.found
          ? `Polish subtitles exist for ${plural(l.found, 'release')}${l.releases?.length ? `: <span class="mono">${esc(l.releases.slice(0, 3).join(', '))}</span>` : ''}`
          : esc(l.message || 'No Polish subtitles yet, so no release got PLSRT'),
      });
    }

    for (const e of rel?.imports || []) {
      if (e.event !== 'Download') {
        continue;
      }
      items.push({
        at: e.at,
        kind: 'import',
        cls: 'import',
        icon: 'import',
        title: `<b>${esc(e.source)}</b> imported <b>${esc(e.title || 'a file')}</b>`,
        detail: e.files.map((f) => esc(f.outcome)).join(' · ') || 'no file paths in the event',
      });
    }

    for (const v of state.subs?.videos || []) {
      const st = v.state;
      if (!st || !st.last_search) {
        continue;
      }
      const name = esc(videoLabel(v));
      if (st.status === 'found') {
        items.push({
          at: st.updated_at || st.last_search,
          kind: 'subs',
          cls: 'subs',
          icon: 'check',
          title: `Found Polish subtitles for <b>${name}</b>`,
          detail: [
            st.provider ? `<span class="chip ok">${esc(st.provider)}</span>` : '',
            st.best_confidence != null ? `${Math.round(st.best_confidence * 100)}% match` : '',
            st.release_name ? `<span class="mono">${esc(st.release_name)}</span>` : '',
          ]
            .filter(Boolean)
            .join(' · '),
        });
      } else if (st.status === 'not-found') {
        items.push({
          at: st.last_search,
          kind: 'subs',
          cls: 'bad',
          icon: 'alert',
          title: `No Polish subtitles for <b>${name}</b>`,
          detail: `${esc((st.last_message || '').replace(/^No subtitles found for [^(]*/, '').replace(/^\((.*)\)$/, '$1') || `attempt ${st.attempts}`)}${st.next_search ? ` · retry ${when(st.next_search)}` : ''}`,
        });
      } else if (st.status === 'embedded') {
        items.push({
          at: st.last_search,
          kind: 'subs',
          cls: '',
          icon: 'check',
          title: `<b>${name}</b> already has Polish subtitles inside`,
          detail: 'Nothing to download',
        });
      }
    }

    for (const run of state.history) {
      const isSearch = String(run.source || '').startsWith('subtitles');
      if (isSearch && !run.completed && !run.failed && run.end_time) {
        continue; // Searches that changed nothing: each video's outcome is listed on its own.
      }
      items.push({
        at: run.start_time,
        kind: isSearch ? 'subs' : 'sync',
        cls: run.failed ? 'bad' : 'sync',
        icon: isSearch ? 'subtitles' : 'sync',
        title: `${window.client?.runLabel(run) || 'Run'} · ${plural(run.total_files, 'file')}`,
        detail: [
          run.completed ? `<span class="chip ok">${run.completed} done</span>` : '',
          run.skipped ? `<span class="chip">${run.skipped} skipped</span>` : '',
          run.failed ? `<span class="chip bad">${run.failed} failed</span>` : '',
          run.end_time
            ? `<span class="faint">${formatDuration(run.end_time - run.start_time)}</span>`
            : '<span class="chip info">running</span>',
        ].join(''),
      });
    }

    return items.filter((i) => i.at).sort((a, b) => b.at - a.at);
  }

  function renderFeed() {
    const all = feedItems().filter((i) => !state.feedKind || i.kind === state.feedKind);
    const shown = all.slice(0, state.feedLimit);
    const el = document.getElementById('feed');
    el.innerHTML =
      shown
        .map(
          (i) => `<li>
            <span class="feed-icon ${i.cls}">${icon(i.icon)}</span>
            <div><div class="feed-title">${i.title}</div>${i.detail ? `<div class="feed-detail">${i.detail}</div>` : ''}</div>
            <span class="feed-time" title="${esc(formatDateTime(i.at))}">${when(i.at)}</span>
          </li>`,
        )
        .join('') || '<li class="empty">Nothing here yet.</li>';
    document.getElementById('feedMore').classList.toggle('hidden', all.length <= shown.length);
  }

  // ------------------------------------------------------------------ attention + upcoming

  function renderAttention() {
    const items = [];
    const cov = coverage();
    const sync = syncStats();
    const rel = state.releases;
    const s = rel?.settings;

    for (const e of state.errors || []) {
      items.push({ level: 'bad', title: 'Could not load data', sub: esc(e) });
    }
    for (const p of state.subs?.providers || []) {
      if (p.enabled && !p.ready) {
        items.push({
          level: 'bad',
          title: `${esc(p.name)} is not ready`,
          sub: `${esc(p.note || '')} · <a href="/settings#subtitle-search">Settings</a>`,
        });
      }
    }
    for (const e of providerErrors().slice(0, 3)) {
      items.push({
        level: 'bad',
        title: `${esc(e.provider)} failed: ${esc(e.error)}`,
        sub: `In ${plural(e.count, 'search', 'searches')}, last ${ago(e.last)}. Results from it were missing.`,
      });
    }
    if (s) {
      for (const kind of ['sonarr', 'radarr']) {
        if (!s[kind]?.apiKeySet) {
          items.push({
            level: 'bad',
            title: `${ARR[kind]} API key missing`,
            sub: 'The release check cannot tell which releases are wanted. <a href="/releases">Releases</a>',
          });
        }
      }
      if (s.nntp && !s.nntp.passwordSet) {
        items.push({
          level: 'bad',
          title: 'Usenet login missing',
          sub: 'Releases cannot be looked inside. <a href="/releases">Releases</a>',
        });
      }
    }
    for (const err of [...(state.subs?.errors || []), ...(state.library?.errors || [])].slice(0, 3)) {
      items.push({
        level: 'bad',
        title: 'Scan error',
        sub: esc(typeof err === 'string' ? err : err.message || JSON.stringify(err)),
      });
    }
    if (cov.notFound) {
      const next = cov.missing
        .map((v) => v.state?.next_search)
        .filter(Boolean)
        .sort((a, b) => a - b)[0];
      const names = cov.missing
        .filter((v) => v.state?.status === 'not-found')
        .slice(0, 4)
        .map((v) => esc(videoLabel(v)));
      items.push({
        level: 'warn',
        title: `${plural(cov.notFound, 'video')} without Polish subtitles anywhere yet`,
        sub: `${names.join(', ')}${cov.notFound > names.length ? '…' : ''}${next ? ` · next retry ${when(next)}` : ''} · <a href="/subtitles">Subtitles</a>`,
      });
    }
    const weak = (state.subs?.videos || [])
      .filter((v) => v.review === 'weak')
      .sort((a, b) => a.state.best_confidence - b.state.best_confidence);
    if (weak.length) {
      items.push({
        level: 'warn',
        title: `${plural(weak.length, 'subtitle')} matching the video weakly`,
        sub: `${weak
          .slice(0, 3)
          .map((v) => `${esc(videoLabel(v))} (${Math.round(v.state.best_confidence * 100)}%)`)
          .join(
            ', ',
          )}${weak.length > 3 ? '…' : ''} · may be for another cut or drift · <a href="/subtitles#reviewSection">Review</a>`,
      });
    }
    if (sync.failed) {
      items.push({
        level: 'warn',
        title: `${plural(sync.failed, 'subtitle file')} failed to sync`,
        sub: `${sync.failedFiles
          .slice(0, 3)
          .map((f) => esc(f.name))
          .join(', ')} · <a href="/library">Library</a>`,
      });
    }
    for (const q of (state.recent?.queue || []).filter((x) => /blocked|failed/i.test(x.state))) {
      items.push({
        level: 'bad',
        title: `${esc(q.title)}: ${q.state === 'importBlocked' ? 'downloaded, but not imported' : 'download failed'}`,
        sub: `${esc(q.message || q.release)} · ${q.kind === 'sonarr' ? 'Sonarr' : 'Radarr'} → Activity → Queue`,
      });
    }
    const counts = rel?.counts7d || {};
    const checked = Object.values(counts).reduce((a, b) => a + b, 0);
    if (checked >= 10 && (counts.unknown || 0) / checked > 0.4) {
      items.push({
        level: '',
        title: `${counts.unknown} of ${checked} checked releases could not be read inside`,
        sub: 'Mostly compressed 7z posts or articles removed from Usenet. They are ranked as if nothing was known.',
      });
    }

    const el = document.getElementById('attention');
    el.innerHTML = items.length
      ? `<ul class="attention">${items
          .map(
            (i) =>
              `<li class="${i.level}"><span class="dot ${i.level || 'idle'}"></span><div><b>${i.title}</b><div class="sub">${i.sub || ''}</div></div></li>`,
          )
          .join('')}</ul>`
      : `<div class="all-good"><span class="dot ok"></span>Everything is working.</div>`;
  }

  function renderUpcoming() {
    const rows = [];
    const sched = state.config?.schedule;
    const auto = state.subs?.auto;
    if (auto?.enabled && auto.nextRun) {
      rows.push([auto.nextRun, 'Automatic subtitle search', auto.due ? `${auto.due} due` : '']);
    }
    if (sched?.enabled && sched.nextRun) {
      rows.push([sched.nextRun, 'Daily sync', esc(sched.description || '')]);
    }
    const retries = (state.subs?.videos || [])
      .filter((v) => v.target === 'no' && v.state?.next_search && v.state.next_search > Date.now() && !v.state.ignored)
      .sort((a, b) => a.state.next_search - b.state.next_search);
    if (retries.length) {
      rows.push([
        retries[0].state.next_search,
        `Retry ${esc(videoLabel(retries[0]))}`,
        retries.length > 1 ? `+${retries.length - 1} later` : '',
      ]);
    }
    rows.sort((a, b) => a[0] - b[0]);
    document.getElementById('upcoming').innerHTML =
      rows
        .map(
          ([t, what, note]) =>
            `<div class="row"><div>${what}${note ? `<div class="faint small">${note}</div>` : ''}</div><span class="when" title="${esc(formatRelative(t))}">${when(t)}</span></div>`,
        )
        .join('') || '<p class="empty">Nothing scheduled.</p>';
  }

  /** Polish subtitles of an imported file, from what we know about it now. */
  function plStatus(entry, videos) {
    if (/(^|[^A-Za-z0-9])PLSUBS([^A-Za-z0-9]|$)/.test(entry.release)) {
      return '<span class="chip ok">PL inside (PLSUBS)</span>';
    }
    const v = entry.localPath && videos.get(entry.localPath);
    if (!v) {
      return '<span class="chip">file replaced since</span>';
    }
    const st = v.state || {};
    if (v.target !== 'no') {
      return `<span class="chip ok">PL subtitles${st.provider ? ` · ${esc(st.provider)}` : ''}</span>`;
    }
    if (st.status === 'embedded') {
      return '<span class="chip ok">PL inside</span>';
    }
    if (st.ignored) {
      return '<span class="chip">ignored</span>';
    }
    if (st.status === 'not-found') {
      return `<span class="chip warn">no PL yet${st.next_search ? ` · retry ${when(st.next_search)}` : ''}</span>`;
    }
    return '<span class="chip info">searching for PL</span>';
  }

  function renderRecent() {
    const el = document.getElementById('recent');
    const data = state.recent;
    if (!data) {
      el.innerHTML = '<p class="empty">Sonarr/Radarr not reachable.</p>';
      return;
    }
    const videos = new Map((state.subs?.videos || []).map((v) => [v.path, v]));
    const STATE = {
      downloading: ['downloading', 'info'],
      importPending: ['waiting to import', 'info'],
      importing: ['importing', 'info'],
      importBlocked: ['import blocked', 'bad'],
      failedPending: ['download failed', 'bad'],
      imported: ['imported', 'ok'],
    };
    const poster = (kind, id) =>
      id
        ? `<img class="poster" loading="lazy" alt="" src="/api/arr/poster/${kind}/${id}" onerror="this.style.visibility='hidden'">`
        : '<div class="poster"></div>';
    const queue = data.queue.map((q) => {
      const [label, cls] = STATE[q.state] || [q.state || 'queued', ''];
      const pct = q.progress != null && q.state === 'downloading' ? ` ${Math.round(q.progress * 100)}%` : '';
      return `<div class="media-row">${poster(q.kind, q.itemId)}
        <div class="media-main"><div class="media-title">${esc(q.title)} <span class="chip ${cls}">${label}${pct}</span></div>
          <div class="media-sub mono">${esc(q.release)}</div>
          ${q.message ? `<div class="media-sub ${cls === 'bad' ? 'bad' : ''}">${esc(q.message)}</div>` : ''}</div>
        <span class="feed-time">${q.eta && q.state === 'downloading' ? `ready ${when(q.eta)}` : q.added ? `grabbed ${when(q.added)}` : ''}</span>
      </div>`;
    });
    const imports = data.imports.slice(0, state.recentLimit || 8).map(
      (i) => `<div class="media-row">${poster(i.kind, i.itemId)}
        <div class="media-main"><div class="media-title">${esc(i.title)}${i.detail ? ` <span class="faint">${esc(i.detail)}</span>` : ''}</div>
          <div class="media-sub"><span class="chip">${esc(i.quality)}</span> ${plStatus(i, videos)}</div>
          <div class="media-sub mono faint">${esc(i.release)}</div></div>
        <span class="feed-time" title="${esc(formatDateTime(i.at))}">${when(i.at)}</span>
      </div>`,
    );
    el.innerHTML =
      queue.join('') + imports.join('') ||
      `<p class="empty">Nothing imported in the last 14 days.${data.errors?.length ? ` (${esc(data.errors.join('; '))})` : ''}</p>`;
    document.getElementById('recentMore').classList.toggle('hidden', data.imports.length <= (state.recentLimit || 8));
    document.getElementById('recentNote').textContent =
      `${data.imports.length} imported in 14 days${data.queue.length ? ` · ${data.queue.length} in the queue` : ''}`;
  }

  function renderCalendar() {
    const el = document.getElementById('calendar');
    const cal = state.calendar;
    if (!cal) {
      el.innerHTML = '<p class="empty">Sonarr/Radarr calendar not available.</p>';
      return;
    }
    const rows = cal.entries.slice(0, 12).map(
      (e) => `<div class="cal-row">
        <img class="poster" loading="lazy" alt="" src="/api/arr/poster/${e.kind}/${e.itemId}" onerror="this.style.visibility='hidden'">
        <div class="what"><b>${esc(e.title)}</b><div class="faint small">${esc(e.detail)}${e.network ? ` · ${esc(e.network)}` : ''}</div>
          ${e.hasFile ? '<span class="chip ok">downloaded</span>' : e.plLikely ? `<span class="chip ok" title="WEB-DLs from ${esc(e.plLikely)} usually carry Polish subtitles">PL likely</span>` : e.kind === 'sonarr' ? '<span class="chip">PL unsure</span>' : ''}</div>
        <span class="when">${when(e.at)}</span>
      </div>`,
    );
    el.innerHTML =
      rows.join('') ||
      `<p class="empty">Nothing airing or released in the next 7 days.${cal.errors?.length ? ` (${esc(cal.errors.join('; '))})` : ''}</p>`;
  }

  function renderSummary() {
    const cov = coverage();
    if (!cov.total) {
      return;
    }
    const have = cov.file + cov.inside;
    document.getElementById('overviewSummary').innerHTML =
      `${have} of ${cov.total} videos have Polish subtitles${cov.missing.length ? `, ${cov.missing.length} still missing` : ''}. ` +
      'Releases are checked before download, subtitles are searched right after import, then synced to the video.';
  }

  /** Header line per filesystem: "Media disk  [bar]  530 GB used · 270 GB free of 800 GB". */
  function renderDisk() {
    const el = document.getElementById('diskUsage');
    const disks = (state.disk || []).filter((d) => d.totalBytes > 0);
    el.classList.toggle('hidden', !disks.length);
    const fmt = window.UI.formatBytes;
    el.innerHTML = disks
      .map((d) => {
        const pct = Math.round((d.usedBytes / d.totalBytes) * 100);
        const tone = pct >= 95 ? 'c-bad' : pct >= 85 ? 'c-warn' : 'c-info';
        const label = d.media ? (d.paths.length > 1 ? 'Media disk' : `Disk ${d.paths[0]}`) : 'App data disk';
        return `<div class="disk-row" title="${esc(d.paths.join(', '))}">
          <span class="disk-label">${esc(label)}</span>
          <div class="stack-bar disk-bar"><span class="${tone}" style="width:${pct}%"></span></div>
          <span class="disk-text"><b>${fmt(d.usedBytes)}</b> used · <b>${fmt(d.freeBytes)}</b> free of ${fmt(d.totalBytes)}</span>
        </div>`;
      })
      .join('');
  }

  function render() {
    renderDisk();
    if (!state.subs && !state.releases && !state.library) {
      return;
    }
    renderKpis();
    renderSummary();
    renderPipeline();
    renderFeed();
    renderAttention();
    renderUpcoming();
    renderCalendar();
    renderRecent();
  }

  document.getElementById('feedFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('.filter');
    if (!btn) {
      return;
    }
    state.feedKind = btn.dataset.kind;
    state.feedLimit = 20;
    document.querySelectorAll('#feedFilters .filter').forEach((b) => b.classList.toggle('active', b === btn));
    renderFeed();
  });
  document.querySelector('#recentMore button').addEventListener('click', () => {
    state.recentLimit = (state.recentLimit || 8) + 20;
    renderRecent();
  });
  document.querySelector('#feedMore button').addEventListener('click', () => {
    state.feedLimit += 30;
    renderFeed();
  });

  window.Overview = { refresh, setHistory };
  refresh();
  setInterval(refresh, 60000);
})();
