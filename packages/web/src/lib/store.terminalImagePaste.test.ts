// Image paste through the store: what the server is sent, and what a paste
// resolves to. The waiting and the receipt parsing are tested beside
// `terminalImagePaste.ts`; this is the wire.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleServerMessage, useStore } from "./store";
import {
  abandonTerminalImagePastes,
  pendingTerminalImagePasteCount,
  TERMINAL_IMAGE_MAX_BYTES,
  TERMINAL_IMAGE_PASTE_CAPABILITY,
  TERMINAL_IMAGE_TEXTS,
} from "./terminalImagePaste";

const SID = "11111111-1111-4111-8111-111111111111";
const PANE = 7;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function fakeSocket() {
  const sent: Record<string, unknown>[] = [];
  const close = vi.fn();
  const ws = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send: (raw: string) => {
      sent.push(JSON.parse(raw));
      // Like a browser: the frame is held until the test lets it go.
      ws.bufferedAmount += raw.length;
    },
    close,
  };
  return { sent, ws: ws as unknown as WebSocket, socket: ws, close };
}

function png(name = "image.png"): File {
  return new File([PNG], name, { type: "image/png" });
}

/** Wait until the store has sent its frame: the file is read first. */
async function sentFrame(sent: Record<string, unknown>[]): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 100 && sent.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(sent).toHaveLength(1);
  return sent[0];
}

beforeEach(() => {
  useStore.setState({
    ws: null,
    sessionId: null,
    paneConfigs: [],
    negotiatedCapabilities: new Set(),
  });
});

afterEach(() => {
  abandonTerminalImagePastes();
  vi.useRealTimers();
});

describe("pasteTerminalImage", () => {
  it("sends the image to the session it was pasted into and resolves with the text to paste", async () => {
    const { ws, sent } = fakeSocket();
    useStore.setState({
      ws,
      sessionId: SID,
      negotiatedCapabilities: new Set([TERMINAL_IMAGE_PASTE_CAPABILITY]),
    });
    const result = useStore.getState().pasteTerminalImage(PANE, png());
    const frame = await sentFrame(sent);
    expect(frame).toMatchObject({
      type: "paste_terminal_image",
      session_id: SID,
      pane_id: PANE,
      mime_type: "image/png",
      data_b64: "iVBORw0KGgo=",
    });
    expect(typeof frame.request_id).toBe("string");

    handleServerMessage(
      {
        type: "terminal_image_paste_receipt",
        session_id: SID,
        pane_id: PANE,
        request_id: frame.request_id,
        outcome: "saved",
        paste_text: "/var/tmp/apas-pasted-images-1000/p/pane-7/paste-1.png",
      },
      useStore.setState,
      useStore.getState,
    );
    await expect(result).resolves.toEqual({
      status: "saved",
      pasteText: "/var/tmp/apas-pasted-images-1000/p/pane-7/paste-1.png",
    });
  });

  it("sends nothing to a server that did not negotiate image paste", async () => {
    const { ws, sent } = fakeSocket();
    useStore.setState({ ws, sessionId: SID });
    await expect(useStore.getState().pasteTerminalImage(PANE, png())).resolves.toEqual({
      status: "unavailable",
      reason: TERMINAL_IMAGE_TEXTS.serverCannot,
    });
    expect(sent).toEqual([]);
  });

  it("sends nothing while disconnected or without a session", async () => {
    await expect(useStore.getState().pasteTerminalImage(PANE, png())).resolves.toEqual({
      status: "unavailable",
      reason: TERMINAL_IMAGE_TEXTS.notConnected,
    });
    const { ws, sent } = fakeSocket();
    useStore.setState({ ws, negotiatedCapabilities: new Set([TERMINAL_IMAGE_PASTE_CAPABILITY]) });
    await expect(useStore.getState().pasteTerminalImage(PANE, png())).resolves.toEqual({
      status: "unavailable",
      reason: TERMINAL_IMAGE_TEXTS.noSession,
    });
    expect(sent).toEqual([]);
  });

  it("refuses an unsupported or oversized file before reading it", async () => {
    const { ws, sent } = fakeSocket();
    useStore.setState({
      ws,
      sessionId: SID,
      negotiatedCapabilities: new Set([TERMINAL_IMAGE_PASTE_CAPABILITY]),
    });
    const svg = new File(["<svg/>"], "a.svg", { type: "image/svg+xml" });
    await expect(useStore.getState().pasteTerminalImage(PANE, svg)).resolves.toEqual({
      status: "refused",
      reason: TERMINAL_IMAGE_TEXTS.unsupported,
    });
    const big = new File([new Uint8Array(TERMINAL_IMAGE_MAX_BYTES + 1)], "big.png", { type: "image/png" });
    await expect(useStore.getState().pasteTerminalImage(PANE, big)).resolves.toEqual({
      status: "refused",
      reason: TERMINAL_IMAGE_TEXTS.tooLarge,
    });
    expect(sent).toEqual([]);
  });

  it("sends nothing to a retired provider's tab", async () => {
    const { ws, sent } = fakeSocket();
    useStore.setState({
      ws,
      sessionId: SID,
      negotiatedCapabilities: new Set([TERMINAL_IMAGE_PASTE_CAPABILITY]),
      paneConfigs: [{ pane_id: PANE, provider: "pi", kind: "terminal" }] as never,
    });
    await expect(useStore.getState().pasteTerminalImage(PANE, png())).resolves.toEqual({
      status: "unavailable",
      reason: TERMINAL_IMAGE_TEXTS.readOnly,
    });
    expect(sent).toEqual([]);
  });

  it("resolves a refusal with its reason, and nothing is waiting afterwards", async () => {
    const { ws, sent } = fakeSocket();
    useStore.setState({
      ws,
      sessionId: SID,
      negotiatedCapabilities: new Set([TERMINAL_IMAGE_PASTE_CAPABILITY]),
    });
    const result = useStore.getState().pasteTerminalImage(PANE, png());
    const frame = await sentFrame(sent);
    handleServerMessage(
      {
        type: "terminal_image_paste_receipt",
        session_id: SID,
        pane_id: PANE,
        request_id: frame.request_id,
        outcome: "refused",
        reason: "zoo-006 runs an older APAS that cannot take pasted images. Reboot zoo-006 to update it.",
      },
      useStore.setState,
      useStore.getState,
    );
    await expect(result).resolves.toEqual({
      status: "refused",
      reason: "zoo-006 runs an older APAS that cannot take pasted images. Reboot zoo-006 to update it.",
    });
    expect(pendingTerminalImagePasteCount()).toBe(0);
  });

  it("is unconfirmed, never resent, when the connection drops before the answer", async () => {
    const { ws, sent } = fakeSocket();
    useStore.setState({
      ws,
      sessionId: SID,
      negotiatedCapabilities: new Set([TERMINAL_IMAGE_PASTE_CAPABILITY]),
    });
    const result = useStore.getState().pasteTerminalImage(PANE, png());
    await sentFrame(sent);
    abandonTerminalImagePastes();
    await expect(result).resolves.toEqual({ status: "unconfirmed" });
    expect(sent).toHaveLength(1);
  });

  it("reports the upload's progress until all of it has left, sending the image unchanged", async () => {
    const { ws, sent, socket } = fakeSocket();
    useStore.setState({
      ws,
      sessionId: SID,
      negotiatedCapabilities: new Set([TERMINAL_IMAGE_PASTE_CAPABILITY]),
    });
    const progress: number[] = [];
    const result = useStore.getState().pasteTerminalImage(PANE, png(), { onProgress: (f) => progress.push(f) });
    const frame = await sentFrame(sent);
    expect(frame).toMatchObject({ mime_type: "image/png", data_b64: "iVBORw0KGgo=" });
    expect(progress).toEqual([0]);
    socket.bufferedAmount = 0;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(progress).toEqual([0, 1]);
    handleServerMessage(
      { type: "terminal_image_paste_receipt", session_id: SID, pane_id: PANE, request_id: frame.request_id, outcome: "saved", paste_text: "/p.png" },
      useStore.setState,
      useStore.getState,
    );
    await expect(result).resolves.toEqual({ status: "saved", pasteText: "/p.png" });
  });

  it("cancels an upload still going after 15 seconds by closing its connection", async () => {
    const { ws, sent, close } = fakeSocket();
    useStore.setState({
      ws,
      sessionId: SID,
      negotiatedCapabilities: new Set([TERMINAL_IMAGE_PASTE_CAPABILITY]),
    });
    const result = useStore.getState().pasteTerminalImage(PANE, png());
    await sentFrame(sent);
    vi.useFakeTimers();
    vi.advanceTimersByTime(15_000);
    await expect(result).resolves.toEqual({ status: "unavailable", reason: TERMINAL_IMAGE_TEXTS.tooSlow });
    expect(close).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
  });

  it("never closes a newer connection when an old one's upload runs out of time", async () => {
    const old = fakeSocket();
    useStore.setState({
      ws: old.ws,
      sessionId: SID,
      negotiatedCapabilities: new Set([TERMINAL_IMAGE_PASTE_CAPABILITY]),
    });
    const result = useStore.getState().pasteTerminalImage(PANE, png());
    await sentFrame(old.sent);
    const newer = fakeSocket();
    useStore.setState({ ws: newer.ws });
    vi.useFakeTimers();
    vi.advanceTimersByTime(15_000);
    await expect(result).resolves.toMatchObject({ status: "unavailable" });
    expect(old.close).not.toHaveBeenCalled();
    expect(newer.close).not.toHaveBeenCalled();
  });

  it("sends nothing when cancelled before the image went out", async () => {
    const { ws, sent } = fakeSocket();
    useStore.setState({
      ws,
      sessionId: SID,
      negotiatedCapabilities: new Set([TERMINAL_IMAGE_PASTE_CAPABILITY]),
    });
    const abort = new AbortController();
    const result = useStore.getState().pasteTerminalImage(PANE, png(), { signal: abort.signal });
    abort.abort();
    await expect(result).resolves.toEqual({ status: "cancelled" });
    expect(sent).toEqual([]);
  });

  it("stops an upload under way by closing its connection when cancelled", async () => {
    const { ws, sent, close } = fakeSocket();
    useStore.setState({
      ws,
      sessionId: SID,
      negotiatedCapabilities: new Set([TERMINAL_IMAGE_PASTE_CAPABILITY]),
    });
    const abort = new AbortController();
    const result = useStore.getState().pasteTerminalImage(PANE, png(), { signal: abort.signal });
    await sentFrame(sent);
    abort.abort();
    await expect(result).resolves.toEqual({ status: "cancelled" });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("keeps the connection when cancelled after the upload, and ignores a later answer", async () => {
    const { ws, sent, close, socket } = fakeSocket();
    useStore.setState({
      ws,
      sessionId: SID,
      negotiatedCapabilities: new Set([TERMINAL_IMAGE_PASTE_CAPABILITY]),
    });
    const abort = new AbortController();
    const result = useStore.getState().pasteTerminalImage(PANE, png(), { signal: abort.signal });
    const frame = await sentFrame(sent);
    socket.bufferedAmount = 0;
    await new Promise((resolve) => setTimeout(resolve, 300));
    abort.abort();
    await expect(result).resolves.toEqual({ status: "cancelled" });
    expect(close).not.toHaveBeenCalled();
    handleServerMessage(
      { type: "terminal_image_paste_receipt", session_id: SID, pane_id: PANE, request_id: frame.request_id, outcome: "saved", paste_text: "/late.png" },
      useStore.setState,
      useStore.getState,
    );
    expect(pendingTerminalImagePasteCount()).toBe(0);
  });

  it("asks the server for image paste when it connects", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const source = readFileSync(resolve(process.cwd(), "src/lib/store.ts"), "utf8");
    const authenticate = source.slice(source.indexOf("capabilities: ["), source.indexOf('client_kind: "web"'));
    expect(authenticate).toContain("TERMINAL_IMAGE_PASTE_CAPABILITY");
  });
});
