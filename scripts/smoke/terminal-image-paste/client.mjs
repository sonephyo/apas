// The browser's half of the image-paste smoke test.
//
// It does over the WebSocket what the web UI does: opens the project, adds a
// Claude terminal tab (the fake agent), sends images as
// `paste_terminal_image`, and pastes each answer's `paste_text` into the
// terminal the way xterm's `paste()` does when the TUI turned bracketed paste
// on. It checks every answer, the saved files on disk, and what the agent
// shows. Exits non-zero on the first failed check.
//
// Usage: node client.mjs <server-ws-url> <token-file> <project-id>
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";

const [serverUrl, tokenFile, projectId] = process.argv.slice(2);
if (!serverUrl || !tokenFile || !projectId) {
  console.error("usage: node client.mjs <server-ws-url> <token-file> <project-id>");
  process.exit(2);
}
const token = JSON.parse(readFileSync(tokenFile, "utf8")).token;

const CAPABILITIES = [
  "project_policy_v1",
  "pane_work_summary_v1",
  "cli_lifecycle_v1",
  "autonomous_jobs_v1",
  "autonomous_workers_v1",
  "project_instances_v1",
  "tab_autopilot_v1",
  "project_autopilot_prompts_v1",
  "project_open_state_v1",
  "terminal_image_paste_v1",
];

// A 1x1 PNG, a JPEG header with a body, and bytes that only claim a type.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
  "base64",
);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("smoke-test-jpeg-body"), Buffer.from([0xff, 0xd9])]);
const NOT_AN_IMAGE = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>");

let failures = 0;
function pass(what) {
  console.log(`  ok   ${what}`);
}
function fail(what, detail) {
  failures += 1;
  console.log(`  FAIL ${what}${detail ? `: ${detail}` : ""}`);
}
function check(condition, what, detail) {
  if (condition) pass(what);
  else fail(what, detail);
  return condition;
}

const ws = new WebSocket(serverUrl);
const frames = [];
const waiters = [];
let terminalText = "";

ws.onmessage = (event) => {
  const frame = JSON.parse(event.data);
  if (frame.type === "terminal_output" || frame.type === "terminal_snapshot") {
    if (frame.data_b64) terminalText += Buffer.from(frame.data_b64, "base64").toString("utf8");
  }
  frames.push(frame);
  for (const waiter of [...waiters]) {
    if (waiter.match(frame)) {
      waiters.splice(waiters.indexOf(waiter), 1);
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
    }
  }
};

function send(frame) {
  ws.send(JSON.stringify(frame));
}

/** The next frame matching `match`, including one already received after `since`. */
function waitFor(what, match, timeoutMs = 20_000, since = 0) {
  const earlier = frames.slice(since).find(match);
  if (earlier) return Promise.resolve(earlier);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.splice(waiters.findIndex((w) => w.timer === timer), 1);
      reject(new Error(`timed out waiting for ${what}`));
    }, timeoutMs);
    waiters.push({ match, resolve, timer });
  });
}

async function waitForTerminal(what, pattern, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = terminalText.match(pattern);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what} in the terminal; it shows:\n${terminalText.slice(-600)}`);
}

let requestCounter = 0;
async function pasteImage(sessionId, paneId, mimeType, bytes) {
  requestCounter += 1;
  const requestId = `smoke-${Date.now()}-${requestCounter}`;
  const since = frames.length;
  send({
    type: "paste_terminal_image",
    session_id: sessionId,
    pane_id: paneId,
    request_id: requestId,
    mime_type: mimeType,
    data_b64: bytes.toString("base64"),
  });
  return waitFor(
    `the receipt for ${requestId}`,
    (frame) => frame.type === "terminal_image_paste_receipt" && frame.request_id === requestId,
    30_000,
    since,
  );
}

/** What xterm's paste() sends when the TUI turned bracketed paste on. */
function xtermPaste(sessionId, paneId, text) {
  const data = `\x1b[200~${text}\x1b[201~`;
  send({
    type: "terminal_input",
    session_id: sessionId,
    pane_id: paneId,
    data_b64: Buffer.from(data, "utf8").toString("base64"),
  });
}

/** The saved path, from the shell-escaped text the receipt carries. */
function unescapePath(text) {
  return text.replace(/\\(.)/g, "$1");
}

async function main() {
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`cannot connect to ${serverUrl}`));
  });

  console.log("1. Sign in and negotiate image paste");
  send({
    type: "authenticate",
    token,
    capabilities: CAPABILITIES,
    client_kind: "web",
    app_version: "smoke-test",
    protocol_version: 1,
  });
  const authenticated = await waitFor("authenticated", (f) => f.type === "authenticated" || f.type === "auth_error");
  if (authenticated.type !== "authenticated") throw new Error(`sign-in refused: ${JSON.stringify(authenticated)}`);
  check(
    (authenticated.negotiated_capabilities ?? []).includes("terminal_image_paste_v1"),
    "the server negotiated terminal_image_paste_v1",
    JSON.stringify(authenticated.negotiated_capabilities),
  );

  console.log("2. Find this machine and open the project");
  let machineId;
  for (let attempt = 0; attempt < 30 && !machineId; attempt += 1) {
    const since = frames.length;
    send({ type: "list_machines" });
    const machines = await waitFor("machines", (f) => f.type === "machines", 10_000, since);
    for (const entry of machines.machines ?? []) {
      if ((entry.projects ?? []).some((project) => project.project_id === projectId || project.id === projectId)) {
        machineId = entry.machine.machine_id;
      }
    }
    if (!machineId) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!machineId) throw new Error("the daemon never reported the project");
  pass(`the daemon reports the project (machine ${machineId})`);
  send({ type: "start_machine_project_cli", machine_id: machineId, project_id: projectId, all_instances: true });

  let session;
  for (let attempt = 0; attempt < 60 && !session; attempt += 1) {
    const since = frames.length;
    send({ type: "list_sessions" });
    const sessions = await waitFor("sessions", (f) => f.type === "sessions", 10_000, since);
    session = (sessions.sessions ?? []).find((s) => (s.project_id ?? s.id) === projectId && s.cli_client_id);
    if (!session) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!session) throw new Error("the project never started");
  pass(`the project runs (session ${session.id})`);
  send({ type: "attach_session", session_id: session.id });
  await waitFor("session_attached", (f) => f.type === "session_attached" && f.session_id === session.id);

  console.log("3. Add a Claude terminal tab (the fake agent)");
  const before = frames.length;
  send({
    type: "add_pane",
    session_id: session.id,
    provider: "claude",
    mode: "interactive",
    kind: "terminal",
    machine_id: machineId,
    request_id: `smoke-add-${Date.now()}`,
  });
  const listed = await waitFor(
    "a terminal tab in the pane list",
    (f) => f.type === "pane_list" && f.session_id === session.id && (f.panes ?? []).some((p) => p.kind === "terminal"),
    60_000,
    before,
  );
  const paneId = Math.max(...listed.panes.filter((p) => p.kind === "terminal").map((p) => p.pane_id));
  send({ type: "terminal_attach", session_id: session.id, pane_id: paneId });
  await waitForTerminal("the fake agent's prompt", /fake-agent> /, 60_000);
  pass(`tab ${paneId} runs the fake agent`);

  console.log("4. Refusals: nothing is saved and nothing reaches the terminal");
  const unsupported = await pasteImage(session.id, paneId, "image/png", NOT_AN_IMAGE);
  check(
    unsupported.outcome === "refused"
      && unsupported.reason === "Only PNG, JPEG, GIF and WebP images can be pasted into a terminal tab."
      && !unsupported.paste_text,
    "bytes that are not an image are refused",
    JSON.stringify(unsupported),
  );
  const noTab = await pasteImage(session.id, 999, "image/png", PNG);
  check(
    noTab.outcome === "refused" && noTab.reason === "This tab is no longer available.",
    "a tab that does not exist is refused",
    JSON.stringify(noTab),
  );
  const badId = frames.length;
  send({
    type: "paste_terminal_image",
    session_id: session.id,
    pane_id: paneId,
    request_id: "not a valid id!",
    mime_type: "image/png",
    data_b64: PNG.toString("base64"),
  });
  const badIdError = await waitFor("an error", (f) => f.type === "error", 10_000, badId);
  check(/Invalid image paste request identifier/.test(badIdError.message ?? ""), "an invalid request id is refused", badIdError.message);

  console.log("5. Paste a PNG: saved on the tab's machine, attached by the agent");
  const png = await pasteImage(session.id, paneId, "image/png", PNG);
  if (!check(png.outcome === "saved" && typeof png.paste_text === "string", "the PNG is saved", JSON.stringify(png))) {
    throw new Error("cannot go on without a saved image");
  }
  const pngPath = unescapePath(png.paste_text);
  check(/\/paste-[^/]+\.png$/.test(pngPath), "the saved file is a .png", pngPath);
  check(readFileSync(pngPath).equals(PNG), "the saved bytes are the pasted bytes");
  check((statSync(pngPath).mode & 0o777) === 0o600, "the saved file is private (0600)", (statSync(pngPath).mode & 0o777).toString(8));
  check((statSync(dirname(pngPath)).mode & 0o777) === 0o700, "the tab's image directory is private (0700)");
  xtermPaste(session.id, paneId, png.paste_text);
  const pngDigest = createHash("sha256").update(PNG).digest("hex");
  const shown = await waitForTerminal("[Image #1]", /\[Image #1\] sha256=([0-9a-f]{64}) mode=(\S+)/);
  check(shown[1] === pngDigest, "the agent read the same PNG through the pasted path", shown[0]);

  console.log("6. Paste a JPEG sent as image/jpg");
  const jpeg = await pasteImage(session.id, paneId, "image/jpg", JPEG);
  check(jpeg.outcome === "saved" && /\.jpg$/.test(unescapePath(jpeg.paste_text ?? "")), "the JPEG is saved as .jpg", JSON.stringify(jpeg));
  if (jpeg.outcome === "saved") {
    xtermPaste(session.id, paneId, jpeg.paste_text);
    const shownJpeg = await waitForTerminal("[Image #2]", /\[Image #2\] sha256=([0-9a-f]{64})/);
    check(shownJpeg[1] === createHash("sha256").update(JPEG).digest("hex"), "the agent read the same JPEG");
  }

  console.log("7. The bytes claim the type, not the browser's label");
  const mislabelled = await pasteImage(session.id, paneId, "image/webp", PNG);
  check(
    mislabelled.outcome === "saved" && /\.png$/.test(unescapePath(mislabelled.paste_text ?? "")),
    "a PNG labelled image/webp is saved as .png",
    JSON.stringify(mislabelled),
  );

  console.log("8. Close the project");
  send({ type: "stop_machine_project_cli", machine_id: machineId, project_id: projectId, all_instances: true });
  // A stop ends the tab's agent and its pane host; it can take 20 seconds.
  let stopped = false;
  for (let attempt = 0; attempt < 60 && !stopped; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const since = frames.length;
    send({ type: "list_sessions" });
    const sessions = await waitFor("sessions", (f) => f.type === "sessions", 10_000, since);
    stopped = !(sessions.sessions ?? []).some((s) => (s.project_id ?? s.id) === projectId && s.cli_client_id);
  }
  check(stopped, "the project stopped");
  console.log(`SAVED_DIR=${dirname(pngPath)}`);
}

main()
  .catch((error) => {
    failures += 1;
    console.log(`  FAIL ${error.message}`);
  })
  .finally(() => {
    ws.close();
    console.log(failures === 0 ? "\nPASS: terminal image paste smoke test" : `\nFAILED: ${failures} check(s)`);
    process.exit(failures === 0 ? 0 : 1);
  });
