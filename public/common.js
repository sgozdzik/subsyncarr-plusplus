// Shared helpers for all Subsyncarr++ pages (navigation, API calls, formatting, toasts, live updates).
(function () {
  const TIMEZONE = 'Europe/Warsaw';
  const ICONS = {
    overview: '<path d="M3 13h8V3H3zM13 21h8V11h-8zM3 21h8v-6H3zM13 3v6h8V3z"/>',
    library: '<path d="M4 4h4v16H4zM10 4h4v16h-4zM16.5 4.5l3.8 1-3.9 15-3.8-1z"/>',
    subtitles: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 15h4M13 15h4M7 11h2M11 11h6"/>',
    releases: '<path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
    settings:
      '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    diagnostics: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
    sync: '<path d="M21 12a9 9 0 0 1-15.5 6.2L3 16M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5M3 21v-5h5"/>',
    import: '<path d="M12 3v12M7 10l5 5 5-5"/><path d="M5 21h14"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
    check: '<path d="M20 6L9 17l-5-5"/>',
    alert:
      '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  };
  const PAGES = [
    ['/', 'Overview', 'overview'],
    ['/library', 'Library', 'library'],
    ['/subtitles', 'Subtitles', 'subtitles'],
    ['/releases', 'Releases', 'releases'],
    ['/settings', 'Settings', 'settings'],
    ['/diagnostics', 'Diagnostics', 'diagnostics'],
  ];
  const ENGINE_SHORT = { ffsubsync: 'F', autosubsync: 'Au', alass: 'Al', claudesynchro: 'Cs', search: 'S' };
  const RUN_SOURCES = {
    scheduled: 'scheduled',
    manual: 'manual',
    'manual-paths': 'manual',
    library: 'Library',
    subtitles: 'subtitle search',
    'subtitles-auto': 'auto subtitle search',
  };
  const BRAND_MARK =
    '<svg class="brand-mark" viewBox="0 0 32 32" aria-hidden="true"><defs><linearGradient id="bm" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8390ff"/><stop offset="1" stop-color="#5cc4f5"/></linearGradient></defs><rect width="32" height="32" rx="9" fill="url(#bm)"/><rect x="7" y="17" width="11" height="3" rx="1.5" fill="#0d0f14" opacity=".85"/><rect x="20" y="17" width="5" height="3" rx="1.5" fill="#0d0f14" opacity=".85"/><rect x="10" y="22" width="12" height="3" rx="1.5" fill="#0d0f14" opacity=".55"/><path d="M9 8.5h6M12 5.5v6M18.5 8.5h6M21.5 5.5v6" stroke="#0d0f14" stroke-width="2.2" stroke-linecap="round"/></svg>';

  function icon(name, extra = '') {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${ICONS[name] || ''}</svg>`;
  }

  // Theme: "auto" follows the system; the sidebar button cycles auto → light → dark.
  function storedTheme() {
    try {
      return localStorage.getItem('theme') || 'auto';
    } catch {
      return 'auto';
    }
  }
  function applyTheme(theme) {
    if (theme === 'auto') {
      document.documentElement.removeAttribute('data-theme');
    } else {
      document.documentElement.setAttribute('data-theme', theme);
    }
  }
  applyTheme(storedTheme());

  function renderNav() {
    document.body.classList.add('shell');
    document.getElementById('mainNav')?.remove();
    if (document.querySelector('.sidebar')) {
      return;
    }
    const current = location.pathname.replace(/\.html$/, '').replace(/\/index$/, '/') || '/';
    const aside = document.createElement('aside');
    aside.className = 'sidebar';
    aside.innerHTML = `
      <a class="brand" href="/">${BRAND_MARK}<span class="brand-text"><span class="brand-name">Subsyncarr++</span><br><span class="brand-sub">Polish subtitles</span></span></a>
      <nav class="nav">${PAGES.map(
        ([href, label, key]) =>
          `<a href="${href}" class="nav-item${current === href ? ' active' : ''}" data-page="${key}">${icon(key)}<span>${label}</span><span class="nav-badge hidden" data-badge="${key}"></span></a>`,
      ).join('')}</nav>
      <div class="side-status">
        <div class="side-line"><span class="dot idle" id="sideSyncDot"></span><div><b id="sideSync">Sync idle</b><span id="sideSyncNote">…</span></div></div>
        <div class="side-foot"><span>Times in Warsaw</span><button class="theme-toggle" id="themeToggle" type="button"></button></div>
      </div>`;
    document.body.prepend(aside);
    const toggle = aside.querySelector('#themeToggle');
    const label = () =>
      (toggle.textContent = { auto: 'Theme: auto', light: 'Theme: light', dark: 'Theme: dark' }[storedTheme()]);
    label();
    toggle.addEventListener('click', () => {
      const next = { auto: 'light', light: 'dark', dark: 'auto' }[storedTheme()];
      try {
        localStorage.setItem('theme', next);
      } catch {
        // Private mode: the choice lasts for this page only.
      }
      applyTheme(next);
      label();
    });
    refreshSideStatus();
    setInterval(refreshSideStatus, 60000);
    let pending = null;
    connectLive((msg) => {
      if (/^(run:|state|files:)/.test(msg.type) || msg.type === 'file:updated') {
        clearTimeout(pending);
        pending = setTimeout(refreshSideStatus, msg.type === 'file:updated' ? 2000 : 200);
      }
    });
  }

  async function refreshSideStatus() {
    try {
      const [status, config] = await Promise.all([api('/api/status'), api('/api/config')]);

      const dot = document.getElementById('sideSyncDot');
      const title = document.getElementById('sideSync');
      const note = document.getElementById('sideSyncNote');
      if (!dot) {
        return;
      }
      if (status.isRunning && status.currentRun) {
        const run = status.currentRun;
        dot.className = 'dot live';
        title.textContent = `Syncing ${run.completed + run.skipped + run.failed || 0} / ${run.total_files}`;
        note.textContent = RUN_SOURCES[run.source] ? `${RUN_SOURCES[run.source]} run` : 'run in progress';
      } else {
        dot.className = 'dot ok';
        title.textContent = 'Sync idle';
        const next = config.schedule && config.schedule.enabled && config.schedule.nextRun;
        note.textContent = next ? `next run ${formatRelative(next)}` : 'no daily run';
      }
      setBadge('overview', status.isRunning ? 'live' : '', status.isRunning ? 'live' : '');
    } catch {
      // The status line is a nicety; pages show their own errors.
    }
  }

  /** Small counter next to a page in the sidebar ("" hides it). */
  function setBadge(page, text, kind = '') {
    const el = document.querySelector(`[data-badge="${page}"]`);
    if (!el) {
      return;
    }
    el.textContent = text;
    el.className = `nav-badge${kind ? ` ${kind}` : ''}${text === '' || text == null ? ' hidden' : ''}`;
  }

  async function api(path, options = {}) {
    const init = { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } };
    if (init.body && typeof init.body !== 'string') {
      init.body = JSON.stringify(init.body);
    }
    const response = await fetch(path, init);
    const type = response.headers.get('content-type') || '';
    const data = type.includes('application/json') ? await response.json() : await response.text();
    if (!response.ok) {
      throw new Error((data && data.error) || `HTTP ${response.status}`);
    }
    return data;
  }

  function escapeHtml(text) {
    return String(text ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  }

  const dateTimeFormat = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIMEZONE,
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: TIMEZONE, timeStyle: 'medium' });

  /** Date and time in Warsaw time. */
  function formatDateTime(value) {
    if (!value) {
      return '-';
    }
    return dateTimeFormat.format(new Date(value));
  }

  function formatTime(value) {
    return value ? timeFormat.format(new Date(value)) : '-';
  }

  function formatRelative(value) {
    const diff = new Date(value).getTime() - Date.now();
    const abs = Math.abs(diff);
    const units = [
      ['day', 86400000],
      ['hour', 3600000],
      ['minute', 60000],
    ];
    for (const [unit, ms] of units) {
      if (abs >= ms) {
        const n = Math.round(abs / ms);
        const text = `${n} ${unit}${n > 1 ? 's' : ''}`;
        return diff >= 0 ? `in ${text}` : `${text} ago`;
      }
    }
    return diff >= 0 ? 'in under a minute' : 'just now';
  }

  function formatBytes(bytes) {
    if (bytes == null) {
      return '?';
    }
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let i = 0;
    while (value >= 1024 && i < units.length - 1) {
      value /= 1024;
      i++;
    }
    return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function formatDuration(ms) {
    if (ms == null) {
      return '-';
    }
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) {
      return `${seconds}s`;
    }
    const minutes = Math.floor(seconds / 60);
    return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  }

  function toast(message, type = 'info') {
    let host = document.getElementById('toastHost');
    if (!host) {
      host = document.createElement('div');
      host.id = 'toastHost';
      document.body.appendChild(host);
    }
    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    el.textContent = message;
    host.appendChild(el);
    setTimeout(() => el.remove(), type === 'error' ? 8000 : 4000);
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback for http:// pages, where the clipboard API is not available.
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.left = '-9999px';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
  }

  /** Live events from the server; reconnects automatically. */
  function connectLive(onMessage) {
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${location.host}/ws`);
    ws.onmessage = (event) => onMessage(JSON.parse(event.data));
    ws.onclose = () => setTimeout(() => connectLive(onMessage), 3000);
  }

  window.UI = {
    TIMEZONE,
    icon,
    setBadge,
    refreshSideStatus,
    ENGINE_SHORT,
    RUN_SOURCES,
    api,
    escapeHtml,
    formatDateTime,
    formatTime,
    formatRelative,
    formatBytes,
    formatDuration,
    toast,
    copyText,
    connectLive,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', renderNav);
  } else {
    renderNav();
  }
})();
