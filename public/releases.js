// Releases page: settings of the release check (newznab proxy), tests, recent searches and checks.
(function () {
  const { api, escapeHtml, formatDateTime, formatDuration, formatBytes, toast } = window.UI;
  const $ = (id) => document.getElementById(id);
  const VERDICT = {
    pl: ['PL subtitles', 'pill-done'],
    'pl-image': ['PL (images)', 'pill-auto-skipped'],
    'no-pl': ['no PL', 'pill-not-run'],
    unknown: ['unknown', 'pill-n-a'],
    error: ['error', 'pill-failed'],
  };
  let loaded = null;

  function indexerRow(name = '', url = '') {
    const row = document.createElement('div');
    row.className = 'secret-row indexer-row';
    row.innerHTML = `<input type="text" class="ix-name" placeholder="name" value="${escapeHtml(name)}" style="width: 10em" />
      <input type="text" class="ix-url wide-input" placeholder="https://indexer.example" value="${escapeHtml(url)}" />
      <button type="button" class="btn btn-secondary btn-sm">Remove</button>`;
    row.querySelector('button').addEventListener('click', () => row.remove());
    $('indexerRows').appendChild(row);
  }

  function fill(s) {
    $('rcEnabled').checked = s.enabled;
    $('nntpHost').value = s.nntp.host;
    $('nntpPort').value = s.nntp.port;
    $('nntpSsl').checked = s.nntp.ssl;
    $('nntpUser').value = s.nntp.username;
    $('nntpPass').value = '';
    $('nntpPass').placeholder = s.nntp.passwordSet ? 'password saved' : 'password';
    $('nntpConnections').value = s.nntp.connections;
    for (const kind of ['sonarr', 'radarr', 'jellyfin']) {
      $(`${kind}Url`).value = s[kind].url;
      $(`${kind}Key`).value = '';
      $(`${kind}Key`).placeholder = s[kind].apiKeySet ? 'API key saved' : 'API key';
    }
    $('indexerRows').innerHTML = '';
    s.indexers.forEach((i) => indexerRow(i.name, i.url));
    if (!s.indexers.length) indexerRow();
    $('budget').value = s.budgetSeconds;
    $('maxPerItem').value = s.maxPerItem;
    $('maxPerRequest').value = s.maxPerRequest;
    $('nzbPerDay').value = s.nzbPerDay;
    $('maxMb').value = s.maxMegabytes;
    $('replaceEnabled').checked = s.replaceEnabled;
    $('replaceDays').value = s.replaceAfterDays;
    $('replacePerDay').value = s.replacePerDay;
    const first = s.indexers[0]?.name || '<name>';
    $('proxyExample').textContent = `http://subsyncarr:3000/indexer/sonarr/${first}  ·  …/indexer/radarr/${first}`;
  }

  function update() {
    const body = {
      enabled: $('rcEnabled').checked,
      nntp: {
        host: $('nntpHost').value.trim(),
        port: Number($('nntpPort').value),
        ssl: $('nntpSsl').checked,
        username: $('nntpUser').value.trim(),
        connections: Number($('nntpConnections').value),
      },
      sonarr: { url: $('sonarrUrl').value.trim() },
      radarr: { url: $('radarrUrl').value.trim() },
      jellyfin: { url: $('jellyfinUrl').value.trim() },
      replaceEnabled: $('replaceEnabled').checked,
      replaceAfterDays: Number($('replaceDays').value),
      replacePerDay: Number($('replacePerDay').value),
      indexers: [...document.querySelectorAll('.indexer-row')]
        .map((row) => ({
          name: row.querySelector('.ix-name').value.trim(),
          url: row.querySelector('.ix-url').value.trim(),
        }))
        .filter((i) => i.name || i.url),
      budgetSeconds: Number($('budget').value),
      maxPerItem: Number($('maxPerItem').value),
      maxPerRequest: Number($('maxPerRequest').value),
      nzbPerDay: Number($('nzbPerDay').value),
      maxMegabytes: Number($('maxMb').value),
    };
    if ($('nntpPass').value) body.nntp.password = $('nntpPass').value;
    if ($('sonarrKey').value) body.sonarr.apiKey = $('sonarrKey').value.trim();
    if ($('radarrKey').value) body.radarr.apiKey = $('radarrKey').value.trim();
    if ($('jellyfinKey').value) body.jellyfin.apiKey = $('jellyfinKey').value.trim();
    return body;
  }

  async function save(message) {
    try {
      fill(await api('/api/releases/settings', { method: 'PUT', body: update() }));
      if (message) toast(message, 'success');
      return true;
    } catch (error) {
      toast(error.message, 'error');
      return false;
    }
  }

  function renderOverview(data) {
    const c = data.counts7d;
    const nzb = Object.entries(data.nzbToday)
      .map(([name, n]) => `${escapeHtml(name)} ${n}/${data.settings.nzbPerDay}`)
      .join(', ');
    $('statsLine').innerHTML =
      `<span class="eyebrow">Last 7 days</span> ` +
      `<span class="chip ok">${c.pl || 0} with PL text</span> <span class="chip accent">${c['pl-image'] || 0} PL pictures only</span> ` +
      `<span class="chip">${c['no-pl'] || 0} without PL</span> <span class="chip warn">${c.unknown || 0} unreadable</span>` +
      (c.error ? ` <span class="chip bad">${c.error} errors</span>` : '') +
      (nzb ? ` <span class="faint">· NZBs today: ${nzb}</span>` : '');
    const quiet = data.quietPolls;
    $('quietPolls').textContent = quiet?.count
      ? `plus ${quiet.count} RSS polls with nothing wanted (last ${formatDateTime(quiet.lastAt)}) since ${formatDateTime(quiet.since)}`
      : '';
    $('requestRows').innerHTML =
      data.requests
        .map(
          (
            r,
          ) => `<tr><td class="nowrap">${formatDateTime(r.at)}</td><td class="nowrap">${r.arr === 'radarr' ? 'Radarr' : 'Sonarr'} <span class="faint">· ${escapeHtml(r.indexer)}</span></td>
          <td>${escapeHtml(r.type)}</td><td>${r.stats.items}</td><td>${r.stats.wanted}</td>
          <td>${r.stats.probed}${r.stats.pending ? ` (+${r.stats.pending} running)` : ''}</td><td>${r.stats.cached}</td>
          <td>${r.stats.tagged ? `<span class="chip ok">${r.stats.tagged}</span>` : '0'}${r.stats.srt ? ` <span class="chip info">${r.stats.srt} PLSRT</span>` : ''}${r.stats.txt ? ` <span class="chip">${r.stats.txt} TXTSUBS</span>` : ''}${r.stats.audio ? ` <span class="chip warn">${r.stats.audio} PLAUDIO</span>` : ''}</td><td>${formatDuration(r.ms)}</td></tr>`,
        )
        .join('') || '<tr><td colspan="9" class="muted">No searches since the last restart.</td></tr>';
    $('lookupRows').innerHTML =
      (data.lookups || [])
        .map(
          (l) => `<tr><td class="nowrap">${formatDateTime(l.at)}</td><td>${escapeHtml(l.label)}</td>
          <td>${l.found}${l.message ? `<div class="muted small">${escapeHtml(l.message)}</div>` : ''}</td>
          <td class="small mono">${l.releases.map(escapeHtml).join('<br>')}</td></tr>`,
        )
        .join('') || '<tr><td colspan="4" class="muted">No lookups since the last restart.</td></tr>';
    $('importRows').innerHTML =
      (data.imports || [])
        .map(
          (e) => `<tr><td class="nowrap">${formatDateTime(e.at)}</td><td>${escapeHtml(e.source)}</td>
          <td>${escapeHtml(e.event === 'Test' ? 'test' : e.title)}</td>
          <td class="small">${e.files
            .map(
              (f) =>
                `<div class="mono">${escapeHtml((f.localPath || f.arrPath).split('/').pop())}</div><div class="muted">${escapeHtml(f.outcome)}</div>`,
            )
            .join('')}</td></tr>`,
        )
        .join('') || '<tr><td colspan="4" class="muted">No imports since the last restart.</td></tr>';
    const HUNT = { grabbed: ['grabbed', 'ok'], none: ['nothing with PL', ''], error: ['error', 'bad'] };
    $('huntRows').innerHTML =
      (data.hunts || [])
        .map((e) => {
          const [label, cls] = HUNT[e.outcome] || [e.outcome, ''];
          return `<tr><td class="nowrap">${formatDateTime(e.at)}</td><td>${escapeHtml(e.label)} <span class="faint">· ${e.how === 'auto' ? 'automatic' : 'by hand'}</span></td>
          <td><span class="chip ${cls}">${label}</span></td>
          <td><div class="mono small">${escapeHtml(e.release || '')}</div><div class="muted small">${escapeHtml(e.message || '')}</div></td></tr>`;
        })
        .join('') || '<tr><td colspan="4" class="muted">Nothing yet.</td></tr>';
    const shown = showAllProbes ? data.recent : data.recent.slice(0, 25);
    $('probeMore').classList.toggle('hidden', showAllProbes || data.recent.length <= 25);
    $('probeMore').textContent = `Show all ${data.recent.length}`;
    $('probeRows').innerHTML =
      shown
        .map((p) => {
          const [label, cls] = VERDICT[p.verdict] || [p.verdict, ''];
          const tracks = p.tracks.length
            ? p.tracks.map((t) => `${t.language}${t.forced ? ' forced' : ''}${t.text ? '' : ' img'}`).join(', ')
            : '';
          return `<tr><td class="nowrap">${formatDateTime(p.created_at)}</td>
            <td><span class="pill ${cls}">${label}</span></td>
            <td><div class="mono small">${escapeHtml(p.title)}</div><div class="muted small">${escapeHtml(
              [p.arr, p.indexer, p.label].filter(Boolean).join(' · '),
            )}</div></td>
            <td class="small">${escapeHtml(p.source || '')}${tracks ? `: ${escapeHtml(tracks)}` : ''}
              <div class="muted clamp" title="${escapeHtml(p.message || '')}">${escapeHtml(p.message || '')}${p.bytes ? ` · ${formatBytes(p.bytes)}` : ''}${
                p.duration_ms ? ` · ${formatDuration(p.duration_ms)}` : ''
              }</div></td>
            <td><button type="button" class="btn btn-secondary btn-sm" data-key="${escapeHtml(p.key)}" title="Check again next time">↻</button></td></tr>`;
        })
        .join('') || '<tr><td colspan="5" class="muted">Nothing checked yet.</td></tr>';
  }

  let showAllProbes = false;

  async function load(withSettings) {
    try {
      const data = await api('/api/releases');
      if (withSettings || !loaded) fill(data.settings);
      loaded = data;
      renderOverview(data);
    } catch (error) {
      toast(`Could not load: ${error.message}`, 'error');
    }
  }

  async function test(what) {
    const out = $(`${what}Result`);
    out.textContent = 'Testing…';
    out.className = 'small muted';
    if (!(await save(null))) {
      out.textContent = '';
      return;
    }
    try {
      const result = await api('/api/releases/test', { method: 'POST', body: { what } });
      out.textContent = `${result.ok ? '✓' : '✗'} ${result.message}`;
      out.className = `small ${result.ok ? 'ok' : 'error-text'}`;
    } catch (error) {
      out.textContent = `✗ ${error.message}`;
      out.className = 'small error-text';
    }
  }

  function setup() {
    $('releaseForm').addEventListener('submit', (event) => {
      event.preventDefault();
      save('Settings saved');
    });
    $('addIndexer').addEventListener('click', () => indexerRow());
    document.querySelectorAll('[data-test]').forEach((b) => b.addEventListener('click', () => test(b.dataset.test)));
    $('probeButton').addEventListener('click', async () => {
      const out = $('probeResult');
      out.classList.remove('hidden');
      out.textContent = 'Checking…';
      try {
        const result = await api('/api/releases/probe', {
          method: 'POST',
          body: { link: $('probeLink').value.trim() },
        });
        out.textContent = JSON.stringify(result, null, 2);
        out.className = 'logs-content';
      } catch (error) {
        out.textContent = `✗ ${error.message}`;
      }
    });
    $('probeRows').addEventListener('click', async (event) => {
      const key = event.target?.dataset?.key;
      if (!key) return;
      await api('/api/releases/forget', { method: 'POST', body: { key } });
      toast('Will be checked again the next time it shows up', 'success');
      load(false);
    });
    $('probeMore').addEventListener('click', () => {
      showAllProbes = true;
      renderOverview(loaded);
    });
    $('forgetAll').addEventListener('click', async () => {
      if (!confirm('Forget all checked releases? They will be checked again when they show up.')) return;
      await api('/api/releases/forget', { method: 'POST', body: {} });
      load(false);
    });
    load(true);
    setInterval(() => load(false), 30000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setup);
  } else {
    setup();
  }
})();
