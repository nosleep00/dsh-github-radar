# GitHub Radar (dsh-github-radar)

A DeepSeek Harness plugin that opens a panel in the **right sidebar** and, based on what the current session is talking about, previews search terms and finds up to five relevant open-source projects after confirmation on GitHub — with a one-line **Chinese** summary, a reason why it was picked, and an install command.

![icon](icon.svg)

![The GitHub Radar panel in the right sidebar](assets/screenshot-panel.png)

## Screenshots

The panel above, plus the entry it adds to the start page
(`assets/screenshot-start.png`). Both are declared in [`screenshots.json`](screenshots.json) so
storefronts show them in this order.

## Why

Looking for a library, hitting an error, or exploring an unfamiliar area usually means: open a browser tab, invent keywords, scroll search results. Review the suggested queries and explore results directly in the sidebar.

- **Passive by design**: it never modifies the conversation, adds no agent tools and injects nothing into the system prompt.
- **Chinese-first copy**: the card body is one Chinese sentence (template-generated; optionally polished by a model and marked with an `AI` badge), with the original English description shown as dim secondary text.
- **Explainable**: every card says where it came from — "because you mentioned `crawler`".
- **Restrained**: it reads the last three user messages only, extracts at most five keywords and one error line, and never sends raw chat text anywhere.

## Install

**From the plugin market** (search for `github-radar`): open *Settings → Plugins*, find **GitHub Radar**, install.

**From GitHub** (no npm needed, the built files are committed):

```bash
cd ~/.dsh/profiles/<your profile>
pnpm add github:nosleep00/dsh-github-radar
```

**From source** (for hacking):

```bash
cd ~/.dsh/profiles/<your profile>
pnpm add link:/absolute/path/to/this/repo
```

Then register the bundle in `package.json`:

```json
{
  "dsh": {
    "profile": {
      "bundles": ["...", "dsh-github-radar"]
    }
  }
}
```

Restart DSH (or enable it from the plugin manager) and a "GitHub 雷达" tab appears in the right sidebar.

## Use

1. Open a session and the radar panel, review the proposed queries and click **Confirm GitHub search**. Check the updated preview after changing keywords or settings.
2. `↗ Open` loads the repository in the built-in browser tab; `⧉ Copy install` copies the install command; `Not interested` hides the repo for 30 days.
3. Use `⟳` to refresh the preview or rotate results in automatic mode. Open settings with `⚙`.

## Settings

| Field | Meaning |
| --- | --- |
| GitHub read-only token | Optional. Anonymous search allows 10 requests/minute, with a token 30/minute |
| AI summary | On by default. Rewrites English descriptions with the session's model; falls back to the template per card on failure |
| Chinese projects only | Off by default. Filters by topic / Chinese description ratio, at the cost of recall |
| Allow network | Turn off for local cache only. Stops searches, token tests, retries and model requests |
| Confirm before searching | Enabled by default, including upgrades without this setting. The existing network switch is preserved. Turn off to automatically search recognized concepts. Unknown custom terms still require confirmation |
| Languages | Multi-select; matching repositories score higher |
| Min stars / cards | Defaults: 30 stars, 5 cards |
| Proxy URL | Uses undici's `ProxyAgent`, e.g. `http://127.0.0.1:8080` |

## Data & privacy

- Startup does not search the newest session. Once the panel is bound to a session, it reads up to three recent substantive user messages locally. Automatic queries use recognized terms, error categories and filters. Raw errors stay local. Unrecognized terms can be missed. Review custom terms carefully. Even a recognized technology name may be sensitive in your context.
- Confirmed searches use only the previewed queries. Retries may repeat one of them. Automatic search can reduce the star floor if results are empty. Ordinary searches use at most three requests per refresh. Trending pages are counted separately. Disabling network cancels queued work but cannot retract requests already sent.
- Optional summaries use the session model and public repository fields. Links opened by the user and messages submitted to the host are separate actions.
- **Clear local data** in settings requires two clicks. It resets all sessions’ `cache.json` (up to 40 batches), `feedback.json` (clicks and dismissals), `summaries.json` and `signals.json` (session IDs, edited terms and pasted errors of up to 200 characters). Automatic mode may repopulate the cache on reopening.
- Profile settings and diagnostics are retained. New diagnostic request logs omit session parameters. Older logs may contain session data. Disable the plugin and remove `$DSH_HOME/plugin-data/dsh-github-radar/` for a full local data reset. Clear the token separately in settings.

## Development

```bash
pnpm install
pnpm typecheck     # tsc --noEmit
pnpm test          # Vitest with simulated host tests
pnpm build         # tsc -> dist/host/*.js
node scripts/probe-client.mjs
node scripts/probe-host.mjs --offline
```

- The host half is TypeScript compiled into `dist/host/`. The client half, `client/client.js`, is a hand-written `__ModuleLoader__` module (it only requires `react`) and is not bundled.
- End-to-end smoke test against the real API (not part of CI): `node scripts/probe-host.mjs`.

```
src/host/      index (plugin shell + /radar routes), engine (refresh state machine),
               signals (session -> keywords), query (query builder), github (rate-limited client),
               rank (scoring + cards), zh (Chinese templates), summarize (AI summaries), store (cache)
client/        client.js (sidebar pane + settings panel)
locale/        zh-CN.json / en.json
test/          vitest suites
docs/          plan, mockup, execution log
```

## Limitations

- v1 is a passive panel: no agent tools, the model does not proactively recommend repositories.
- "Chinese projects only" relies on topics and description language, so recall is imperfect.
- AI summaries need the host's `llm` service; without it the template summary is used.

## License

GPL-3.0-only — see [LICENSE](LICENSE). The full text of the GNU General Public License
version 3 is included verbatim; SPDX identifier: `GPL-3.0-only`.

Copyright (C) 2026 dsh-github-radar contributors.
