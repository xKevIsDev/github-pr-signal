(() => {
  const fields = ['enabled', 'hideDeployComments', 'showStickyBar'];

  async function init() {
    const defaults = globalThis.PRS_DEFAULTS;
    const stored = await chrome.storage.sync.get(defaults);

    for (const key of fields) {
      const el = document.getElementById(key);
      el.checked = Boolean(stored[key]);
      el.addEventListener('change', async () => {
        await chrome.storage.sync.set({ [key]: el.checked });
      });
    }

    document.getElementById('openOptions').addEventListener('click', () => {
      chrome.runtime.openOptionsPage();
    });
  }

  init();
})();
