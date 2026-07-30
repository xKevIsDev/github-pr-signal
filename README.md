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

On a PR conversation page you should see a sticky bar under the PR header with:

- Deploy preview URL (if one was found in comments or env links)
- Greptile summary (if Greptile commented)
- A button to temporarily show hidden deploy comments

Use the extension popup to toggle features, or open **Configure bots & patterns** to edit:

- Deploy bot usernames
- URL host/path patterns that count as previews
- Greptile bot usernames

## Notes

- Works best on the PR **Conversation** tab (not Files / Commits).
- GitHub’s DOM changes sometimes; if the bar disappears after a GitHub UI update, file an issue / tweak selectors in `src/content.js`.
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
