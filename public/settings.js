// Settings page: daily run time (Warsaw), engines, timeouts, failure policy and subtitle search.
(function () {
  const { api, escapeHtml, formatDateTime, formatRelative, formatTime, toast } = window.UI;
  const ALL_ENGINES = ['ffsubsync', 'autosubsync', 'alass', 'claudesynchro'];
  const PROVIDERS = ['napisy24', 'napiprojekt', 'opensubtitles'];
  const SUBTITLE_NUMBERS = [
    ['subsInterval', 'intervalHours'],
    ['subsDelay', 'delayHours'],
    ['subsMaxPerRun', 'maxPerRun'],
    ['subsCandidates', 'candidates'],
    ['subsMinConfidence', 'minConfidence'],
  ];
  const SOURCE = { ui: 'set here', env: 'from the container environment', default: 'default' };
  const $ = (id) => document.getElementById(id);

  function sourceLabel(source) {
    return `(${SOURCE[source] || source})`;
  }

  function fill(settings) {
    const schedule = settings.schedule;
    document.querySelector(`input[name=scheduleMode][value=${schedule.mode}]`).checked = true;
    if (schedule.time) {
      $('scheduleTime').value = schedule.time;
    }
    $('envCron').textContent = settings.envCron;
    $('tzName').textContent = settings.timezone;
    const info = settings.scheduleInfo;
    $('nextRun').innerHTML = info.nextRun
      ? `Next run: <strong>${formatDateTime(info.nextRun)}</strong> (${formatRelative(info.nextRun)}) · ${escapeHtml(info.description)}`
      : 'No scheduled runs.';

    $('engineList').innerHTML = ALL_ENGINES.map(
      (e) =>
        `<label class="checkbox"><input type="checkbox" value="${e}" ${settings.engines.value.includes(e) ? 'checked' : ''} /> ${e}</label>`,
    ).join('');
    $('enginesSource').textContent = sourceLabel(settings.engines.source);

    $('engineTimeout').value = settings.engineTimeoutMinutes.value;
    $('engineTimeoutSource').textContent = sourceLabel(settings.engineTimeoutMinutes.source);
    $('claudesynchroTimeout').value = settings.claudesynchroTimeoutMinutes.value;
    $('claudesynchroTimeoutSource').textContent = sourceLabel(settings.claudesynchroTimeoutMinutes.source);
    $('maxFailures').value = settings.maxFailures.value;
    $('maxFailuresSource').textContent = sourceLabel(settings.maxFailures.source);
    fillSubtitleSearch(settings.subtitleSearch);
  }

  function fillSubtitleSearch(s) {
    $('providerList').innerHTML = PROVIDERS.map(
      (p) =>
        `<label class="checkbox"><input type="checkbox" value="${p}" ${s.providers.value.includes(p) ? 'checked' : ''} /> ${p}</label>`,
    ).join('');
    $('providersSource').textContent = sourceLabel(s.providers.source);
    $('n24User').value = s.napisy24Username.value;
    $('n24Pass').value = '';
    $('n24Pass').placeholder = s.napisy24Password.set ? 'password saved' : 'password';
    $('n24Source').textContent = s.napisy24Username.value
      ? `(user ${sourceLabel(s.napisy24Username.source).slice(1, -1)}; password ${s.napisy24Password.set ? SOURCE[s.napisy24Password.source] : 'missing'})`
      : '(no login: searching works, downloading does not)';
    $('osKey').value = '';
    $('osKey').placeholder = s.opensubtitlesApiKey.set ? 'API key saved' : 'API key';
    $('osUser').value = s.opensubtitlesUsername.value;
    $('osPass').value = '';
    $('osPass').placeholder = s.opensubtitlesPassword.set ? 'password saved' : 'password';
    $('osSource').textContent = s.opensubtitlesApiKey.set
      ? `(API key ${SOURCE[s.opensubtitlesApiKey.source]}${s.opensubtitlesPassword.set ? '; account login saved' : ''})`
      : '(not set up)';
    $('subsAuto').checked = s.auto.value;
    $('subsAutoSource').textContent = sourceLabel(s.auto.source);
    for (const [id, field] of SUBTITLE_NUMBERS) {
      $(id).value = s[field].value;
      $(`${id}Source`).textContent = sourceLabel(s[field].source);
    }
  }

  /** The subtitle search part of the form; secrets only when something was typed. */
  function subtitleSearchUpdate() {
    const update = {
      providers: [...$('providerList').querySelectorAll('input:checked')].map((i) => i.value),
      napisy24Username: $('n24User').value.trim(),
      opensubtitlesUsername: $('osUser').value.trim(),
      auto: $('subsAuto').checked,
    };
    if ($('n24Pass').value) update.napisy24Password = $('n24Pass').value;
    if ($('osKey').value) update.opensubtitlesApiKey = $('osKey').value.trim();
    if ($('osPass').value) update.opensubtitlesPassword = $('osPass').value;
    for (const [id, field] of SUBTITLE_NUMBERS) {
      update[field] = Number($(id).value);
    }
    return update;
  }

  async function loadSettings() {
    try {
      fill(await api('/api/settings'));
    } catch (error) {
      toast(`Could not load settings: ${error.message}`, 'error');
    }
  }

  async function save(body, message) {
    try {
      fill(await api('/api/settings', { method: 'PUT', body }));
      if (message) toast(message, 'success');
      return true;
    } catch (error) {
      toast(error.message, 'error');
      return false;
    }
  }

  async function testProvider(provider) {
    const out = $(provider === 'napisy24' ? 'n24Result' : 'osResult');
    out.textContent = 'Testing…';
    out.className = 'small muted';
    if (!(await save({ subtitleSearch: subtitleSearchUpdate() }, null))) {
      out.textContent = '';
      return;
    }
    try {
      const result = await api('/api/subtitles/check', { method: 'POST', body: { provider } });
      out.textContent = `${result.status === 'ok' ? '✓' : '✗'} ${result.message}`;
      out.className = `small ${result.status === 'ok' ? 'ok' : 'error-text'}`;
    } catch (error) {
      out.textContent = `✗ ${error.message}`;
      out.className = 'small error-text';
    }
  }

  function setup() {
    $('settingsForm').addEventListener('submit', (event) => {
      event.preventDefault();
      const mode = document.querySelector('input[name=scheduleMode]:checked')?.value || 'env';
      const engines = [...$('engineList').querySelectorAll('input:checked')].map((i) => i.value);
      if (engines.length === 0) {
        toast('Pick at least one engine', 'error');
        return;
      }
      save(
        {
          schedule: { mode, time: $('scheduleTime').value },
          engines,
          engineTimeoutMinutes: Number($('engineTimeout').value),
          claudesynchroTimeoutMinutes: Number($('claudesynchroTimeout').value),
          maxFailures: Number($('maxFailures').value),
          subtitleSearch: subtitleSearchUpdate(),
        },
        'Settings saved',
      );
    });
    $('scheduleTime').addEventListener('focus', () => {
      document.querySelector('input[name=scheduleMode][value=daily]').checked = true;
    });
    $('resetDefaults').addEventListener('click', () => {
      if (confirm('Go back to the container settings (environment variables / defaults)? Logins are kept.')) {
        save(
          {
            schedule: { mode: 'env' },
            engines: null,
            engineTimeoutMinutes: null,
            claudesynchroTimeoutMinutes: null,
            maxFailures: null,
            subtitleSearch: Object.fromEntries(
              ['providers', 'auto', ...SUBTITLE_NUMBERS.map(([, field]) => field)].map((field) => [field, null]),
            ),
          },
          'Settings reset to container defaults',
        );
      }
    });
    document
      .querySelectorAll('[data-test]')
      .forEach((button) => button.addEventListener('click', () => testProvider(button.dataset.test)));
    document.querySelectorAll('[data-forget]').forEach((button) =>
      button.addEventListener('click', () => {
        const provider = button.dataset.forget;
        if (!confirm(`Remove the saved ${provider} login${provider === 'opensubtitles' ? ' and API key' : ''}?`))
          return;
        save(
          {
            subtitleSearch:
              provider === 'napisy24'
                ? { napisy24Username: null, napisy24Password: null }
                : { opensubtitlesApiKey: null, opensubtitlesUsername: null, opensubtitlesPassword: null },
          },
          'Login removed (the container environment applies, if set)',
        );
      }),
    );
    const tick = () => ($('nowWarsaw').textContent = formatTime(Date.now()));
    tick();
    setInterval(tick, 1000);
    loadSettings();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setup);
  } else {
    setup();
  }
})();
