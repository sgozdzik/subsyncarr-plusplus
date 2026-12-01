// Subtitles page, "Without Polish subtitles": one row per film/series (poster and details from
// Sonarr/Radarr), and finding a release with Polish subtitles inside to replace the file.
(function () {
  const { api, escapeHtml: esc, formatBytes, formatRelative, toast } = window.UI;
  const $ = (id) => document.getElementById(id);
  const ARR = { sonarr: 'Sonarr', radarr: 'Radarr' };
  const PL_SERVICES = [
    [/apple/i, 'Apple TV+'],
    [/netflix/i, 'Netflix'],
    [/disney/i, 'Disney+'],
    [/hbo|\bmax\b/i, 'Max'],
    [/skyshowtime|paramount|showtime/i, 'SkyShowtime'],
    [/canal\+/i, 'Canal+'],
    [/amazon|prime video/i, 'Prime Video'],
  ];
  const dateFmt = new Intl.DateTimeFormat('en-GB', { timeZone: window.UI.TIMEZONE, day: 'numeric', month: 'short' });

  const state = { groups: [], open: new Set() };

  const se = (g) =>
    g.season != null && g.episode != null
      ? `S${String(g.season).padStart(2, '0')}E${String(g.episode).padStart(2, '0')}`
      : '';

  function itemFor(video, items) {
    let best = null;
    for (const item of items) {
      if (item.localPath && video.startsWith(`${item.localPath}/`)) {
        if (!best || item.localPath.length > best.localPath.length) {
          best = item;
        }
      }
    }
    return best;
  }

  function videoStatus(v) {
    const st = v.state;
    if (!st || !st.last_search) {
      return v.autoAt ? `first search ${formatRelative(v.autoAt)}` : 'not searched yet';
    }
    const msg = (st.last_message || '').replace(/^No subtitles found for [^(]*/, '').replace(/^\((.*)\)$/, '$1');
    return `searched ${st.attempts}×${msg ? `: ${msg}` : ', nothing yet'}${st.next_search ? ` · next try ${dateFmt.format(new Date(st.next_search))}` : ''}`;
  }

  async function load() {
    try {
      const [subs, arr] = await Promise.all([
        api('/api/subtitles'),
        api('/api/arr/items').catch(() => ({ items: [] })),
      ]);
      const missing = subs.videos.filter(
        (v) => v.target === 'no' && v.state?.status !== 'embedded' && !v.state?.ignored,
      );
      const groups = new Map();
      // Polish films and series need no Polish subtitles: their sound is Polish.
      const polishOriginal = new Set();
      for (const v of missing) {
        const item = itemFor(v.path, arr.items);
        if (item?.originalLanguage === 'Polish') {
          polishOriginal.add(item.title);
          continue;
        }
        const key = item ? `${item.kind}:${item.id}` : v.guess.titleKey;
        if (!groups.has(key)) {
          groups.set(key, {
            key,
            item,
            title: item?.title || v.guess.title || v.name,
            year: item?.year || v.guess.year,
            series: item ? item.kind === 'sonarr' : v.guess.kind === 'episode',
            videos: [],
          });
        }
        groups.get(key).videos.push(v);
      }
      state.groups = [...groups.values()].sort((a, b) => a.title.localeCompare(b.title));
      state.groups.forEach((g) =>
        g.videos.sort(
          (a, b) => (a.guess.season ?? 0) - (b.guess.season ?? 0) || (a.guess.episode ?? 0) - (b.guess.episode ?? 0),
        ),
      );
      const shown = state.groups.reduce((n, g) => n + g.videos.length, 0);
      $('missingNote').textContent = `${shown} video(s) in ${state.groups.length} film(s)/series${
        polishOriginal.size ? ` · ${polishOriginal.size} Polish original(s) left out` : ''
      }${arr.items.length ? '' : ' · Sonarr/Radarr not reachable, posters and release search are off'}`;
      $('missingNote').title = [...polishOriginal].join(', ');
      render();
    } catch (error) {
      $('missingList').innerHTML = `<p class="bad">Could not load: ${esc(error.message)}</p>`;
    }
  }

  function poster(item) {
    return item
      ? `<img class="poster" loading="lazy" alt="" src="/api/arr/poster/${item.kind}/${item.id}" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'poster'}))">`
      : '<div class="poster"></div>';
  }

  function findButton(video, label) {
    return `<button class="btn btn-secondary btn-sm" data-find="${esc(video)}" data-label="${esc(label)}">Find a release with PL</button>`;
  }

  function render() {
    if (!state.groups.length) {
      $('missingList').innerHTML =
        '<div class="all-good"><span class="dot ok"></span>Every video has Polish subtitles.</div>';
      return;
    }
    $('missingList').innerHTML = state.groups
      .map((g) => {
        const service = PL_SERVICES.find(([re]) => re.test(g.item?.network || ''))?.[1];
        const chips = [
          g.item
            ? `<span class="chip">${ARR[g.item.kind]}</span>`
            : '<span class="chip warn">not in Sonarr/Radarr</span>',
          g.item?.network ? `<span class="chip">${esc(g.item.network)}</span>` : '',
          service && g.series
            ? `<span class="chip ok" title="WEB-DLs from ${service} usually carry Polish subtitles">PL likely on ${service}</span>`
            : '',
        ].join('');
        const head = `${esc(g.title)}${g.year ? ` <span class="faint">${g.year}</span>` : ''}`;
        if (!g.series) {
          const v = g.videos[0];
          const label = `${g.title}${g.year ? ` (${g.year})` : ''}`;
          return `<div class="media-row">${poster(g.item)}
            <div class="media-main"><div class="media-title">${head} ${chips}</div>
              <div class="media-sub">${esc(videoStatus(v))}</div></div>
            <div class="media-actions">${g.item ? findButton(v.path, label) : ''}</div>
          </div><div class="release-results hidden" data-for="${esc(v.path)}"></div>`;
        }
        const open = state.open.has(g.key);
        const eps = g.videos
          .map((v) => {
            const code = se(v.guess);
            const label = `${g.title} ${code}`;
            return `<div class="episode-row"><span class="mono">${code || esc(v.name)}</span>
                <span class="media-sub">${esc(videoStatus(v))}</span>
                <span class="media-actions">${g.item ? findButton(v.path, label) : ''}</span></div>
              <div class="release-results hidden" data-for="${esc(v.path)}"></div>`;
          })
          .join('');
        const codes = g.videos.map((v) => se(v.guess)).filter(Boolean);
        return `<div class="media-row">${poster(g.item)}
            <div class="media-main"><div class="media-title">${head} ${chips}</div>
              <div class="media-sub">${g.videos.length} episode(s) without Polish subtitles: ${esc(codes.slice(0, 8).join(', '))}${codes.length > 8 ? '…' : ''}</div></div>
            <div class="media-actions">
              <button class="btn btn-ghost btn-sm" data-toggle="${esc(g.key)}">${open ? 'Hide episodes' : `Show ${g.videos.length} episode(s)`}</button>
              ${g.item ? `<button class="btn btn-secondary btn-sm" data-findall="${esc(g.key)}">Find releases with PL</button>` : ''}
            </div>
          </div><div class="episodes${open ? '' : ' hidden'}" data-episodes="${esc(g.key)}">${eps}</div>`;
      })
      .join('');
  }

  function renderReleases(box, data, video, label) {
    const releases = data.releases || [];
    const withPl = releases.filter((r) => r.pl === 'PLSUBS').length;
    const tagChip = {
      PLSUBS: '<span class="chip ok">PLSUBS</span>',
      PLSRT: '<span class="chip info">PLSRT</span>',
      PLPGS: '<span class="chip accent">PLPGS</span>',
    };
    const rows = releases
      .slice(0, 20)
      .map(
        (r, i) => `<tr>
          <td>${r.pl ? tagChip[r.pl] : '<span class="faint">—</span>'}</td>
          <td><div class="mono small">${esc(r.title)}</div>
            <div class="faint small">${esc(r.indexer)}${r.ageDays != null ? ` · ${r.ageDays} d old` : ''}${
              r.rejections.length && !r.replaceable
                ? ` · <span class="warn">${esc(r.rejections.join('; '))}</span>`
                : ''
            }</div></td>
          <td class="nowrap">${esc(r.quality)}</td>
          <td class="nowrap">${formatBytes(r.size)}</td>
          <td class="nowrap">${r.score}</td>
          <td><button class="btn ${r.pl === 'PLSUBS' && r.replaceable ? 'btn-primary' : 'btn-secondary'} btn-sm" data-grab="${i}">Grab</button></td>
        </tr>`,
      )
      .join('');
    box.innerHTML = `<div class="release-summary">${ARR[data.kind]} found ${releases.length} release(s) for <b>${esc(data.label)}</b>; ${
      withPl
        ? `<span class="ok">${withPl} with Polish subtitles inside</span>.`
        : 'none with Polish subtitles inside right now. Releases still being checked are tagged in the next search, so try again in a few minutes.'
    } Grabbing replaces the current file.</div>
      ${rows ? `<div class="table-wrap"><table class="details-table"><thead><tr><th></th><th>Release</th><th>Quality</th><th>Size</th><th>Score</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}`;
    box.querySelectorAll('[data-grab]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const r = releases[Number(btn.dataset.grab)];
        if (
          !confirm(`${ARR[data.kind]} will download\n${r.title}\nand replace the current file of ${label}. Continue?`)
        ) {
          return;
        }
        btn.disabled = true;
        try {
          await api('/api/arr/grab', {
            method: 'POST',
            body: { kind: data.kind, guid: r.guid, indexerId: r.indexerId, video, label, title: r.title },
          });
          btn.textContent = 'Grabbed ✓';
          toast(`${ARR[data.kind]} is downloading it. Subtitles are checked again after the import.`, 'success');
        } catch (error) {
          btn.disabled = false;
          toast(error.message, 'error');
        }
      }),
    );
  }

  function setOpen(key, open) {
    open ? state.open.add(key) : state.open.delete(key);
    document.querySelector(`[data-episodes="${CSS.escape(key)}"]`)?.classList.toggle('hidden', !open);
    const toggle = document.querySelector(`[data-toggle="${CSS.escape(key)}"]`);
    const group = state.groups.find((g) => g.key === key);
    if (toggle && group) {
      toggle.textContent = open ? 'Hide episodes' : `Show ${group.videos.length} episode(s)`;
    }
  }

  async function runFind(find) {
    const video = find.dataset.find;
    const box = document.querySelector(`.release-results[data-for="${CSS.escape(video)}"]`);
    box.classList.remove('hidden');
    box.innerHTML =
      '<div class="release-summary muted">Sonarr/Radarr are searching the indexers and Subsyncarr++ looks inside each release. This takes up to two minutes…</div>';
    find.disabled = true;
    try {
      const data = await api('/api/arr/releases', { method: 'POST', body: { video } });
      renderReleases(box, data, video, find.dataset.label);
      return (data.releases || []).filter((r) => r.pl === 'PLSUBS').length;
    } catch (error) {
      box.innerHTML = `<div class="release-summary bad">${esc(error.message)}</div>`;
      return 0;
    } finally {
      find.disabled = false;
    }
  }

  $('missingList').addEventListener('click', async (event) => {
    const toggle = event.target.closest('[data-toggle]');
    if (toggle) {
      setOpen(toggle.dataset.toggle, !state.open.has(toggle.dataset.toggle));
      return;
    }
    const all = event.target.closest('[data-findall]');
    if (all) {
      // Every episode of the series in turn (one search at a time, so the indexers are not flooded).
      const key = all.dataset.findall;
      setOpen(key, true);
      all.disabled = true;
      const buttons = [...document.querySelectorAll(`[data-episodes="${CSS.escape(key)}"] [data-find]`)];
      let withPl = 0;
      for (const [i, btn] of buttons.entries()) {
        all.textContent = `Searching ${i + 1} of ${buttons.length}…`;
        if ((await runFind(btn)) > 0) {
          withPl++;
        }
      }
      all.disabled = false;
      all.textContent = 'Find releases with PL';
      toast(
        `${withPl} of ${buttons.length} episode(s) have a release with Polish subtitles inside`,
        withPl ? 'success' : 'info',
      );
      return;
    }
    const find = event.target.closest('[data-find]');
    if (find) {
      await runFind(find);
    }
  });

  // The "Needs review" list (review.js) uses the same release search.
  window.Missing = { runFind };

  load();
})();
