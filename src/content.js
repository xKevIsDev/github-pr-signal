(() => {
  const SHELL_ID = 'prs-shell';
  const ROOT_ID = 'prs-sticky-bar';
  const SENTINEL_ID = 'prs-sentinel';
  const SPACER_ID = 'prs-spacer';
  const HIDDEN_CLASS = 'prs-hidden-deploy';
  const MARK = 'data-prs-processed';

  /** @type {typeof globalThis.PRS_DEFAULTS} */
  let settings = { ...globalThis.PRS_DEFAULTS };
  let showHidden = false;
  let expanded = false;
  let isStuck = false;
  let observer = null;
  let stuckObserver = null;
  let scheduled = false;
  let lastSignature = '';
  /** @type {{ deployUrl: string|null, greptile: object|null, hiddenCount: number } | null} */
  let lastResult = null;

  function isPrConversationPage() {
    const path = location.pathname;
    return /^\/[^/]+\/[^/]+\/pull\/\d+/.test(path) && !/\/(files|commits|checks)(\/|$)/.test(path);
  }

  function normalizeLogin(login) {
    return String(login || '')
      .trim()
      .toLowerCase()
      .replace(/\[bot\]$/i, '');
  }

  function loginMatches(login, list) {
    const n = normalizeLogin(login);
    if (!n) return false;
    return list.some((item) => {
      const m = normalizeLogin(item);
      return n === m || n.startsWith(`${m}-`) || n.includes(m);
    });
  }

  async function loadSettings() {
    const defaults = globalThis.PRS_DEFAULTS;
    const stored = await chrome.storage.sync.get(defaults);
    settings = { ...defaults, ...stored };
  }

  function getTimelineRoots() {
    const roots = [];
    const selectors = [
      '#discussion_bucket',
      '.js-discussion',
      '[data-testid="pull-request-conversation"]',
      '#repo-content-pjax-container',
      'main',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) roots.push(el);
    }
    return roots.length ? roots : [document.body];
  }

  function getCommentNodes() {
    const nodes = new Set();
    const selectors = [
      '.timeline-comment-group',
      '.js-comment-container',
      '.js-timeline-item',
      '[data-timeline-event-id]',
      '.TimelineItem',
    ];
    for (const root of getTimelineRoots()) {
      for (const sel of selectors) {
        root.querySelectorAll(sel).forEach((n) => nodes.add(n));
      }
    }
    return [...nodes];
  }

  function extractLogin(node) {
    const authorLink =
      node.querySelector('a.author') ||
      node.querySelector('[data-hovercard-type="user"]') ||
      node.querySelector('a[href^="/apps/"]') ||
      node.querySelector('a[data-testid="github-avatar"]') ||
      node.querySelector('a[href*="/apps/"]');

    if (!authorLink) return '';

    const href = authorLink.getAttribute('href') || '';
    const appMatch = href.match(/\/apps\/([^/?#]+)/i);
    if (appMatch) return decodeURIComponent(appMatch[1]);

    const userMatch = href.match(/^\/([^/?#]+)/);
    if (userMatch) return decodeURIComponent(userMatch[1]);

    return (authorLink.textContent || '').trim();
  }

  function extractCommentText(node) {
    const body =
      node.querySelector('.comment-body') ||
      node.querySelector('[data-testid="comment-body"]') ||
      node.querySelector('.markdown-body') ||
      node;
    return (body.innerText || body.textContent || '').trim();
  }

  function extractUrls(text, hrefs = []) {
    const found = new Set(hrefs.filter(Boolean));
    const re = /https?:\/\/[^\s)\]>'"]+/gi;
    let match;
    while ((match = re.exec(text))) {
      found.add(match[0].replace(/[.,;]+$/, ''));
    }
    return [...found];
  }

  function collectHrefs(node) {
    return [...node.querySelectorAll('a[href^="http"]')]
      .map((a) => a.href)
      .filter(Boolean);
  }

  function scoreDeployUrl(url) {
    try {
      const u = new URL(url);
      if (u.hostname === 'github.com') return -100;
      let score = 0;
      const hay = `${u.hostname}${u.pathname}`.toLowerCase();
      for (const pattern of settings.deployUrlPatterns) {
        if (hay.includes(String(pattern).toLowerCase())) score += 10;
      }
      if (/preview|deploy|vercel|netlify|pages\.dev/i.test(hay)) score += 5;
      if (u.protocol === 'https:') score += 1;
      return score;
    } catch {
      return -100;
    }
  }

  function pickBestDeployUrl(urls) {
    let best = null;
    let bestScore = 0;
    for (const url of urls) {
      const score = scoreDeployUrl(url);
      if (score > bestScore) {
        bestScore = score;
        best = url;
      }
    }
    return best;
  }

  function looksLikeDeployComment(login, text, urls) {
    if (loginMatches(login, settings.greptileLogins)) return false;

    const hasDeployUrl = Boolean(pickBestDeployUrl(urls));
    const isDeployBot = loginMatches(login, settings.deployBotLogins);
    const deployCopy =
      /deploy(?:ment)? preview|preview url|successfully deployed|ready for review|production:|alias assigned/i.test(
        text,
      );

    if (isDeployBot && hasDeployUrl) return true;
    if (isDeployBot && deployCopy) return true;
    if (hasDeployUrl && deployCopy) return true;
    return false;
  }

  function parseGreptile(text) {
    const summary = {
      text: '',
      confidence: '',
      issues: '',
      status: '',
    };

    if (!text) return summary;

    const confidence =
      text.match(/confidence[:\s]*([0-9]{1,3}%?)/i) ||
      text.match(/([0-9]{1,3}%)\s*confidence/i);
    if (confidence) summary.confidence = confidence[1].includes('%')
      ? confidence[1]
      : `${confidence[1]}%`;

    const issues =
      text.match(/(?:issues?|findings?)[:\s]*(\d+)/i) ||
      text.match(/(\d+)\s+(?:issues?|findings?)/i);
    if (issues) summary.issues = issues[1];

    if (/lgtm|looks good|no critical|approved/i.test(text)) summary.status = 'good';
    else if (/critical|blocker|must fix|security/i.test(text)) summary.status = 'bad';
    else if (/warning|should fix|nit|minor/i.test(text)) summary.status = 'warn';

    const lines = text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);

    // Prefer an explicit Summary section; otherwise first meaty lines.
    const summaryIdx = lines.findIndex((l) => /^#{1,3}\s*summary\b/i.test(l) || /^summary\b[:\-]/i.test(l));
    if (summaryIdx >= 0) {
      const picked = [];
      for (let i = summaryIdx + 1; i < lines.length && picked.length < 4; i++) {
        const line = lines[i];
        if (/^#{1,3}\s+/.test(line) || /^[-*]{3,}$/.test(line)) break;
        if (/^confidence\b/i.test(line)) continue;
        picked.push(line.replace(/^[-*•]\s*/, ''));
      }
      summary.text = picked.join(' ').trim();
    }

    if (!summary.text) {
      const skip = /^(greptile|confidence|review|generated|last reviewed|rules used)/i;
      summary.text = lines
        .filter((l) => !skip.test(l) && l.length > 24)
        .slice(0, 3)
        .join(' ')
        .slice(0, 420);
    }

    return summary;
  }

  /** Bottom Y of GitHub's global header — never cover it. */
  function headerOffset() {
    const selectors = [
      '.AppHeader-globalBar',
      '.AppHeader',
      'header.AppHeader',
      '[data-testid="global-bar"]',
      'header[role="banner"]',
      '.js-header-wrapper',
      '#repository-container-header',
    ];

    let best = 0;
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      // Prefer elements stuck to the top of the viewport.
      if (rect.height >= 32 && rect.top <= 8 && rect.bottom > best) {
        best = rect.bottom;
      }
    }

    if (best > 0) return Math.round(best);

    // Fallback if DOM selectors drift — typical GH header height.
    return 64;
  }

  function getBar() {
    return document.getElementById(ROOT_ID);
  }

  function getShell() {
    return document.getElementById(SHELL_ID);
  }

  function measureDockRect() {
    const shell = getShell();
    const spacer = document.getElementById(SPACER_ID);
    const bar = getBar();
    const source = spacer?.offsetParent ? spacer : shell;
    if (!source) return null;

    // Prefer the shell/spacer width so the floating bar matches the PR column.
    const rect = source.getBoundingClientRect();
    const width = Math.max(rect.width, bar?.offsetWidth || 0);
    if (width < 40) return null;
    return {
      left: Math.round(rect.left),
      width: Math.round(width),
    };
  }

  function syncFloatingMetrics(bar) {
    const top = headerOffset();
    bar.style.setProperty('--prs-top', `${top}px`);

    // Match GitHub content column padding so the strip lines up with the page.
    const dock = measureDockRect();
    if (dock) {
      bar.style.setProperty('--prs-inline-pad', `${Math.max(12, dock.left)}px`);
    } else {
      bar.style.setProperty('--prs-inline-pad', '16px');
    }
  }

  function applyFloatingLayout(stuck) {
    const bar = getBar();
    const shell = getShell();
    const spacer = document.getElementById(SPACER_ID);
    if (!bar || !shell || !spacer) return;

    if (stuck) {
      if (!isStuck) {
        const height = Math.max(bar.offsetHeight, 36);
        spacer.style.height = `${height}px`;
      }

      isStuck = true;
      bar.classList.add('prs-stuck');
      shell.classList.add('prs-shell-stuck');
      syncFloatingMetrics(bar);

      // Reparent to <body> so ancestor overflow/transform can't clip fixed.
      if (bar.parentElement !== document.body) {
        document.body.appendChild(bar);
      }
    } else {
      isStuck = false;
      bar.classList.remove('prs-stuck');
      shell.classList.remove('prs-shell-stuck');
      spacer.style.height = '0px';
      bar.style.removeProperty('--prs-inline-pad');
      if (bar.parentElement !== shell) {
        shell.appendChild(bar);
      }
    }
  }

  function updateStuckState() {
    const sentinel = document.getElementById(SENTINEL_ID);
    if (!sentinel || !settings.showStickyBar) return;

    const top = headerOffset();
    const rect = sentinel.getBoundingClientRect();
    const shouldStick = rect.top <= top;
    if (shouldStick !== isStuck || (shouldStick && getBar()?.parentElement !== document.body)) {
      applyFloatingLayout(shouldStick);
    } else if (shouldStick) {
      const bar = getBar();
      if (bar) syncFloatingMetrics(bar);
    }
  }

  function ensureMountPoint() {
    let shell = document.getElementById(SHELL_ID);
    let bar = getBar();

    if (shell && bar) {
      watchStuck();
      return bar;
    }

    shell = document.createElement('div');
    shell.id = SHELL_ID;

    const sentinel = document.createElement('div');
    sentinel.id = SENTINEL_ID;
    sentinel.setAttribute('aria-hidden', 'true');

    const spacer = document.createElement('div');
    spacer.id = SPACER_ID;
    spacer.setAttribute('aria-hidden', 'true');

    bar = document.createElement('div');
    bar.id = ROOT_ID;
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'PR Signal');

    shell.append(sentinel, spacer, bar);

    const anchors = [
      '#discussion_bucket',
      '.js-discussion',
      '[data-testid="pull-request-conversation"]',
      '.gh-header-meta',
      '#partial-discussion-header',
      'main .pull-discussion-timeline',
      'main',
    ];

    for (const sel of anchors) {
      const anchor = document.querySelector(sel);
      if (anchor) {
        if (sel === '.gh-header-meta' || sel === '#partial-discussion-header') {
          anchor.insertAdjacentElement('afterend', shell);
        } else {
          anchor.insertAdjacentElement('afterbegin', shell);
        }
        watchStuck();
        return bar;
      }
    }

    document.body.prepend(shell);
    watchStuck();
    return bar;
  }

  function watchStuck() {
    const sentinel = document.getElementById(SENTINEL_ID);
    if (!sentinel) return;

    stuckObserver?.disconnect();
    stuckObserver = new IntersectionObserver(
      () => updateStuckState(),
      { threshold: [0, 1], rootMargin: `-${headerOffset()}px 0px 0px 0px` },
    );
    stuckObserver.observe(sentinel);
    updateStuckState();
  }

  function shortHost(url) {
    try {
      const u = new URL(url);
      const host = u.hostname.replace(/^www\./, '');
      const path = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '');
      const compact = path && path.length < 28 ? `${host}${path}` : host;
      return compact;
    } catch {
      return url;
    }
  }

  function statusClass(status) {
    if (status === 'good') return 'prs-chip--good';
    if (status === 'bad') return 'prs-chip--bad';
    if (status === 'warn') return 'prs-chip--warn';
    return '';
  }

  function resultSignature(result) {
    return JSON.stringify({
      deployUrl: result.deployUrl,
      greptile: result.greptile,
      hiddenCount: result.hiddenCount,
      showHidden,
      expanded,
    });
  }

  function renderStickyBar(result) {
    if (!settings.showStickyBar) {
      cleanupShellOnly();
      return;
    }

    const signature = resultSignature(result);
    const bar = ensureMountPoint();

    if (signature === lastSignature && getBar()) {
      bar.classList.toggle('prs-expanded', expanded);
      updateStuckState();
      return;
    }
    lastSignature = signature;
    lastResult = result;

    const { deployUrl, greptile, hiddenCount } = result;
    const greptileText = greptile?.text || '';
    const klass = statusClass(greptile?.status);
    const externalIcon =
      '<svg class="prs-preview-icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M3.75 2h3.5a.75.75 0 0 1 0 1.5h-3.5a.25.25 0 0 0-.25.25v8.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-3.5a.75.75 0 0 1 1.5 0v3.5A1.75 1.75 0 0 1 12.25 14h-8.5A1.75 1.75 0 0 1 2 12.25v-8.5C2 2.784 2.784 2 3.75 2Zm6.5 0h3a.75.75 0 0 1 .75.75v3a.75.75 0 0 1-1.5 0V4.56L8.28 8.28a.75.75 0 0 1-1.06-1.06l3.72-3.72H10.25a.75.75 0 0 1 0-1.5Z"/></svg>';

    bar.classList.toggle('prs-expanded', expanded);

    bar.innerHTML = `
      <div class="prs-row">
        ${
          deployUrl
            ? `<a class="prs-preview" href="${escapeAttr(deployUrl)}" target="_blank" rel="noreferrer noopener" title="${escapeAttr(deployUrl)}">
                ${externalIcon}
                <span class="prs-preview-host">${escapeHtml(shortHost(deployUrl))}</span>
              </a>`
            : `<span class="prs-preview prs-preview--empty">No preview yet</span>`
        }
        <span class="prs-divider" aria-hidden="true"></span>
        <div class="prs-greptile">
          <span class="prs-brand">Greptile</span>
          <div class="prs-meta">
            ${greptile?.confidence ? `<span class="prs-chip ${klass}">${escapeHtml(greptile.confidence)}</span>` : ''}
            ${greptile?.issues ? `<span class="prs-chip">Issues ${escapeHtml(greptile.issues)}</span>` : ''}
            ${greptile?.status ? `<span class="prs-chip ${klass}">${escapeHtml(labelForStatus(greptile.status))}</span>` : ''}
          </div>
          <span class="prs-summary ${greptileText ? '' : 'prs-muted'}" title="${escapeAttr(greptileText)}">
            ${escapeHtml(greptileText || 'No Greptile review yet')}
          </span>
        </div>
        <div class="prs-actions">
          ${
            hiddenCount > 0
              ? `<button type="button" class="prs-btn" data-prs-toggle-hidden>${
                  showHidden ? 'Hide deploys' : `${hiddenCount} hidden`
                }</button>`
              : ''
          }
          ${
            greptileText
              ? `<button type="button" class="prs-btn prs-btn--ghost" data-prs-toggle-expand aria-expanded="${expanded}">${
                  expanded ? 'Less' : 'More'
                }</button>`
              : ''
          }
        </div>
      </div>
      ${greptileText ? `<div class="prs-details">${escapeHtml(greptileText)}</div>` : ''}
    `;

    bar.querySelector('[data-prs-toggle-hidden]')?.addEventListener('click', () => {
      showHidden = !showHidden;
      apply();
    });

    bar.querySelector('[data-prs-toggle-expand]')?.addEventListener('click', () => {
      expanded = !expanded;
      if (lastResult) {
        lastSignature = '';
        renderStickyBar(lastResult);
      }
    });

    updateStuckState();
  }

  function labelForStatus(status) {
    if (status === 'good') return 'Looks good';
    if (status === 'bad') return 'Needs attention';
    if (status === 'warn') return 'Has nits';
    return status;
  }

  function escapeHtml(value) {
    return String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;');
  }

  function escapeAttr(value) {
    return escapeHtml(value).replaceAll("'", '&#39;');
  }

  function scan() {
    const comments = getCommentNodes();
    let deployUrl = null;
    let greptile = null;
    let hiddenCount = 0;
    const deployCandidates = [];

    for (const node of comments) {
      const login = extractLogin(node);
      const text = extractCommentText(node);
      const hrefs = collectHrefs(node);
      const urls = extractUrls(text, hrefs);
      const isGreptile = loginMatches(login, settings.greptileLogins);
      const isDeploy = looksLikeDeployComment(login, text, urls);

      if (isGreptile && !greptile?.text) {
        greptile = parseGreptile(text);
      }

      const best = pickBestDeployUrl(urls);
      if (best) deployCandidates.push({ url: best, score: scoreDeployUrl(best), isDeploy });

      if (isDeploy && settings.hideDeployComments && !showHidden) {
        node.classList.add(HIDDEN_CLASS);
        node.setAttribute(MARK, 'hidden');
        hiddenCount += 1;
      } else if (node.getAttribute(MARK) === 'hidden') {
        node.classList.remove(HIDDEN_CLASS);
        node.removeAttribute(MARK);
      }
    }

    deployCandidates.sort((a, b) => b.score - a.score || (b.isDeploy ? 1 : 0) - (a.isDeploy ? 1 : 0));
    deployUrl = deployCandidates[0]?.url || null;

    // Fallback: GitHub deployment / environment links in the sidebar / header.
    if (!deployUrl) {
      const envLinks = [...document.querySelectorAll('a[href^="http"]')]
        .map((a) => a.href)
        .filter((href) => scoreDeployUrl(href) >= 10);
      deployUrl = pickBestDeployUrl(envLinks);
    }

    return { deployUrl, greptile, hiddenCount };
  }

  function cleanupShellOnly() {
    stuckObserver?.disconnect();
    stuckObserver = null;
    getBar()?.remove();
    getShell()?.remove();
    isStuck = false;
    lastSignature = '';
  }

  function cleanup() {
    cleanupShellOnly();
    document.querySelectorAll(`.${HIDDEN_CLASS}`).forEach((el) => {
      el.classList.remove(HIDDEN_CLASS);
      el.removeAttribute(MARK);
    });
    lastResult = null;
  }

  function apply() {
    if (!settings.enabled || !isPrConversationPage()) {
      cleanup();
      return;
    }
    const result = scan();
    renderStickyBar(result);
  }

  function scheduleApply() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      apply();
    });
  }

  function startObserver() {
    observer?.disconnect();
    observer = new MutationObserver(scheduleApply);
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  async function boot() {
    await loadSettings();
    apply();
    startObserver();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const [key, { newValue }] of Object.entries(changes)) {
      settings[key] = newValue;
    }
    showHidden = false;
    expanded = false;
    scheduleApply();
  });

  window.addEventListener('scroll', updateStuckState, { passive: true, capture: true });
  window.addEventListener('resize', updateStuckState, { passive: true });

  // GitHub soft-navigates between PR tabs.
  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      showHidden = false;
      expanded = false;
      isStuck = false;
      scheduleApply();
    }
  }, 500);

  boot();
})();
