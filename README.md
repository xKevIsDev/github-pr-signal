# GitHub PR Signal

Chrome extension that cleans up noisy deployment comments on GitHub pull requests and pins the useful stuff at the top:

- **Deploy URL** — latest preview link, always visible
- **Greptile** — short summary / confidence / issue count scraped from Greptile’s PR comment
- **Hide deploy spam** — visually hides Vercel/Netlify/etc. bot comments (toggle to show again)

Hiding is local to your browser. Comments are not deleted on GitHub.

## Install (unpacked)

1. Open Chrome → `chrome://extensions`
2. Enable **Developer mode**
3. **Load unpacked** → select this folder (`github-pr-signal`)
4. Open any GitHub PR conversation tab

## Usage

On a PR conversation page you should see a card at the top of the conversation with:

- Deploy preview URL (if one was found in comments or env links)
- Greptile summary (if Greptile commented)
- A button to temporarily show hidden deploy comments

Scroll past it and the same content slides in as a strip pinned directly beneath
GitHub's header, staying aligned with the conversation column.

Use the extension popup to toggle features, or open **Configure bots & patterns** to edit:

- Deploy bot usernames
- URL host/path patterns that count as previews
- Greptile bot usernames

## Notes

- Only appears on the PR **Conversation** tab. Files, Commits, Checks and any
  other sub-tab are left completely alone, including after soft navigation
  between tabs. The content script still loads on those tabs so it can pick up
  again when you navigate back without a page reload.
- The pinned strip finds GitHub's header by measuring which elements are actually
  pinned to the top of the viewport, so it keeps up with header variants,
  notification shelves and sub-headers without hard-coded offsets. Known class
  names in `src/content.js` are only a hint, not a requirement.
- The comment selectors used to *find* deploy and Greptile comments are still
  DOM-dependent; if the bar goes blank after a GitHub UI update, tweak those.
- Greptile data comes from the existing PR comment body — no Greptile API key required.

## Project layout

```
manifest.json
icons/
src/
  content.js      # PR page logic
  content.css     # sticky bar + hide styles
  defaults.js     # shared defaults
  popup.*         # quick toggles
  options.*       # bot / pattern config
```
