// Subtitles page, "Needs review": subtitles we found that match the video weakly (below 90%).
// They may be for another cut or drift in places. Try other subtitles (the current ones stay unless
// another candidate matches better), mark them as fine, or look for a release with Polish inside.
(function () {
  const { api, escapeHtml: esc, formatRelative, toast } = window.UI;
  const $ = (id) => document.getElementById(id);
  if (!$('reviewList')) {
    return;
  }
  const state = { weak: [], ok: [], items: [], showOk: false, busy: new Set() };

  const code = (g) =>
    g.season != null && g.episode != null
      ? `S${String(g.season).padStart(2, '0')}E${String(g.episode).padStart(2, '0')}`
      : '';

  function itemFor(video) {
    let best = null;
    for (const item of state.items) {
      if (item.localPath && video.startsWith(`${item.localPath}/`)) {
        if (!best || item.localPath.length > best.localPath.length) {
          best = item;
        }
      }
    }
    return best;
  }

  /** "napisy24 1080p.WEB-X · confidence 69% · ref: embedded track #2 (en) · 17 cut(s) · 1 line(s) dropped" */
  function details(message) {
    const ref = /ref: ([^·]+)/.exec(message || '')?.[1]?.trim() || '';
    return {
      ref: /transcript/.test(ref) ? 'speech (Whisper)' : ref.replace(/^embedded track #\d+ /, 'embedded ').trim(),
      cuts: /(\d+) cut\(s\)/.exec(message || '')?.[1],
      dropped: /(\d+) line\(s\) dropped/.exec(message || '')?.[1],
    };
  }

  async function load() {
    try {
      const [subs, arr] = await Promise.all([
        api('/api/subtitles'),
        api('/api/arr/items').catch(() => ({ items: [] })),
      ]);
      state.items = arr.items || [];
      const byScore = (a, b) => a.state.best_confidence - b.state.best_confidence;
      state.weak = subs.videos.filter((v) => v.review === 'weak').sort(byScore);
      state.ok = subs.videos.filter((v) => v.review === 'ok').sort(byScore);
      $('reviewNote').textContent = state.weak.length
        ? `${state.weak.length} to check${state.ok.length ? ` · ${state.ok.length} marked as fine` : ''}`
        : state.ok.length
          ? `${state.ok.length} marked as fine`
          : '';
      render();
    } catch (error) {
      $('reviewList').innerHTML = `<p class="bad">Could not load: ${esc(error.message)}</p>`;
    }
  }

  function row(v, ok) {
    const st = v.state;
    const item = itemFor(v.path);
    const pct = Math.round(st.best_confidence * 100);
    const label = `${item?.title || v.guess.title || v.name}${code(v.guess) ? ` ${code(v.guess)}` : v.guess.year ? ` (${v.guess.year})` : ''}`;
    const d = details(st.last_message && /confidence/.test(st.last_message) ? st.last_message : '');
    const facts = [
      st.provider && `${st.provider}${st.release_name ? `: <span class="mono">${esc(st.release_name)}</span>` : ''}`,
      d.ref && `synced against ${esc(d.ref)}`,
      d.cuts && `${d.cuts} cut(s)`,
      d.dropped && d.dropped !== '0' && `${d.dropped} line(s) dropped`,
      st.last_search && `found ${formatRelative(st.last_search)}`,
    ].filter(Boolean);
    const lastTry = /^(No better subtitles|Looking for better subtitles failed)/.test(st.last_message || '')
      ? `<div class="media-sub muted">${esc(st.last_message)}</div>`
      : '';
    const busy = state.busy.has(v.path);
    const poster = item
      ? `<img class="poster" loading="lazy" alt="" src="/api/arr/poster/${item.kind}/${item.id}" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'poster'}))">`
      : '<div class="poster"></div>';
    const actions = ok
      ? `<button class="btn btn-ghost btn-sm" data-unok="${esc(v.path)}">Undo “fine”</button>`
      : `<button class="btn btn-secondary btn-sm" data-improve="${esc(v.path)}" ${busy ? 'disabled' : ''}
            title="Checks the candidates not tried yet; the current subtitles stay unless one matches the video better">${busy ? 'Searching…' : 'Try other subtitles'}</button>
         <button class="btn btn-ghost btn-sm" data-ok="${esc(v.path)}" title="Hide it until other subtitles are saved for this video">Looks fine</button>
         ${item ? `<button class="btn btn-ghost btn-sm" data-find="${esc(v.path)}" data-label="${esc(label)}">Find a release with PL</button>` : ''}`;
    return `<div class="media-row">${poster}
        <div class="media-main">
          <div class="media-title">${esc(label)} <span class="chip ${pct < 75 ? 'bad' : 'warn'}" title="How well the subtitles matched the video">${pct}% match</span></div>
          <div class="media-sub">${facts.join(' · ')}</div>${lastTry}
        </div>
        <div class="media-actions">${actions}</div>
      </div><div class="release-results hidden" data-for="${esc(v.path)}"></div>`;
  }

  function render() {
    const parts = [];
    if (!state.weak.length) {
      parts.push(
        '<div class="all-good"><span class="dot ok"></span>Every subtitle found matches its video well.</div>',
      );
    }
    parts.push(...state.weak.map((v) => row(v, false)));
    if (state.ok.length) {
      parts.push(
        `<button class="btn btn-ghost btn-sm" data-showok>${state.showOk ? 'Hide' : 'Show'} ${state.ok.length} marked as fine</button>`,
      );
      if (state.showOk) {
        parts.push(...state.ok.map((v) => row(v, true)));
      }
    }
    $('reviewList').innerHTML = parts.join('');
  }

  $('reviewList').addEventListener('click', async (event) => {
    const t = event.target.closest('button');
    if (!t) {
      return;
    }
    if (t.hasAttribute('data-showok')) {
      state.showOk = !state.showOk;
      render();
      return;
    }
    if (t.dataset.find) {
      await window.Missing.runFind(t);
      return;
    }
    try {
      if (t.dataset.improve) {
        state.busy.add(t.dataset.improve);
        render();
        await api('/api/subtitles/improve', { method: 'POST', body: { video: t.dataset.improve } });
        toast(
          'Looking for better subtitles. The current ones stay unless others match better; see the Overview.',
          'info',
        );
      } else if (t.dataset.ok || t.dataset.unok) {
        await api('/api/subtitles/review', {
          method: 'POST',
          body: { video: t.dataset.ok || t.dataset.unok, ok: Boolean(t.dataset.ok) },
        });
        await load();
      }
    } catch (error) {
      state.busy.delete(t.dataset.improve);
      render();
      toast(error.message, 'error');
    }
  });

  // A finished run may have saved better subtitles.
  window.UI.connectLive((msg) => {
    if (msg.type === 'run:completed' || msg.type === 'run:cancelled') {
      state.busy.clear();
      load();
    }
  });

  load();
})();
