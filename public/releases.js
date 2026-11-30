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
    for (const kind of ['sonarr', 'radarr']) {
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
      `Last 7 days: <strong>${c.pl || 0}</strong> with PL subtitles, ${c['pl-image'] || 0} PL pictures only, ` +
      `${c['no-pl'] || 0} without, ${c.unknown || 0} unknown, ${c.error || 0} errors` +
      (nzb ? ` · NZB downloads today: ${nzb}` : '');
    $('requestRows').innerHTML =
      data.requests
        .map(
          (
            r,
          ) => `<tr><td class="nowrap">${formatDateTime(r.at)}</td><td>${escapeHtml(r.arr)}/${escapeHtml(r.indexer)}</td>
          <td>${escapeHtml(r.type)}</td><td>${r.stats.items}</td><td>${r.stats.wanted}</td>
          <td>${r.stats.probed}${r.stats.pending ? ` (+${r.stats.pending} running)` : ''}</td><td>${r.stats.cached}</td>
          <td>${r.stats.tagged}${r.stats.srt ? ` (${r.stats.srt} PLSRT)` : ''}</td><td>${formatDuration(r.ms)}</td></tr>`,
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
    $('probeRows').innerHTML =
      data.recent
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
              <div class="muted">${escapeHtml(p.message || '')}${p.bytes ? ` · ${formatBytes(p.bytes)}` : ''}${
                p.duration_ms ? ` · ${formatDuration(p.duration_ms)}` : ''
              }</div></td>
            <td><button type="button" class="btn btn-secondary btn-sm" data-key="${escapeHtml(p.key)}" title="Check again next time">↻</button></td></tr>`;
        })
        .join('') || '<tr><td colspan="5" class="muted">Nothing checked yet.</td></tr>';
  }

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
