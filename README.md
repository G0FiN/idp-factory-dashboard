# Factory dashboard

The control room of the IDP Tracker "software factory": a PWA that shows, close to real time, the backlog of [G0FiN/idp-tracker-source](https://github.com/G0FiN/idp-tracker-source) (private; the app itself is published from the public G0FiN/idp-tracker) as a conveyor.

- **Conveyor**: a column per stage (Intake, Refinement, Ready to plan, Queue, Build, Owner check, Done), cards with days on the stage, commits (iterations), open points, the agent branch and blocked or stuck marks. Intake also shows the ideas you sent that wait for /refine (dashed cards; a tap opens them in the + window) and the INTAKE.md rows not made into an item yet (BL-086).
- **Agents**: every `claude/*` branch with work that is not in `master`, its last commit and its items.
- **Stuck**: blocked items, and items in Build without a commit for 2 days.
- **The cards** (BL-076): every section has its own icon and colour; a card whose section needs you shows a red mark with the number and one line of why (points waiting, items stuck or blocked, new incidents, a server problem, parts down); calm cards stay plain.
- **Waiting for you**: open points of `docs/backlog/QUESTIONS.md`, oldest first; at the top your numbers (handled today, in 7 days, in total: answers, checks passed and failed, ideas; and how many wait); the open points come in groups, Decisions, Questions, Actions and Checks, each with its count, oldest first inside a group (BL-078); a tap on a group's header folds or unfolds it, kept on this device , and a row of chips at the top jumps to a group (BL-080); every group and every item inside it is a folding block in the look of "Sent, waiting for /refine", all folded on a first visit, kept on this device; a tap on an item's header folds it, the small icon at its right opens the item (BL-082, BL-084); inside a group the points of one item stay together under its heading, the newest item first, and the order (Newest item first, Oldest item first, Oldest question first) is chosen with a small sort button at the end of the chips and kept on this device (BL-081, BL-083); the groups come as Questions, Decisions, Actions, Checks (BL-083); points you already answered are apart, folded under *Sent, waiting for /refine* (BL-071). **Refine (N waiting)** starts `/refine` on GitHub Actions (BL-072, BL-085, the workflow `refine.yml` of the source): one press, one run; while it runs the button is off and a bar follows the run's steps with the minutes so far; at the end the short report (as text) and a link to the run. Nothing runs unless you press it. A question the agent wrote with `Quick answers:` shows them as buttons (BL-073): one tap sends that answer; "Change something" opens the text box. A check for you shows under it the automated test that covers it, or why only you can check it (BL-074). A check has OK, Feedback and **Leave it to the agent** (BL-079): the next /refine checks it itself and writes what it saw. A point not yet shown on this device's screen is marked **New** (a pill and a stripe), and its group and item say "N new"; it counts as seen once its row was on the screen, and the marks go on the next visit; the first visit on a device marks nothing (BL-088).
- **Work** and **Release** (BL-085) sit at the top of the Conveyor's Queue and Ready for release columns and start `/work` and `/release` on GitHub (`work.yml`, `release.yml` of the source) the same way, with the same bar, link and report (folded). A button is off while its column is empty, and all three (with Refine) while any run is going: one at a time. A press on Release is your command `/release`.
- **Throughput**: items per week that reached Owner check and Done; lead time and cycle times.

Address: `https://g0fin.github.io/idp-factory-dashboard/` (GitHub Pages, branch `main`, root).

## How it gets the data
No server. The browser reads `docs/backlog/backlog.json` (written by `scripts/backlog.py` in idp-tracker-source) and the commits of `master` and of every `claude/*` branch through the GitHub API. It refreshes every minute while open; content is kept per commit, so a refresh without new pushes costs one request. While it refreshes a thin line moves at the top of the page (still with "reduce motion", BL-087). The last data stays on the device for offline use.

The rules that make the data right (stages, log lines, one commit = one iteration, `blocked`) are in idp-tracker-source: `docs/backlog/RULES.md`. Decisions: backlog items BL-025 (this dashboard), BL-027 (adding ideas), BL-028 (private code), and ADR-004.

## Releases
A card whose dependency (`depends-on` in the item) is not built yet shows *⛓ waits for BL-NNN*, the rule `/work` uses; a dependency that is built or in Owner check but not done shows a grey *after BL-NNN*: the item can be built already (BL-050). The item's details list each dependency with its stage and open it on a tap (BL-043).

Items built and merged into the branch `release` wait in the column **Ready for release** until the owner writes `/release` in a Claude session (BL-032 in the source); their details list the checks the release will ask. The Agents tab shows what `release` holds; agent branches are compared with `release`, the `release` branch with `master`, and commits on all of them count as iterations.

## Answering from the dashboard
The dashboard opens on its **cards**, one per section, *Waiting for you* first and highlighted while something waits; a card opens its section, and the *‹ All sections* button or the phone's Back returns to the cards at the same place. On a wide screen (900 px and more) the cards stay as a menu at the left, next to the open section, Waiting for you first (BL-067). An address with a section (for example `#conveyor`) opens that section. Each open point shows the number and title of its item: a tap opens the item's details, and Close returns to the same place in the list (BL-039).

In **Waiting for you** and in an item's details every open point has buttons: a check has **OK** (tap twice) and **Feedback** (your words, sent as they are); a question has **Answer**; an action has **Done** and **Answer**. Each tap adds one new file to `docs/backlog/inbox/` on `master` of the source repository, so two devices never conflict; the owner's next `/refine` in the source applies it to the backlog; no workflow does (owner's decision, Q-129 there). Until then the point says *Sent; the next /refine applies it*, and it no longer counts as open: a card on the Conveyor shows a yellow badge only for points that still need you, a grey *✓ N sent* for the answered ones, or *✓ All answered, waiting for /refine* (BL-042). Offline, the action waits on the device and is sent when the connection is back. If GitHub answers "conflict" because an agent pushed at the same moment, the dashboard tries again by itself after 1, 2 and 4 seconds and shows *Not sent* with *Send again* only if all tries fail (BL-036). An action the source could not apply is listed under *Could not be applied* with the reason.

## Ideas
**+ Add idea** is a round button at the bottom right of every page (BL-071): a tap grows it into a floating text box (Send, Cancel, × or Escape closes it); the idea is sent as before. Below it every sent idea is a card of its own (BL-077): its whole text (BL-084), when it was sent and its state; while it waits for /refine, **Edit** changes the same file in the inbox and **Delete** takes it back (ideas sent from another device too); a filed idea names its item and cannot be changed.
**Waiting for you, + Add idea**: one text, kept word for word. It is a new file in the same inbox (`<time>-IDEA-<random>.json`); the next `/refine` in the source files it in `docs/backlog/INTAKE.md` ("Ideas from the dashboard") and turns it into an item or a raw note with its questions (BL-027). The tab lists your ideas until then: sent, from another device, filed.

## Server
The tab **Server** shows how the phone server of IDP Tracker is doing (BL-060): warnings first, the newest values every 10 seconds, charts for a day, a week or 30 days, and details of the phone, the programs (with the running commit and what the phone's updater did last, BL-064) and the database. The server measures itself every minute and keeps 30 days (`server/lib/metrics.js` in the source). Its address and a read-only key lie in the source repository (`server/metrics-key.json`), read with your GitHub token, so there is nothing to set up. The server is asked only while this tab is open and visible. The last values stay on the device, so a silent server still shows when it answered last. **Copies of the database** (BL-024) lists per place (the phone, Google Drive, the Mac) how many copies there are, the newest and the oldest and the server version of the newest; no copy for 2 days, or Google Drive failing, is a warning.

## Incidents
The tab **Incidents** lists what went wrong on the server (BL-061): what is wrong now first, then earlier ones, with when, how long, how bad and what to do. The server checks itself every minute and keeps them a year; a short stop for an update is not one. The number on the tab counts the incidents not seen yet and is asked every minute, also on other tabs; **Seen** is stored on the server, so it holds on every device. A server that does not answer at all shows as an incident too.

## Database
The tab **Database** draws the tables of the server (BL-062): one block per table with its purpose, its columns and its number of records (live, every 5 seconds), below the tables it links to, with lines for the links. The server reads all of it from the database itself, so a new table or link appears by itself; the purpose of a new table is one sentence in `server/lib/schema.js` of the source, and its tests fail while it is missing.

## Infrastructure
The tab **Infrastructure** draws every part of the product and how they are connected (BL-066): the app and this dashboard on GitHub Pages, GitHub, the Cloudflare Worker (the fixed address), Google (sign-in) and, inside the Pixel 8, the tunnel, the server, the updater and the two databases. Each block says whether it works and why, every 10 seconds while the tab is open. The pages, GitHub and the Worker are checked from this device; the parts on the phone report through the server's measurements. When the Worker answers but the phone does not, the tunnel is shown down and what is behind it unknown.

## Token
The source repository is private, so the dashboard asks for your own fine-grained token: only `idp-tracker-source`, **Contents: Read and write** (write is for your answers, checks and ideas, BL-030 and BL-027) and **Actions: Read and write** (only to start `/refine`, `/work` and `/release`, BL-072, BL-085), with an expiry date. It is stored in this browser's local storage and sent only to `api.github.com`; the Content-Security-Policy allows that address, this site itself (to check the app's page) and the phone server, which gets its own key and never this token. **Settings, Forget token** removes it and the saved data; revoke it on GitHub to stop it everywhere.

Note: GitHub Pages sites of one account share the origin `g0fin.github.io`, so other Pages sites of this account (IDP Tracker itself) could read the token from local storage. All of them are your own code.

## Updates
When a new version is published while the dashboard is open, a bar says "New version available" with **Update** (BL-090): after a press on refresh, on coming back to the window, or within 30 minutes. **Settings, Check for updates** asks at once. The page loads again only by a press on Update; what is typed but not sent is kept.

## Development
Plain HTML, CSS and JavaScript, no build step and no libraries.

```
python3 -m http.server 8080          # then open http://localhost:8080
pip install playwright && playwright install chromium
python3 tests/e2e.py                 # checks against a mock GitHub API
node tests/model_check.js            # only the numbers of model.js (tests/e2e.py runs it too)
```

GitHub runs the same tests on every push (workflow "Tests"); Pages publishes `main` by itself, so a red run is a warning to fix at once.

When a file the browser loads changes, raise the version in every file's first line, the `?v=` addresses in `index.html` and `sw.js`, the cache name in `sw.js` and `VERSION` in `app.js`.
