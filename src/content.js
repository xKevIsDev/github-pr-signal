(() => {
  const SHELL_ID = 'prs-shell';
  const DOCK_ID = 'prs-dock';
  const PINNED_ID = 'prs-pinned';
  const PINNED_BAR_ID = 'prs-pinned-bar';
  const HIDDEN_CLASS = 'prs-hidden-deploy';
  const MARK = 'data-prs-processed';

  /** Ids used by older versions of the extension, removed on boot. */
  const LEGACY_IDS = ['prs-sticky-bar', 'prs-sentinel', 'prs-spacer'];

  /** Reveal is asymmetric so the bar cannot flicker on the threshold pixel. */
  const REVEAL_AT = 1;
  const HIDE_AT = 12;

  /** How far from the viewport top an element still counts as pinned. */
  const STICK_SLACK = 12;

  /** Sanity ceiling for the combined height of GitHub's pinned header stack. */
  const MAX_HEADER_HEIGHT = 240;

  /** @type {typeof globalThis.PRS_DEFAULTS} */
  let settings = { ...globalThis.PRS_DEFAULTS };
  let showHidden = false;
  let expanded = false;
  let revealed = false;
  let mutationObserver = null;
  let dockResizeObserver = null;
  let headerAttrObserver = null;
  let layoutFrame = 0;
  let applyTimer = 0;
  let applyDelay = Infinity;
  let lastSignature = '';
  let lastUrl = location.href;
  let lastTop = -1;
  let lastPadLeft = -1;
  let lastPadRight = -1;
  /** Whether anything has been mounted or hidden that teardown must undo. */
  let hasSideEffects = false;
  /** @type {Element[]} */
  let headerCandidates = [];
  let headerCandidatesStale = true;
  let headerRefreshForced = false;
  let headerCandidatesAt = 0;
  /** @type {{ deployUrl: string|null, greptile: object|null, deployCount: number } | null} */
  let lastResult = null;
  /** @type {WeakMap<Element, { version: number, login: string, text: string, urls: string[] }>} */
  const commentCache = new WeakMap();

  /**
   * The Conversation tab is the bare PR path — every other tab (files,
   * commits, checks, and anything GitHub adds later) appends a segment. Matched
   * as an allowlist so a new tab never inherits the bar, and anchored so a repo
   * actually named "files" or "checks" is not mistaken for one.
   */
  const PR_CONVERSATION_PATH = /^\/[^/]+\/[^/]+\/pull\/\d+\/?$/;

  function isPrConversationPage() {
    return PR_CONVERSATION_PATH.test(location.pathname);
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

  /**
   * innerText forces layout, so each comment is read once and reused until its
   * text length changes (edits, lazy-loaded bodies).
   */
  function readComment(node) {
    const version = (node.textContent || '').length;
    const cached = commentCache.get(node);
    if (cached && cached.version === version) return cached;

    const text = extractCommentText(node);
    const entry = {
      version,
      login: extractLogin(node),
      text,
      urls: extractUrls(text, collectHrefs(node)),
    };
    commentCache.set(node, entry);
    return entry;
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

  /* ---------------------------------------------------------------- layout */

  function getShell() {
    return document.getElementById(SHELL_ID);
  }

  function getDock() {
    return document.getElementById(DOCK_ID);
  }

  function getPinnedHost() {
    return document.getElementById(PINNED_ID);
  }

  function isVisible(el) {
    if (typeof el.checkVisibility === 'function') {
      return el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    }
    return true;
  }

  /**
   * GitHub stacks several sticky layers (global bar, repo header, the PR
   * sticky header, notification shelves) and which ones exist depends on the
   * UI variant being served. Collect every plausible one and keep those the
   * browser actually reports as fixed or sticky.
   */
  const HEADER_SELECTORS = [
    '.AppHeader',
    'header.AppHeader',
    '.AppHeader-globalBar',
    '[data-testid="global-bar"]',
    '.js-header-wrapper > header',
    'header[role="banner"]',
    '#repository-container-header',
    '.gh-header-sticky',
    '[data-testid="sticky-header"]',
    '.js-notification-shelf',
  ];

  /** Records an element if the browser says it can pin to the top. */
  function considerCandidate(found, el, style) {
    if (style.position === 'fixed') {
      found.set(el, null);
      return true;
    }
    if (style.position === 'sticky') {
      // `top: auto` means it scrolls away like a normal element, so it can
      // never pin. Any resolved offset can, including a second layer that
      // parks below the global bar.
      const stickTop = parseFloat(style.top);
      if (Number.isFinite(stickTop)) {
        found.set(el, stickTop);
        return true;
      }
    }
    return false;
  }

  /**
   * Hit-tests straight down the top edge of the viewport to find pinned banners
   * that no selector knows about. GitHub ships several header variants and adds
   * shelves and sub-headers at will, so the class names are treated as a hint
   * rather than the source of truth.
   */
  function discoverPinnedLayers(found, watched) {
    const viewport = document.documentElement.clientWidth;
    const columns = [Math.round(viewport / 2), Math.round(viewport * 0.12)];

    let y = 1;
    for (let depth = 0; depth < 3 && y < MAX_HEADER_HEIGHT; depth++) {
      let bottom = y;
      for (const x of columns) {
        for (const el of document.elementsFromPoint(x, y)) {
          if (el === document.body || el === document.documentElement) break;
          if (el.closest(`#${PINNED_ID}, #${SHELL_ID}`)) continue;
          const rect = el.getBoundingClientRect();
          if (rect.bottom <= bottom || rect.height < 20) continue;
          if (rect.width < viewport * 0.6) continue;
          watched.add(el);
          const style = getComputedStyle(el);
          if (considerCandidate(found, el, style)) bottom = rect.bottom;
        }
      }
      if (bottom <= y) break;
      y = bottom + 1;
    }
  }

  function refreshHeaderCandidates(force = false) {
    // Resolving candidates reads computed styles, so rebuild a few times a
    // second at most even though GitHub mutates the DOM constantly.
    const now = performance.now();
    if (!force && now - headerCandidatesAt < 300) return;
    headerCandidatesAt = now;
    headerRefreshForced = false;

    const found = new Map();
    const watched = new Set();
    for (const sel of HEADER_SELECTORS) {
      for (const el of document.querySelectorAll(sel)) {
        watched.add(el);
        considerCandidate(found, el, getComputedStyle(el));
      }
    }
    discoverPinnedLayers(found, watched);

    headerCandidates = [...found].map(([el, stickTop]) => ({ el, stickTop }));
    headerCandidatesStale = false;
    watchHeaderAttributes(watched);
  }

  /**
   * GitHub flips headers between sticky and static with class and style writes.
   * Those produce no childList mutation and no scroll, so without watching the
   * header elements directly the strip would keep an offset measured against
   * the previous layout until something else happened to nudge it. Everything
   * header-shaped is watched, not just what is pinned right now, so an element
   * that becomes sticky is noticed too.
   */
  function watchHeaderAttributes(watched) {
    if (!headerAttrObserver) {
      headerAttrObserver = new MutationObserver(() => {
        headerRefreshForced = true;
        scheduleLayout();
      });
    }
    headerAttrObserver.disconnect();
    for (const el of watched) {
      headerAttrObserver.observe(el, {
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden'],
      });
    }
  }

  /**
   * Lowest edge of the header stack currently pinned to the top of the
   * viewport. GitHub layers several of these, so the stack is accumulated
   * from y=0 downwards and only contiguous layers count — a sticky element
   * that merely happens to be scrolling past the top is ignored. Returns 0
   * when nothing is pinned, so the bar hugs the viewport rather than floating
   * below an imaginary header.
   */
  function measureHeaderBottom() {
    // A header attribute change or a dropped element is a strong signal and
    // rebuilds immediately; general page churn only marks the cache stale and
    // is subject to the rebuild throttle. Ageing out covers anything missed.
    const age = performance.now() - headerCandidatesAt;
    if (headerRefreshForced || age > 400) refreshHeaderCandidates(true);
    else if (headerCandidatesStale) refreshHeaderCandidates();

    const pinned = [];
    for (const { el, stickTop } of headerCandidates) {
      if (!el.isConnected) {
        headerRefreshForced = true;
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (rect.height < 20 || rect.width < 120 || rect.bottom <= 0) continue;
      // A sticky layer is only pinned once it has reached its own offset.
      if (stickTop !== null && rect.top > stickTop + 1) continue;
      if (!isVisible(el)) continue;
      pinned.push(rect);
    }

    let bottom = 0;
    for (let pass = 0; pass < pinned.length; pass++) {
      let grew = false;
      for (const rect of pinned) {
        if (rect.top <= bottom + STICK_SLACK && rect.bottom > bottom) {
          bottom = rect.bottom;
          grew = true;
        }
      }
      if (!grew) break;
    }

    // Kept fractional: rounding down leaves a hairline of page background
    // between the header and the strip on fractional-DPI layouts.
    return Math.min(Math.round(bottom * 100) / 100, MAX_HEADER_HEIGHT);
  }

  /**
   * Keep the full-bleed strip's content on the same x-axis as the docked card.
   * Measuring the docked row rather than the shell accounts for the card's own
   * border and padding, so the two states line up exactly.
   */
  function syncInsets(host) {
    const dock = getDock();
    const source = dock?.querySelector('.prs-row') || getShell();
    if (!source) return;

    const rect = source.getBoundingClientRect();
    if (rect.width < 40) return;

    const viewport = document.documentElement.clientWidth;
    const left = Math.max(12, Math.round(rect.left * 100) / 100);
    const right = Math.max(12, Math.round((viewport - rect.right) * 100) / 100);

    if (left !== lastPadLeft) {
      host.style.setProperty('--prs-pad-left', `${left}px`);
      lastPadLeft = left;
    }
    if (right !== lastPadRight) {
      host.style.setProperty('--prs-pad-right', `${right}px`);
      lastPadRight = right;
    }
  }

  function setRevealed(host, next) {
    if (next === revealed) return;
    revealed = next;
    host.classList.toggle('prs-revealed', next);
    host.toggleAttribute('inert', !next);
    host.setAttribute('aria-hidden', String(!next));
  }

  function updateLayout() {
    const host = getPinnedHost();
    const dock = getDock();
    if (!host || !dock) return;

    const headerBottom = measureHeaderBottom();
    if (headerBottom !== lastTop) {
      host.style.setProperty('--prs-top', `${headerBottom}px`);
      lastTop = headerBottom;
    }

    const rect = dock.getBoundingClientRect();
    const dockUsable = rect.width > 0 && rect.height > 0;

    let next = revealed;
    if (!revealed && rect.bottom <= headerBottom + REVEAL_AT) next = true;
    else if (revealed && rect.bottom >= headerBottom + HIDE_AT) next = false;
    if (!dockUsable || !settings.showStickyBar) next = false;

    if (next) syncInsets(host);
    setRevealed(host, next);
  }

  function scheduleLayout() {
    if (layoutFrame) return;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      updateLayout();
    });
  }

  /* ----------------------------------------------------------------- mount */

  const ANCHORS = [
    { selector: '#discussion_bucket', mode: 'afterbegin' },
    { selector: '.js-discussion', mode: 'afterbegin' },
    { selector: '[data-testid="pull-request-conversation"]', mode: 'afterbegin' },
    { selector: '.gh-header-meta', mode: 'afterend' },
    { selector: '#partial-discussion-header', mode: 'afterend' },
    { selector: 'main .pull-discussion-timeline', mode: 'afterbegin' },
    { selector: 'main', mode: 'afterbegin' },
  ];

  function findAnchor() {
    for (const anchor of ANCHORS) {
      const el = document.querySelector(anchor.selector);
      if (el) return { el, mode: anchor.mode };
    }
    return null;
  }

  function isPlacedAt(shell, anchor) {
    if (anchor.mode === 'afterend') return anchor.el.nextElementSibling === shell;
    return anchor.el.firstElementChild === shell;
  }

  /**
   * GitHub replaces whole subtrees on soft navigation, so the shell is
   * re-anchored whenever it drifts away from the best available anchor rather
   * than only on first render.
   */
  function ensureDock() {
    let shell = getShell();
    if (shell && !shell.isConnected) {
      shell.remove();
      shell = null;
    }

    if (!shell) {
      shell = document.createElement('div');
      shell.id = SHELL_ID;

      const dock = document.createElement('div');
      dock.id = DOCK_ID;
      dock.className = 'prs-bar prs-bar--dock';
      dock.setAttribute('role', 'region');
      dock.setAttribute('aria-label', 'PR Signal');
      shell.append(dock);

      dockResizeObserver?.disconnect();
      dockResizeObserver = new ResizeObserver(scheduleLayout);
      dockResizeObserver.observe(shell);
    }

    const anchor = findAnchor();
    if (anchor && !isPlacedAt(shell, anchor)) {
      anchor.el.insertAdjacentElement(anchor.mode === 'afterend' ? 'afterend' : 'afterbegin', shell);
      lastPadLeft = -1;
      lastPadRight = -1;
    } else if (!anchor && !shell.isConnected) {
      document.body.prepend(shell);
    }

    return getDock();
  }

  function ensurePinnedHost() {
    let host = getPinnedHost();
    if (host && !host.isConnected) {
      host.remove();
      host = null;
    }

    if (!host) {
      host = document.createElement('div');
      host.id = PINNED_ID;
      host.className = 'prs-pinned';
      host.setAttribute('aria-hidden', 'true');
      host.setAttribute('inert', '');

      const bar = document.createElement('div');
      bar.id = PINNED_BAR_ID;
      bar.className = 'prs-bar prs-bar--pinned';
      bar.setAttribute('role', 'region');
      bar.setAttribute('aria-label', 'PR Signal (pinned)');
      host.append(bar);

      revealed = false;
      lastTop = -1;
      lastPadLeft = -1;
      lastPadRight = -1;
    }

    if (host.parentElement !== document.body) {
      document.body.append(host);
    }

    return host;
  }

  /* ---------------------------------------------------------------- render */

  function shortHost(url) {
    try {
      const u = new URL(url);
      const host = u.hostname.replace(/^www\./, '');
      const path = u.pathname === '/' ? '' : u.pathname.replace(/\/$/, '');
      return path && path.length < 28 ? `${host}${path}` : host;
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

  function resultSignature(result) {
    return JSON.stringify({
      deployUrl: result.deployUrl,
      greptile: result.greptile,
      deployCount: result.deployCount,
      showHidden,
      expanded,
    });
  }

  function buildMarkup(result) {
    const { deployUrl, greptile, deployCount } = result;
    const greptileText = greptile?.text || '';
    const klass = statusClass(greptile?.status);
    const externalIcon =
      '<svg class="prs-preview-icon" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M3.75 2h3.5a.75.75 0 0 1 0 1.5h-3.5a.25.25 0 0 0-.25.25v8.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-3.5a.75.75 0 0 1 1.5 0v3.5A1.75 1.75 0 0 1 12.25 14h-8.5A1.75 1.75 0 0 1 2 12.25v-8.5C2 2.784 2.784 2 3.75 2Zm6.5 0h3a.75.75 0 0 1 .75.75v3a.75.75 0 0 1-1.5 0V4.56L8.28 8.28a.75.75 0 0 1-1.06-1.06l3.72-3.72H10.25a.75.75 0 0 1 0-1.5Z"/></svg>';

    return `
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
            deployCount > 0
              ? `<button type="button" class="prs-btn" data-prs-action="toggle-hidden" aria-pressed="${showHidden}">${
                  showHidden ? 'Hide deploys' : `${deployCount} hidden`
                }</button>`
              : ''
          }
          ${
            greptileText
              ? `<button type="button" class="prs-btn prs-btn--ghost" data-prs-action="toggle-expand" aria-expanded="${expanded}">${
                  expanded ? 'Less' : 'More'
                }</button>`
              : ''
          }
        </div>
      </div>
      ${greptileText ? `<div class="prs-details">${escapeHtml(greptileText)}</div>` : ''}
    `;
  }

  function renderBars(result) {
    if (!settings.showStickyBar) {
      removeUi();
      return;
    }

    const dock = ensureDock();
    const host = ensurePinnedHost();
    const pinnedBar = document.getElementById(PINNED_BAR_ID);
    if (!dock || !pinnedBar) return;

    lastResult = result;
    hasSideEffects = true;

    const signature = resultSignature(result);
    if (signature !== lastSignature) {
      lastSignature = signature;
      const markup = buildMarkup(result);
      dock.innerHTML = markup;
      pinnedBar.innerHTML = markup;
    }

    dock.classList.toggle('prs-expanded', expanded);
    pinnedBar.classList.toggle('prs-expanded', expanded);

    if (!host.dataset.prsReady) {
      host.dataset.prsReady = 'true';
      // First paint happens before the reveal transition is armed, so the bar
      // never slides in from a stale position on load.
      requestAnimationFrame(() => {
        host.classList.add('prs-animated');
        updateLayout();
      });
    }

    scheduleLayout();
  }

  /* ------------------------------------------------------------------ scan */

  function scan() {
    let greptile = null;
    let deployCount = 0;
    const deployCandidates = [];

    for (const node of getCommentNodes()) {
      const { login, text, urls } = readComment(node);
      const isGreptile = loginMatches(login, settings.greptileLogins);
      const isDeploy = looksLikeDeployComment(login, text, urls);

      if (isGreptile && !greptile?.text) {
        greptile = parseGreptile(text);
      }

      const best = pickBestDeployUrl(urls);
      if (best) deployCandidates.push({ url: best, score: scoreDeployUrl(best), isDeploy });

      // Counted whether or not they are currently hidden, so the toggle stays
      // on screen and can put them back.
      const manageable = isDeploy && settings.hideDeployComments;
      if (manageable) deployCount += 1;

      if (manageable && !showHidden) {
        node.classList.add(HIDDEN_CLASS);
        node.setAttribute(MARK, 'hidden');
        hasSideEffects = true;
      } else if (node.getAttribute(MARK) === 'hidden') {
        node.classList.remove(HIDDEN_CLASS);
        node.removeAttribute(MARK);
      }
    }

    deployCandidates.sort((a, b) => b.score - a.score || (b.isDeploy ? 1 : 0) - (a.isDeploy ? 1 : 0));
    let deployUrl = deployCandidates[0]?.url || null;

    // Fallback: GitHub deployment / environment links in the sidebar / header.
    if (!deployUrl) {
      const envLinks = [...document.querySelectorAll('a[href^="http"]')]
        .map((a) => a.href)
        .filter((href) => scoreDeployUrl(href) >= 10);
      deployUrl = pickBestDeployUrl(envLinks);
    }

    return { deployUrl, greptile, deployCount };
  }

  /* --------------------------------------------------------------- cleanup */

  function removeUi() {
    dockResizeObserver?.disconnect();
    dockResizeObserver = null;
    headerAttrObserver?.disconnect();
    headerCandidates = [];
    headerCandidatesStale = true;
    headerRefreshForced = true;
    getShell()?.remove();
    getPinnedHost()?.remove();
    revealed = false;
    lastSignature = '';
    lastTop = -1;
    lastPadLeft = -1;
    lastPadRight = -1;
  }

  /**
   * Called on every mutation batch while off the Conversation tab, so it exits
   * without touching the DOM once there is nothing left to undo.
   */
  function cleanup() {
    if (!hasSideEffects) return;
    hasSideEffects = false;

    removeUi();
    document.querySelectorAll(`.${HIDDEN_CLASS}`).forEach((el) => {
      el.classList.remove(HIDDEN_CLASS);
      el.removeAttribute(MARK);
    });
    lastResult = null;
  }

  /* ------------------------------------------------------------- scheduling */

  function apply() {
    if (!settings.enabled || !isPrConversationPage()) {
      cleanup();
      return;
    }
    renderBars(scan());
  }

  function scheduleApply(delay = 120) {
    if (applyTimer) {
      if (delay >= applyDelay) return;
      clearTimeout(applyTimer);
    }
    applyDelay = delay;
    applyTimer = setTimeout(() => {
      applyTimer = 0;
      applyDelay = Infinity;
      requestAnimationFrame(apply);
    }, delay);
  }

  function isOurs(node) {
    if (!(node instanceof Element)) return false;
    return Boolean(node.closest(`#${SHELL_ID}, #${PINNED_ID}`));
  }

  function startObserver() {
    mutationObserver?.disconnect();
    mutationObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (isOurs(record.target)) continue;
        if (location.href !== lastUrl) {
          onNavigate();
          return;
        }
        // The Files tab is mutation-heavy; there is nothing to re-render there.
        if (!isPrConversationPage()) return;
        headerCandidatesStale = true;
        scheduleApply();
        scheduleLayout();
        return;
      }
    });
    mutationObserver.observe(document.documentElement, { childList: true, subtree: true });
  }

  function onNavigate() {
    lastUrl = location.href;
    showHidden = false;
    expanded = false;
    lastSignature = '';

    // Tear down synchronously when leaving the Conversation tab, otherwise the
    // strip is still painted for the frames it takes the re-render to settle.
    if (!isPrConversationPage()) {
      cleanup();
      return;
    }

    refreshHeaderCandidates(true);
    scheduleApply(0);
  }

  /* -------------------------------------------------------------- listeners */

  document.addEventListener('click', (event) => {
    const target = event.target;
    const button = target instanceof Element ? target.closest('[data-prs-action]') : null;
    if (!button) return;

    const action = button.getAttribute('data-prs-action');
    if (action === 'toggle-hidden') {
      showHidden = !showHidden;
      lastSignature = '';
      apply();
    } else if (action === 'toggle-expand') {
      expanded = !expanded;
      lastSignature = '';
      if (lastResult) renderBars(lastResult);
    }
    scheduleLayout();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const [key, { newValue }] of Object.entries(changes)) {
      settings[key] = newValue;
    }
    showHidden = false;
    expanded = false;
    lastSignature = '';
    scheduleApply(0);
  });

  window.addEventListener('scroll', scheduleLayout, { passive: true, capture: true });
  window.addEventListener(
    'resize',
    () => {
      refreshHeaderCandidates(true);
      lastPadLeft = -1;
      lastPadRight = -1;
      scheduleLayout();
    },
    { passive: true },
  );

  // GitHub soft-navigates with a mix of Turbo, PJAX and its own soft-nav layer
  // depending on which UI is served, so listen for all of them.
  for (const type of [
    'turbo:load',
    'turbo:render',
    'turbo:frame-load',
    'pjax:end',
    'soft-nav:end',
    'soft-nav:success',
  ]) {
    document.addEventListener(type, onNavigate, true);
  }
  window.addEventListener('popstate', onNavigate);
  window.addEventListener('pageshow', onNavigate);

  // Backstop for history changes the page makes without firing an event we see.
  setInterval(() => {
    if (location.href !== lastUrl) onNavigate();
  }, 400);

  async function boot() {
    for (const id of LEGACY_IDS) document.getElementById(id)?.remove();
    await loadSettings();
    refreshHeaderCandidates(true);
    apply();
    startObserver();
  }

  boot();
})();
