# lbcbot-desktop

The LBCBot desktop app. Bridges OBS and the GreenSplit speedrun timer to LBCBot in **both** directions and sets up
overlay browser sources for you.

> Ships as installers (`.dmg` / `.exe` / `.AppImage`) via electron-builder. **No Docker image, no helm chart** — it is
> not a cluster workload, same as `lbcbot-streamdeck` and `lbcbot-tts`.

## Why there is no native OBS plugin

**obs-websocket v5 ships inside OBS 28+.** Enable it under *Tools → WebSocket Server Settings* and everything the
"OBS plugin" was meant to do is already reachable: scene switching, source visibility, recording and replay buffer
control, and a full event stream. It only ever needed one long-running local process to talk to — this app.

A native C++ plugin would have bought nothing here except per-platform ABI churn, code signing and notarization.
Native *rendering* (replacing the Browser Source) is a separate, much larger question and is deliberately not on the
roadmap: it would mean reimplementing the React widget renderer, animation engine, render budget and emote FX stack in
C++/OpenGL.

## What it does

**OBS → LBCBot** — scene changes, stream start/stop and source show/hide become real LBCBot triggers
(`OBS_SCENE_CHANGED`, `OBS_STREAM_STARTED/STOPPED`, `OBS_SOURCE_SHOWN/HIDDEN`), posted to
`POST /api/users/obs/event`. They run through the normal trigger path, so conditions and cooldowns apply — the
cooldown matters here, because flipping between two scenes would otherwise fire an alert per flip.

**LBCBot → OBS** — the OBS action attached to a trigger is executed here. Subscribes to
`/topic/deviceControl/{userId}` over STOMP on a plain WebSocket (`wss://…/ws/lbcbot/websocket`, the endpoint the
browser overlays use; Node's built-in WebSocket, `@stomp/stompjs`). Supported actions:

| Action | obs-websocket call |
|---|---|
| `SET_SOURCE_VISIBLE` (+ optional `revertAfterSeconds`) | `GetSceneItemList` → `SetSceneItemEnabled` |
| `SWITCH_SCENE` | `SetCurrentProgramScene` |
| `TOGGLE_MUTE` | `SetInputMute` |
| `REFRESH_BROWSER_SOURCE` | `PressInputPropertiesButton` |
| `START_RECORDING` / `STOP_RECORDING` | `StartRecord` / `StopRecord` |
| `SAVE_REPLAY_BUFFER` | `SaveReplayBuffer` |

The server forwards the action as an **opaque JSON string** and never parses it, so adding an action type is a desktop
release with no API deploy and no enum constant. The flip side: nothing validated it on the way here, so unknown types
are logged and ignored rather than thrown.

**One-click overlay setup** — `CreateInput` a correctly sized `browser_source` with a freshly minted scoped overlay
key. The URL is never displayed or copied, which is the point: a component-view URL used to carry the user's Twitch
access *and refresh* token, and the key that replaced it is revocable under **Connected apps** on the website.
Re-running setup updates the existing input rather than piling up `Overlay (2)` next to it.

An overlay with a Background or a 3D Scene goes in as two sources with the game between them: "(behind the game)" has the
background, "(in front of the game)" everything else. Each page draws, subscribes to and plays only its own half (`half` in
the URL's packed `data`), so an alert is seen and heard once. A source that already showed the whole overlay becomes the
front half, under the same name and size, and its background joins it in every scene it is in. Where that is a scene of
overlays shown inside others, the background goes in those, under their game. The game is found by its kind of capture: a
game capture first, then a window, a screen or NDI, then a camera or capture card, in the scene or in a group or
nested scene. With none in the scene the background goes just below the front half, and the card says so.
**The website has to know about halves first:** one that doesn't draws the whole overlay in both.

## Sound (Windows)

Presets of Windows' sound: the default output, the one calls use (Windows keeps it apart), the device each app plays on
and, if wanted, each app's volume. A click on the Sound page switches, and so do a preset's shortcut (which a Stream Deck
key can press) and the icon in the notification area, there once a preset exists. "Save current setup" makes a preset of
how Windows is now.

- **A switch is whole or nothing.** If a device the preset needs isn't connected, it says which and changes nothing.
- **Every app a preset doesn't list goes back to the default**, if another preset lists it or it has a device of its own.
- **Closed apps are moved when they open.** Windows only takes an app's device while it runs, so the app looks every 5 s
  while one is awaited, moves it once and then leaves it alone.
- **Devices are found by id, then by name:** headphones paired again are a new device to Windows.
- Presets stay on this computer (`settings.json`).

`src/main/sound.js` is all of the logic. `src/native/sound.cs` is the part that talks to Windows: compiled and run by the
PowerShell every Windows has, only while it's needed, so there is no native module to build. It uses two undocumented
Windows interfaces, as EarTrumpet and SoundSwitch do; a Windows update could change them, and the page then says why.
`tools/sound-check.js` drives the page over a stand-in for Windows' sound.

## GreenSplit (speedrun timer)

[GreenSplit](https://greensplit.net) is a desktop speedrun timer. Like OBS it runs on the streamer's PC, and like OBS
everything it needs is already inside it: two local servers, both off until switched on in GreenSplit's menus. The
bridge is `src/main/greensplit.js` — plain Node, no Electron import, so the mapping, the pace tracker and the adapter
client are all tested directly (`test/greensplit.test.js`, replaying a recorded real session).

**Setting it up**

1. In GreenSplit: **WebSocket Server → Enable WebSocket event server**, then **Copy Connection URL**.
2. Paste it into the GreenSplit card in Settings (account menu, bottom left). That is the whole setup — no button needed. The address goes
   into settings and the `token` in it into the keychain, like the OBS password; the field then shows the saved URL
   with the token masked. Only an address on this computer or the local network is accepted (see Security model).
3. To let LBCBot drive the timer too: **LiveSplit Server Adapter → Enable LiveSplit Server Adapter**. It listens on
   16834 on the same host as the Connection URL; the card asks for the port only when it cannot reach the adapter,
   which is the only time the port can be the problem.

**Disconnect** turns GreenSplit off until the next Connect, restarts included (`greensplitEnabled`; the launch
auto-connect needs it as well as "Connect to GreenSplit on launch"). The bin icon forgets the setup entirely —
address and token — back to "Not set up"; pasting the URL again undoes it.

GreenSplit is often opened after this app, so the bridge keeps retrying (2 s, doubling to 30 s) and logs one line per
outage, not one per attempt. A wrong token is silent on GreenSplit's side — the socket opens and nothing is ever sent —
so no `hello` within 5 s shows as **Wrong access token**, and that is not retried: pasting the URL again fixes it.

**GreenSplit → LBCBot** — events become triggers, posted to `POST /api/users/greensplit/event`, one post per trigger
type and strictly in order (a gold split posts `SPLIT`, then `GOLD`, then any pace change). Times are integer
nanoseconds; the API formats them. Gated by **Send GreenSplit events to LBCBot** in Settings. Each post gets 8 s, so
one hung request cannot hold the triggers behind it for long, and a trigger that has waited 30 s is dropped rather
than fired long after the moment it describes; a spell of failures is one log line.

| Trigger | Fires on |
|---|---|
| `GREENSPLIT_RUN_STARTED` | the timer starting |
| `GREENSPLIT_SPLIT` | every split except the last (the last one is the finish) |
| `GREENSPLIT_GOLD` | a best segment, on a split or on the finish — as well as the SPLIT / RUN_FINISHED |
| `GREENSPLIT_PACE_AHEAD` / `_BEHIND` | the pace flipping (see below) |
| `GREENSPLIT_SPLIT_UNDONE` / `_SKIPPED` | an undo / a skipped split |
| `GREENSPLIT_PAUSED` / `_RESUMED` | pause / resume |
| `GREENSPLIT_RUN_FINISHED` | the final split |
| `GREENSPLIT_PERSONAL_BEST` | a finish that beats the PB, at the moment of the finish |
| `GREENSPLIT_RESET` | a reset, finished or not |
| `GREENSPLIT_COMPARISON_CHANGED` | the comparison changing (not "changing" to the one already showing, which GreenSplit also announces) |

The pace is followed here, not in GreenSplit: none at the start, at a reset and on a comparison change; a split or
finish below its comparison time is ahead, above it behind; and mid-segment, the moment the running time passes the
comparison's split time for the segment being run, it is behind (`live: true`) — before the split that would prove it.
Ahead and behind fire only on a change. An undo re-derives the pace from the splits that remain (and the running time)
without firing, so undoing a mistaken split never announces the same pace twice. Timer ticks are subscribed at 4 Hz
only for that live check.

`GREENSPLIT_PERSONAL_BEST` fires from the finish's `personal_best_candidate`, because GreenSplit's own `personal_best`
event only comes at the reset afterwards and never for a first-ever completion. A first completion has no
`previousBestNs`.

Every GreenSplit `hello` also calls `PUT /api/users/integrations/greensplit {appVersion}`, and **Disconnect** (or
forgetting the setup) calls `DELETE` — so the website only offers GreenSplit triggers and actions to someone whose
GreenSplit can fire them. The PUTs and DELETEs go out one at a time in the order asked, so a PUT still in flight can
never land after a Disconnect. Quitting the app is not turning GreenSplit off and tells LBCBot nothing.

**LBCBot → GreenSplit** — a trigger's `greensplitAction` arrives on the same `/topic/deviceControl/{userId}` as the OBS
actions, with `target: "greensplit"` (OBS commands have no target, and a missing target still means OBS —
`src/main/devicecontrol.js`). Executed over the LiveSplit Server Adapter, one `command\r\n` line at a time:

| Action | LiveSplit command |
|---|---|
| `START_TIMER` / `SPLIT` / `START_OR_SPLIT` | `starttimer` / `split` / `startorsplit` |
| `UNDO_SPLIT` / `SKIP_SPLIT` | `unsplit` / `skipsplit` |
| `PAUSE` / `RESUME` | `pause` / `resume` |
| `TOGGLE_PAUSE` | `getcurrenttimerphase`, then `pause` if Running, `resume` if Paused, nothing otherwise |
| `RESET` | `reset` |
| `SET_COMPARISON` `{comparison}` | `setcomparison <comparison>` (a name with a line break is refused) |
| `NEXT_COMPARISON` / `PREVIOUS_COMPARISON` | the next / previous name in the run's comparisons, wrapping, then `setcomparison` |

Like the OBS actions, the action is an opaque JSON string the server never parses: unknown types are logged and
ignored. A command fired by a `GREENSPLIT_*` trigger is ignored outright — a split that fires a trigger that splits
would run the timer away. A comparison name is trimmed, and one still empty (saved mid-typing) sends nothing.

The adapter answers nothing to an action that works but an `[Error]: …` line to one that fails (an unknown
comparison, say), and it answers strictly in order. So every action goes out with `getcurrenttimerphase` straight
after it: an error before the phase is that action's, and the phase means it is done — exact, with no timing guess. A
getter takes only an answer it recognises (a phase is `NotRunning|Running|Paused|Ended`); an error nobody is waiting
for is logged as late, never against the next command. Disconnecting (or GreenSplit closing) drops any command still
waiting or queued, and a connect still in flight, so nothing reaches the timer after GreenSplit is off.

## Security model

- Each account's credential, the OBS password and the GreenSplit access token are encrypted with Electron's **`safeStorage`** (OS
  keychain). Not `keytar` — that is an unmaintained native module needing a rebuild per Electron version, for no extra
  protection. A settings update from the renderer cannot write any of them.
- **The GreenSplit token only goes to this computer or the local network**: localhost, `127.0.0.0/8`, `::1`, the
  private and link-local ranges (`10/8`, `172.16/12`, `192.168/16`, `169.254/16`, `fc00::/7`, `fe80::/10`) and `.local`
  names. The host is checked when a Connection URL is pasted and again every time the connection URL is built, so an
  address that reached settings any other way (a hand-edited file) is refused with "Can't use that address", and the
  LiveSplit adapter (same host) is refused with it. The renderer cannot write the saved address or the on/off flag at
  all; only a pasted, checked URL changes it. The checks are by host *name*: a `.local` name is trusted to resolve on
  the local network.
- `contextIsolation: true`, `nodeIntegration: false`, and the renderer's entire capability is the verb list in
  `src/preload/index.js`. It holds no credential, makes no API calls and never touches OBS or GreenSplit; a pasted
  Connection URL goes in once and its token never comes back out.
- The renderer sets a strict CSP and builds all DOM with `textContent`; overlay and account names are user data.
- **Several accounts** (up to 5, as on the website): one credential each, one in use. The pane and the dashboard
  windows' account menu name accounts by an id of this app's own, random, never derived from the credential, and get
  names only; a switch drops the old account's token and command subscription and reloads every dashboard window.
  The single credential of a version before the list is moved into it as it is, still encrypted: nobody connects again.
- **Removing an account revokes its credential** (`DELETE /api/users/credentials/{id}`, found by the secret's
  12-character prefix the API lists) and forgets it here. If LBCBot can't be reached it is still forgotten here, and
  the log says to revoke it under Connected apps on the website. Signing in again to an account already listed
  revokes the credential it replaces.

## Develop

```bash
npm install
npm start          # launches the app (needs a display)
npm run dist       # build installers for the current platform
```

Three environment traps, all of which look like the app is broken (or worse) when it is not:

- **Do not launch from a VS Code integrated terminal.** VS Code exports `ELECTRON_RUN_AS_NODE=1`, which makes
  Electron start as plain Node — `require('electron')` then returns a path string instead of the API and the app
  dies on `Cannot read properties of undefined (reading 'whenReady')`. Use a normal terminal, or
  `env -u ELECTRON_RUN_AS_NODE npm start`.
- **Running from source beside an installed copy raises a macOS keychain prompt** — a different Electron binary asking
  for the installed app's "LBCBot Safe Storage" item. Give the source run its own name and data folder:
  `LBCBOT_DEV_APP_NAME="LBCBot Dev" LBCBOT_DEV_USER_DATA=/tmp/lbcbot-dev npm start` (both ignored when packaged).
- **Electron is on the 45 line** (macOS 27 dev machine). Chromium dropped old macOS releases, so raise it only after checking the minimum macOS it supports.

## Dashboards in their own windows

The **Dashboards** section of the app window lists your dashboards and opens any of them in its own frameless
window. They share one signed-in session, remember their size and position per dashboard, and reopen on the
next launch if they were still open when you quit.

This is also the only place the **Twitch Backstage** widget can do its real job. Twitch serves
`X-Frame-Options: SAMEORIGIN`, so no web page can ever iframe it; here it renders in a `<webview>`, which is a
separate browsing context the header does not apply to. That matters for the two things Twitch exposes **no
API** for:

- **Start Sharing Chat** (Shared Chat has one read-only Helix endpoint and no way to start a session).
- **Raid Now** — `POST /helix/raids` starts the 90-second countdown and there is no parameter or endpoint to
  skip it. Pressing Raid Now in the embedded backstage is the only way to raid immediately.

The Twitch cards need Twitch's own website sign-in, once per install. The credential that connects this app to
LBCBot is not a Twitch web session and cannot stand in for one. Until that sign-in happens, each card keeps a signed-out
Twitch page loaded out of sight, and those pages ask for a passkey by themselves as soon as they load. Left alone, that
locks the dashboard behind a Windows dialog, so passkeys are switched off on twitch.tv in this app (`src/main/twitchPasskeys.js`).
**Sign in to Twitch with a password here; passkeys do not work.**

Some actions need a person to confirm it's them: approving a device, connecting a platform, the donation PayPal, roles,
deleting the account. This app can't, because the API refuses an app's credential for them outright (`Sessions.Recent`).
So the website's "Confirm it's you" box offers **Open in browser**, a link to the same page marked `#open-in-browser`,
which `windowOpenPolicy` hands to the system browser (`sites.browserTarget`). The person finishes the action there.

## Releasing, and how an installed copy updates itself

Two steps, in this order (DP-1, 12-13): the tag, then the Mac script on Chris's Mac.

```bash
git tag v1.3.27 <full-sha> && git push origin v1.3.27   # Windows, then Linux, on GitHub's runners
tools/release-mac.sh v1.3.27                            # once that run is green: the Mac's two dmgs
```

The tag's run (`release-windows.yml`, "Release (Windows, Linux)") builds Windows, publishes it and makes the GitHub release, then
builds the Linux AppImage and publishes that. `tools/release-mac.sh` builds both Mac dmgs from the tag in a throwaway worktree,
checks them, uploads them with `latest-mac.yml` to the tag's GitHub release, and starts `publish-mac.yml`: a small Linux job that
checks each file's sha512, publishes to R2 `mac/`, and removes the Mac files from the GitHub release. The R2 keys never leave
GitHub. No runner on the Mac while the repo is public: one would run anyone's pull request there. `--r2-test` dry-runs the publish
first; `--publish-only` starts the job again for files already uploaded.

**The tag is the version.** The workflow writes `${TAG#v}` into `package.json` before building, so the version
compiled into the app always matches the release it came from. This is not tidiness — it is the thing that makes
updates work, and getting it wrong is silent. v1.0.1 was tagged without bumping `package.json`, so it shipped an
app that still called itself 1.0.0; every installed copy compared 1.0.0 to 1.0.0, decided it was current, and the
release reached nobody while the release page looked perfectly healthy.

**The tag must start with `v`.** The workflow only fires on `v*` tags, so `1.0.9` and `1.0.10` (pushed without the
`v`) built nothing in CI — they were built and uploaded from the Mac by hand. Use `v1.0.11`, never `1.0.11`.

**Release from CI, not from the Mac.** `npm run dist:win` works on macOS, but electron-builder can only produce the
NSIS uninstaller there through a workaround (it extracts it from the installer rather than running it), and the
uninstaller is the one piece that runs on the *next* update — an update first runs the installed version's
uninstaller. The Windows runner builds it natively. A Windows run takes about two minutes, billed at 2x.

**Three files make a release, not one.** `electron-builder` writes `latest.yml` beside the installer, and that
file — version, filename, sha512 — is the only thing an installed copy reads to discover a new version exists.
The `.blockmap` lets the updater fetch just the changed chunks. Publishing only the `.exe` produces releases that
are invisible to everyone who already has the app.

**Where they go: Cloudflare R2, served at https://download.lbcbot.com** (since v1.3.24; the source is private).
`tools/r2-feed.js` runs after the build, with the bucket's token from the repo's Actions secrets:

| Key | What | Cache-Control |
|---|---|---|
| `win/<version>/LBCBot-Setup.exe` + `.blockmap` | that version, never replaced (a re-run of a finished tag leaves it; a half-uploaded one is refused: tag a new version) | `public, max-age=31536000, immutable` |
| `win/LBCBot-Setup.exe` | the website's download button | `no-cache` |
| `win/latest.yml` | the feed (`FEED_URL` in `src/main/updater.js`), naming `<version>/LBCBot-Setup.exe` | `no-cache` |

Linux and the Mac use the same layout under `linux/` and `mac/`:

| Key | What |
|---|---|
| `linux/<version>/LBCBot.AppImage`, `linux/LBCBot.AppImage`, `linux/latest-linux.yml` | x64 AppImage (static runtime: no libfuse2 needed); its blockmap is inside it |
| `mac/<version>/LBCBot-{arm64,x64}.dmg` + `.blockmap`, `mac/LBCBot-arm64.dmg`, `mac/LBCBot-x64.dmg`, `mac/latest-mac.yml` | two dmgs, ad-hoc signed; the app links its own arch |

Each feed goes up **last**, after every file it names is checked as served (sha512 and size), so a feed never
points at a missing file. Then a prune keeps the newest five version folders by semver (never the newest). Until
CS-4 of the close-source plan the tag also publishes a GitHub release, for copies older than 1.3.24.

**A dry run:** Actions → Release (Windows, Linux) → Run workflow on a branch, version `x.y.z` (above 1.3.12), `r2_test` on. It
publishes under `test/<run>-<attempt>/win/` and then `.../linux/`, checks each as served, prunes fake versions, then deletes that
folder. `update_e2e` on also builds a Linux A and B against a local feed and runs `tools/update-e2e-linux.js` under xvfb. A hand run never
publishes live, even one started on a tag. Every build, a tag's included, is installed silently on the runner and started
before anything is published.

**What ships:** `tools/pack-minify.js` (electron-builder's `beforePack`) writes every `src/` file to `.pack/src/`, each
`.js` minified by esbuild with no comments, and that is what's packed; no source maps, nothing from `tools/` or
`test/`. The fuses: RunAsNode, `NODE_OPTIONS` and the inspect flags off; embedded asar integrity and only-load-from-asar
on. `node tools/pack-verify.js dist/win-unpacked` checks both, and the workflow runs it on every build. To run a
hidden check on the packed code: `npx electron-builder --mac --dir`, then `VTUBER_APP=dist/mac-arm64/LBCBot.app/Contents/Resources/app.asar`.

An installed app checks on launch and every six hours, downloads in the background, and then **waits**: the
Settings pane offers a Restart button, and otherwise the update installs the next time the app **opens**, before its
window (a small "Updating LBCBot" window, the installer, then the new version; one attempt per version, see
`src/main/updateLaunch.js`). Nothing restarts itself — this app is open while someone is live — and nothing installs
while it closes: closing is when people shut down, and a shutdown that kills the installer half way deletes the app
(Chris's PC, 2026-12-13, UPD-1).

**Linux** works the same way, with one difference: electron-updater's own AppImage install deletes the running file
and then moves the download over it, which a kill in between leaves with no app. So `src/main/appImageInstall.js` copies
the download beside the AppImage under a hidden name, checks its sha512, syncs it, and renames it over the AppImage in one
step; the old file stays whole until then. A copy not run from a writable AppImage says it can't update itself.

**The Mac only tells.** Squirrel.Mac refuses to update an app that is not signed with a Developer ID, so the Mac app reads
`mac/latest-mac.yml` and, when a newer version is out, says so in the Settings pane with a Download button that opens its own
dmg in the browser. It never downloads or installs anything. First run on a Mac: macOS refuses the ad-hoc signed app from a
download ("cannot be opened"/"not verified"); right-click → Open, or System Settings → Privacy & Security → Open Anyway.

> Anyone running a build from **before** v1.0.2 has no updater in it at all and has to download the installer
> once by hand. Self-updating starts from the version after that.

## Known gaps

- **Never run against real OBS.** Module loading, the action vocabulary (every type verified against a stubbed
  obs-websocket client), the not-found path and the revert-timer behaviour are all checked; nothing else is.
- **GreenSplit was never run inside the Electron app.** The bridge was driven from plain Node against a real
  GreenSplit 0.3.4 (headless Linux build): every action, every forwarded event type, the wrong-token, closed-app and
  adapter-off states. The card was checked in a browser with a stubbed bridge. Windows and macOS builds of GreenSplit
  were not tried.
- **GreenSplit: real time only.** Game time, subsplit sections and the `run_saved` / `attempt_committed` bookkeeping
  are not forwarded; `totalSplits` counts every segment, subsplits included.
- **GreenSplit: a wrong token leaves one socket open** until GreenSplit quits — GreenSplit never answers its close.
  Not retried, so it is one per attempt.
- **GreenSplit's LiveSplit adapter has no authentication** (GreenSplit's design): anything on the machine — or the
  network, with "Allow other devices" on — can drive the timer, with or without this app.
- **No tray mode** — the notification-area icon (Sound, above) only switches presets: closing the window quits, so the bridge stops. Fine for "launch it when you stream", wrong for
  "always on".
- **No audio deck yet.** Browser-based song playback still lives in the website's `/song-queue` tab
  (`BrowserPlayer.js`), and TTS still plays inside the overlay browser source. Owning audio properly is the obvious
  next feature and the main reason to want this app running anyway.
- **No global hotkeys.**
- **No installer distribution yet.** `npm run dist` builds locally, but nothing is signed, notarized or
  published, so there is no download link on the website. macOS will gatekeeper an unsigned `.dmg`.
- **Endpoints are fixed.** A packaged build always uses `https://lbcbot.com` and `https://api.lbcbot.com` (`src/main/sites.js`); there is no setting, and any `apiUrl`/`siteUrl` in an old `settings.json` is ignored and dropped. From source (`npm start`), `LBCBOT_SITE_URL` / `LBCBOT_API_URL` override them for local development.
