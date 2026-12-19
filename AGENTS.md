# Instructions for AI agents

- The backlog, its rules and the open questions live in the main repository **G0FiN/idp-tracker-source** (private) (`docs/backlog/`). This dashboard is backlog item **BL-025** (adding ideas: BL-027). Follow `docs/backlog/RULES.md` and `AGENTS.md` there; never implement anything here that is not `planned` there.
- Commit messages start with the item number (`BL-025 ...`); one commit is one iteration; no squash merges.
- Before every change run `python3 tests/e2e.py` and add a check for every fix or feature.
- The token is the owner's secret: it is only ever sent to `api.github.com`, never logged, never put into a URL. Text from the repository is always shown as text, never as HTML. Keep the Content-Security-Policy in `index.html`.
- No build step, no libraries, no backend.
- When a file the browser loads changes, bump the version everywhere (see README, Development).
