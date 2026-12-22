# Pasting images into terminal tabs

In a local terminal, Claude Code and Codex take an image as part of a prompt:
paste a screenshot, or paste or drag an image file's path, and the prompt shows
`[Image #1]`. A web terminal tab could not do this. Its agent runs on another
machine, which cannot read the browser's clipboard, and xterm.js pastes text
only, so pasting a screenshot did nothing.

Now it can. **Paste an image into a terminal tab (Ctrl+V or Cmd+V), or drop
image files onto it.** The image is saved on the machine that runs the tab,
and the saved file's path is pasted into the terminal. The agent then attaches
the image exactly as it does in a local terminal.

Branch `apas/terminal-image-paste`. Nothing here has been deployed.

## What a person sees

- **Paste a screenshot** or an image copied from a page: "Image attached"
  shows in the terminal's top right corner, and the prompt gains
  `[Image #N]`. Claude Code and Codex show the attachment the way they do
  locally.
- **An upload that takes more than a second covers the terminal.** The
  terminal dims, still visible, and a card in the middle shows "Sending
  image… 45%" with a progress bar, then "Saving on the tab's machine…",
  "Wait for the image before pressing Enter." and a **Cancel** button. Keys
  still reach the terminal, so Esc and Ctrl+C still reach the agent; text
  typed and sent now would reach the agent before the image's path, which is
  why the card asks to wait. A quick paste never shows the cover.
- **Cancel** stops the image and any waiting behind it: "Cancelled. Nothing
  was pasted." While the image is still uploading, the only way to stop it is
  to close the page's connection, so the page reconnects (a second or two,
  every tab of the page). Once it has all been sent, the connection is kept,
  and nothing is pasted though the machine may already have saved it.
- **An upload still going after 15 seconds is cancelled the same way**, with
  "The image is too large to send over this connection in time. Nothing was
  pasted. Try a smaller image or a faster connection." The page's own
  connection check closes a connection that has heard nothing for 30
  seconds, and the server's answers to it queue behind an upload, so a longer
  upload would be cut off there anyway, with no explanation. That check is
  unchanged.
- **Drop one or more image files** on the terminal: "Drop an image to attach
  it to the prompt" while dragging. Each image is sent in turn, and their
  paths are pasted one after another, separated by a space ("2 images
  attached").
- **An image pasted while another is being sent waits its turn** ("Sending
  image… (1 more waiting)"). The first image that is not saved drops the ones
  waiting behind it, with its reason.
- **A paste that carries text is unchanged.** A spreadsheet or a document
  copies its cells both as text and as a picture of them. The text wins, as
  before. Only a paste with no text sends an image.
- **When nothing is pasted, the tab says why.** The reason covers the
  terminal in red until a key pressed in that tab or a click dismisses it (a
  modifier alone does not, nor a key typed in another tab), and nothing is
  pasted:
  - "Only PNG, JPEG, GIF and WebP images can be pasted into a terminal tab."
  - "The pasted image is larger than 10 MB."
  - "This tab's agent is not running. Reboot it, then paste the image again."
  - "<host> runs an older APAS that cannot take pasted images. Reboot <host>
    to update it."
  - "This server cannot take pasted images yet. Nothing was sent."
  - "The image was saved on the tab's machine, but this tab cannot take
    input now, so nothing was pasted." The tab stopped taking input while the
    image was on its way; its own reason follows.
  - "Only images can be dropped into a terminal tab." (a dropped file that is
    not an image; the browser no longer opens it in place of the app)
  - A tab that cannot take input (its machine is not running the project, or
    the viewer may not use it) shows that tab's own reason.
  - "The image was sent, but its machine did not confirm saving it. Nothing
    was pasted; paste it again if you still want it." There was no answer
    within 30 seconds of the upload finishing (the server answers within 20
    seconds of receiving it), or the connection dropped. **An image is never
    sent again automatically.**
  - The 15-second upload limit above.
- The path appears in the prompt only until the agent turns it into
  `[Image #N]`. An agent or TUI that does not treat a pasted path as an image
  (OpenCode, OMP, a shell) simply shows the path. The agent can then read
  the file itself.

## How it works

```
browser                        apas-server                     tab's machine (CLI)
  paste/drop image
  paste_terminal_image ───────► validate, authorize ──────────► save to a private file
  (base64, request_id)          forward to the tab's            (/var/tmp/apas-pasted-images-<uid>/…)
                                owning instance only
  terminal_image_paste_receipt ◄── forward receipt to ◄───────── TerminalImagePasteReceipt
  (outcome, paste_text)            the sending connection        (saved + paste_text | refused)
  xterm.paste(paste_text)
  ───── terminal_input (bracketed paste when the TUI enabled it) ─────► PTY ─► Claude Code: [Image #1]
```

Why a path and not the image bytes in the PTY: neither Claude Code nor Codex
reads image data from a terminal stream. Both read the **system clipboard**
(which the remote machine does not share with the browser) or a **pasted
path to an image file**. The path is what both accept everywhere, and it was
checked against the real TUIs before building on it:

- Claude Code 2.1.353 turns a bracketed-pasted image path into
  `[Image #N]`, including a backslash-escaped path with spaces.
- Codex 0.179.0 does the same for plain and escaped paths.
- Two paths pasted back to back, or separated by a space, become
  `[Image #1] [Image #2]` in both.

The path is pasted through xterm's own `paste()`, so it is wrapped in
bracketed-paste markers exactly when the TUI turned bracketed paste on, as a
person's paste would be. Nothing is typed blind into the PTY.

### Wire (`crates/shared/src/messages.rs`, `crates/shared/src/terminal_image.rs`)

| Direction | Message | Fields |
| --- | --- | --- |
| web → server | `paste_terminal_image` | `session_id`, `pane_id`, `request_id`, `mime_type`, `data_b64` |
| server → CLI | `paste_terminal_image` | the same; scope `Pane(pane_id)`, so only the tab's owning instance receives it |
| CLI → server | `terminal_image_paste_receipt` | `session_id`, `pane_id`, `request_id`, `outcome`, `path?`, `paste_text?`, `reason?` |
| server → web | `terminal_image_paste_receipt` | `session_id`, `pane_id`, `request_id`, `outcome`, `paste_text?`, `reason?` |

`outcome` is `saved`, `refused` or `uncertain`. `path` stays between the CLI
and the server; the browser gets only the text to paste.

**Capability `terminal_image_paste_v1`**, negotiated separately by viewers (in
`authenticate`, echoed in `authenticated.negotiated_capabilities`) and by
CLIs (`cli_capabilities()`). The server sends a receipt only to a viewer
that negotiated it, and forwards an image only to a CLI that advertises it.

**Limits** (one place, `terminal_image.rs`): 10 MiB of image, which is about
14 MiB of base64 and fits axum's default 16 MiB WebSocket frame. Formats are
PNG, JPEG, GIF and WebP, the ones Claude Code and Codex attach. **The bytes
decide the format** (by signature); the browser's MIME type only has to name
a supported one, and `image/jpg` is accepted. A request id is at most 128
characters of `[A-Za-z0-9-_.:]`.

### Server (`crates/server/src/session/terminal_image.rs`, `routes/ws_web.rs`, `routes/ws_cli.rs`)

`handle_terminal_image_paste` refuses a viewer that did not negotiate the
capability or sends a bad request id. It then answers each request exactly
once, to the requesting connection only. It checks, in order:

1. the session resolves and is not being deleted;
2. the base64 length and decoding, then `check_terminal_image`;
3. the tab exists, is a terminal tab and is not a retired provider's
   (read-only) tab;
4. the tab's machine runs the project (`not_running_message`), and the
   requester may use that machine (`instance_access_refusal`), as typed input
   requires;
5. the tab's CLI advertises `terminal_image_paste_v1`.

The image is then forwarded to the tab's owning instance, under the same lock
that recheck ownership. A waiter keyed by `(session, pane, request_id)` holds
the answer, and only the CLI the image was sent to can settle it. No answer
in 20 seconds is `uncertain`. A CLI that disconnects settles its waiters as
`uncertain`. A second request with an id already waiting is refused.

### CLI (`crates/client-cli/src/terminal_image_store.rs`, `mode/dual_pane.rs`)

The tab's machine saves the image only if the tab is listed in this
instance's terminal panes and its agent is running (or briefly disconnected,
as during a pane-host adoption). It decodes the image and checks it again
with the same shared function, then writes:

```
/var/tmp/apas-pasted-images-<uid>/<session-id>/pane-<id>/paste-<UTC timestamp>-<8 random hex>.<png|jpg|gif|webp>
```

- Host-local `/var/tmp`, not the NFS home and not the project directory, so
  an image never shows in `git status` and is never committed by an agent.
  It survives a reboot of the daemon and of the pane host, which a path
  under `XDG_RUNTIME_DIR` would not always.
- Every directory is `0700` and every file `0600`, created with
  `create_new`. A symlinked or foreign-owned directory is refused, never
  followed. Session and tab components are sanitized.
- Each tab keeps its newest 50 images, none older than 7 days. Pruning runs
  at each save.
- The save runs on a blocking thread, off the project's runtime.

`paste_text` is the path with every character outside
`[A-Za-z0-9/._-+,@%:=]` backslash-escaped. The generated names never need
escaping, but a `/var/tmp` or uid that did would still paste as one word.

Remote-only mode has no terminal tabs and refuses with that reason.

### Web (`packages/web/src/lib/terminalImagePaste.ts`, `lib/store.ts`, `components/tabs/TerminalPane.tsx`)

- `terminalImagePaste.ts` holds the pure parts: which formats, which files a
  paste or drop carries, whether a paste is images only, base64 reading,
  request ids, the status texts, and the waiters. As with terminal frames
  in `terminalBus.ts`, waiters live outside zustand: each answer is wanted by
  one waiting paste, never rendered from the store.
- The store negotiates the capability and adds `pasteTerminalImage(paneId,
  file, { onProgress, signal })`. It refuses before reading an unsupported or
  oversized file, while disconnected, without a session, against a server
  that did not negotiate, or for a retired provider's tab. It sends the frame
  only if the session is still the one the image was pasted into, and
  resolves once. A dropped connection settles every waiting paste as
  unconfirmed, and nothing is resent.
- **Upload progress** (`watchTerminalImageUpload`). A WebSocket says only how
  many bytes it still holds to send (`bufferedAmount`), in order. The frame's
  remaining bytes are what is held less the image frames queued behind it,
  capped at the frame's size. Read every 250 ms. When none remain, progress is
  1 and the 30-second wait for the answer starts; it used to start at the
  send, so a slow upload used up the wait. After 15 seconds
  (`TERMINAL_IMAGE_UPLOAD_LIMIT_MS`) the paste settles as too slow and the
  store closes **that** connection, never a newer one.
- **Cancel** is an `AbortSignal`. Before the send, nothing is sent; during
  the upload the store closes the connection that carries it; after it, the
  paste settles as `cancelled` and a late answer is ignored.
  `cancelTerminalImagePaste` says which of these happened.
- `TerminalPane` listens on the terminal's container. It catches `paste` in
  the capture phase, before xterm's own listener on its textarea, and only
  when the paste carries images and no text. It also handles `dragover`,
  `dragleave` and `drop`. Images go one at a time through a queue, in the
  order they arrived; the first that is not saved empties the queue. A saved
  image's text goes through `term.paste()`.
- `TerminalImageCover` is the upload and failure cover, and
  `TerminalImageStatus` the corner box for "Image attached", "Cancelled" and
  the drop hint. Both take their colours from the terminal's palette for the
  current theme (`terminalThemeFor`): its background and text, with its blue,
  green, red or grey for the border, dot and bar. The backdrop dims with
  `bg-black/40`, as the app's dialogs do. The sentence is `role="status"`,
  `aria-live="polite"`; the bar is `aria-hidden`. A tab that goes away
  mid-upload leaves the upload to finish rather than close the page's
  connection.

## Rollout and rollback

Deploy **server, then web, then CLI**, as usual. Each part is inert without
the others:

- A new server with an older web sends nothing new. With an older CLI, it
  refuses a paste with "<host> runs an older APAS that cannot take pasted
  images. Reboot <host> to update it."
- A new web against an older server negotiates nothing and says "This server
  cannot take pasted images yet. Nothing was sent." Text paste is unchanged.
- A machine gains the feature when its daemon is rebooted to update from the
  Machines page. A running agent does not need a reboot: the image is saved
  by the CLI, not by the agent.

nginx needs no change: the feature rides the existing `/ws/web` and `/ws/cli`
WebSockets.

To roll back, roll back in reverse. Saved images stay in
`/var/tmp/apas-pasted-images-<uid>` until removed by hand or by the system's
`/var/tmp` cleaner. They are the user's pasted screenshots: delete them rather
than leaving them, if the feature is withdrawn.

## Tests

| Where | What | Count |
| --- | --- | --- |
| `crates/shared/src/terminal_image.rs` | formats, sniffing, MIME types, limits, request ids, shell escaping | 11 |
| `crates/shared/src/messages.rs` | the new `ServerToCli` variant's scope (pinned table) | 1 row |
| `crates/server/src/session/terminal_image.rs` | what a paste is aimed at, forwarding only to the tab's own instance and taking back only its receipt, one waiter per request id, never to a retired or structured tab, a disconnecting instance leaves its pastes unconfirmed, abandoned waiters dropped | 6 |
| `crates/server/src/routes/ws_web.rs` (`project_instance_tests`) | through the handler with two machines: reaches only the machine that runs the tab, a mislabelled image forwarded as what it is, each refusal with its reason (unlisted, structured tab, unreadable data, unsupported, invalid request id), gating on the viewer's and the instance's capability, an unanswered paste is unconfirmed | 5 |
| `crates/client-cli/src/terminal_image_store.rs` | owner-only files under the tab's folder, paste text, extension from the bytes, two pastes in one second, refusals that write nothing, path escape, symlinked folder, tightening an open folder, never writing through an existing file, pruning by age and by count, the default root | 12 |
| `crates/client-cli/src/mode/dual_pane.rs` (`terminal_image_paste_tests`) | a real PTY: saved with its path to paste, an exited agent refused with nothing written, another project or not an image refused, the capability advertised | 4 |
| `packages/web/src/lib/terminalImagePaste.test.ts` | the pure module and its waiters; upload progress, the wait counted from the upload's end, frames queued before and behind, the 15-second limit, stopping on an answer or a drop, cancelling | 24 |
| `packages/web/src/lib/store.terminalImagePaste.test.ts` | the frame sent, every refusal before sending, receipt, dropped connection, the capability; progress to 1, the 15-second limit closing only its own connection, cancelling before, during and after the upload | 14 |
| `packages/web/src/components/tabs/TerminalPane.imagePaste.test.tsx` | paste and drop in the component, text paste untouched, status texts, the queue and its emptying, disabled tab, no capability; no cover for a quick paste, the cover's progress and theme colours, Cancel, a failure kept until a key in that tab dismisses it | 15 |

Run them:

```bash
cargo test -p shared terminal_image
cargo test -p apas-server -- terminal_image paste
cargo test -p apas terminal_image
cd packages/web && npx vitest run src/lib/terminalImagePaste.test.ts \
  src/lib/store.terminalImagePaste.test.ts src/components/tabs/TerminalPane.imagePaste.test.tsx
```

On Node 25 or later, a web test that imports the store fails with
"Cannot read properties of undefined (reading 'getItem')". Node's own
`localStorage` hides jsdom's. This affects every store test, not only these.
Run vitest with `NODE_OPTIONS=--no-experimental-webstorage`.

## Smoke test

`scripts/smoke/terminal-image-paste/run.sh` runs the whole path on one
machine, isolated from everything real:

- its own `apas-server` on a free loopback port, with its own SQLite file and
  a self-signup test account (`smoke@example.test`, random password);
- its own APAS daemon under a throwaway `HOME`, `XDG_*` and `PATH`, which
  cannot see your `~/.config/apas`, your daemon, your projects, or any
  installed `claude`/`codex`;
- a Claude terminal tab that runs `fake-agent.py` in place of Claude Code.
  The stand-in turns on bracketed paste and, like Claude Code, shows
  `[Image #N]` for a pasted image path, adding the SHA-256 and mode of the
  file it read;
- `client.mjs`, which does what the browser does over the WebSocket.

```bash
cd <repository>
scripts/smoke/terminal-image-paste/run.sh                 # builds, runs, cleans up
KEEP=1 scripts/smoke/terminal-image-paste/run.sh          # keep logs and files
SKIP_BUILD=1 scripts/smoke/terminal-image-paste/run.sh    # reuse target/debug
```

It needs `cargo`, Node 22 or later, `python3` and `curl`. With tmux
installed, the tab runs under a pane host as in production. It checks:

1. the server negotiates `terminal_image_paste_v1`;
2. the daemon reports the project, the project opens, a Claude terminal tab
   starts and shows the stand-in's prompt;
3. refusals: bytes that are not an image, a tab that does not exist, an
   invalid request id;
4. a PNG is saved; the file holds the same bytes, is `0600` in a `0700`
   directory; the path pasted as xterm would paste it makes the agent show
   `[Image #1]` with the same SHA-256;
5. a JPEG sent as `image/jpg` is saved as `.jpg` and attached as
   `[Image #2]`;
6. a PNG labelled `image/webp` is saved as `.png` (the bytes decide);
7. the project closes, and its tab's agent and pane host stop with it.

It prints `PASS: terminal image paste smoke test` and exits 0, or names each
failed check and keeps its work directory (`server.log`,
`home/run/apas/daemon.log`, `client.log`). It stops only what it started:
its server, its daemon (by the pid it recorded, checked against its `HOME`)
and the tmux server named for its project, where a pane host would otherwise
outlive the daemon for its 10-minute grace. It removes the images it saved.

### By hand, in a browser, with a real agent

1. Run the server and web from this branch locally (`cargo run -p
   apas-server`, then `npm run dev` in `packages/web`), and a CLI from this
   branch (`cargo build -p apas`, then `target/debug/apas register` in a
   project, with a config whose `[remote] server` is the local server).
2. Open the project, add a Claude Code or Codex terminal tab.
3. Take a screenshot to the clipboard and press Ctrl+V (Cmd+V) in the
   terminal. Expect "Sending image…", "Image attached", and `[Image #1]` in
   the prompt. Ask the agent what the image shows.
4. Drop two image files on the terminal: `[Image #2] [Image #3]`.
5. Copy cells from a spreadsheet and paste: text, as before.
6. Paste an SVG or a file over 10 MB: the refusal, and nothing pasted.

## Verification record

On **2026-12-22**, for upload progress, the 15-second limit, the cover and
Cancel (web only; server, CLI and protocol unchanged):

- Web: 146 files and 1,804 tests (with
  `NODE_OPTIONS=--no-experimental-webstorage`), typecheck, lint (0 errors;
  the 3 older warnings in other files).
- Smoke test: passed (`SKIP_BUILD=1`; it drives the WebSocket directly, so it
  covers the unchanged path, not the new browser behaviour).
- A relay limiting uploads to 1 Mbit/s, on the same host as the sender: a
  10 MB WebSocket frame left the sender in 24 s, where 1 Mbit/s takes about
  80. The operating system's socket buffers took several MB at once; see
  the first limit below.

On **2026-12-21**, on branch `apas/terminal-image-paste`, on zoo-005:

- `cargo test`: shared 127 + 5 + 1; server 608 (one earlier full run hung in
  a `routes::mobile_*` test under load, which passed alone in 3 s and in the
  next full run); CLI 702 of 704, the 2 failures outside this change and
  unchanged from master: `host_storage::…owner_private_directory…` fails in
  this sandbox's temp directory every time, and
  `transcript::…omp_equal_length_branch…` passes alone.
- Web: 146 files and 1,785 tests (with
  `NODE_OPTIONS=--no-experimental-webstorage` on Node 26), typecheck, lint
  (0 errors; 3 older warnings in other files) and the production build.
- Protocol: regenerated schemas and types, 88 tests, the extension's 149
  node tests, and typecheck.
- Smoke test: 17 of 17 checks, 49 s from a fresh build, nothing left
  running or saved afterwards. The tab ran under a pane host in tmux, as in
  production.
- Real TUIs in tmux, outside APAS: Claude Code 2.1.353 and Codex 0.179.0
  attached pasted image paths as `[Image #N]`, also two in a row and with
  escaped spaces.

Not run: the macOS type check (`scripts/macos-check/check.sh`; the
`aarch64-apple-darwin` target is not installed here), the static musl CLI
build, the native app, and any browser.

## Not done, and known limits

- **Progress runs ahead of the network.** A page can see only the bytes its
  WebSocket still holds; the operating system's socket buffers take up to a
  few MB more. So the last of a large image can read "Saving on the tab's
  machine…" while it is still on its way, and the 15-second limit measures
  the hand-over to the operating system, not the arrival. On a very slow
  connection the true upload can run past 15 seconds; past 30, the page's
  connection check can still cut it off.
- **Stopping an upload closes the page's connection** (Cancel during the
  upload, and the 15-second limit), because a WebSocket cannot take back one
  frame. Every tab of the page reconnects. A browser may finish sending the
  image before it closes: the image can then be saved on the machine, and it
  is never pasted. Neither was observed in a browser: which browsers stop
  mid-frame is not known.
- **Seen in a browser only in part.** The owner pasted into a real tab
  through the isolated demo on 2026-12-21, and looked at the status box and
  the cover while they were designed. The 15-second limit and Cancel on a
  slow link were not observed, nor Safari. The real Claude Code and Codex
  checks used tmux, not APAS.
- **The phone has no way to attach an image.** The paste and drop handlers
  work wherever the browser fires those events. The mobile-browser screen and
  the native app have no "Attach image" button. That would be the natural next
  step, and it would reuse `pasteTerminalImage` unchanged.
- **The conversation view's composer does not take images.** It sends text
  into the PTY; an image would have to be pasted in the terminal view.
- **OpenCode, OMP and Antigravity** were not checked. They receive the path as
  text, which their agents can read, but no `[Image #N]` was seen.
- **An image file copied in a file manager** (Finder's Copy, for example)
  usually also carries its file name as text, so pasting it pastes the name,
  by the text-wins rule. Drop the file instead, or copy the image itself
  (open it and copy, or take a screenshot to the clipboard).
- **10 MB** is the limit. A larger screenshot (a 5K display's full-screen
  PNG can exceed it) is refused with the reason and not resized.
- Saved images are not removed when a tab is closed or a project deleted.
  Pruning bounds them to 50 per tab and 7 days, and only runs when that tab
  saves another image.
