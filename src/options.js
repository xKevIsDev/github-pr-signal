(() => {
  const listFields = ['deployBotLogins', 'deployUrlPatterns', 'greptileLogins'];

  function toLines(value) {
    return Array.isArray(value) ? value.join('\n') : '';
  }

  function fromLines(value) {
    return String(value)
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }

  async function load() {
    const defaults = globalThis.PRS_DEFAULTS;
    const stored = await chrome.storage.sync.get(defaults);
    for (const key of listFields) {
      document.getElementById(key).value = toLines(stored[key]);
    }
  }

  async function save() {
    const payload = {};
    for (const key of listFields) {
      payload[key] = fromLines(document.getElementById(key).value);
    }
    await chrome.storage.sync.set(payload);
    const status = document.getElementById('status');
    status.textContent = 'Saved. Reload any open PR tabs.';
    setTimeout(() => {
      status.textContent = '';
    }, 2500);
  }

  async function reset() {
    const defaults = globalThis.PRS_DEFAULTS;
    const payload = {};
    for (const key of listFields) payload[key] = defaults[key];
    await chrome.storage.sync.set(payload);
    await load();
    document.getElementById('status').textContent = 'Defaults restored.';
  }

  document.getElementById('save').addEventListener('click', save);
  document.getElementById('reset').addEventListener('click', reset);
  load();
})();
