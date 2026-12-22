/**
 * Pasting an image into a terminal tab.
 *
 * In a local terminal, Claude Code and Codex attach an image from the
 * clipboard or from a pasted image path, as `[Image #1]`. A web terminal
 * tab's agent runs on another machine, which cannot read this browser's
 * clipboard. So a pasted or dropped image is sent to the server, which hands
 * it to the machine that runs the tab; that machine saves it to a private
 * file and answers with the text to paste, the file's path. The terminal
 * pastes that text as any paste, and the agent attaches the image as it does
 * locally.
 *
 * The answers are kept here, outside zustand, the way terminal frames are:
 * each is wanted by exactly one waiting paste, never rendered from the store.
 * The wire contract is `crates/shared/src/terminal_image.rs`.
 */

/** Negotiated with the server; the server only sends receipts to viewers
 *  that asked for it, and only machines that advertise it are sent images. */
export const TERMINAL_IMAGE_PASTE_CAPABILITY = "terminal_image_paste_v1";

/** Largest image that can be pasted, before base64. The server and the tab's
 *  machine refuse anything larger with the same sentence. */
export const TERMINAL_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** The image types Claude Code and Codex attach from a pasted path. */
export const TERMINAL_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

/** How long a paste waits for its answer here, counted from when its last
 *  byte has left this browser. The server answers within 20 seconds of
 *  receiving it even when the tab's machine does not; this only covers a
 *  server that never answers at all. Counted from the send instead, an
 *  upload taking a while used up the wait before the server had the image. */
export const TERMINAL_IMAGE_RECEIPT_TIMEOUT_MS = 30_000;

/** Longest an upload may take. An upload still going after this is
 *  cancelled by closing the connection, and the person is told the image is
 *  too large for it. It must stay well under the page's 30-second
 *  connection check (store.ts): the server's answers to that check queue
 *  behind an upload, so a longer upload would be cut off there anyway, with
 *  no explanation. */
export const TERMINAL_IMAGE_UPLOAD_LIMIT_MS = 15_000;

/** How often an upload's progress is read. */
export const TERMINAL_IMAGE_UPLOAD_POLL_MS = 250;

export const TERMINAL_IMAGE_TEXTS = {
  tooLarge: "The pasted image is larger than 10 MB.",
  unsupported: "Only PNG, JPEG, GIF and WebP images can be pasted into a terminal tab.",
  unreadable: "The image could not be read in this browser.",
  notConnected: "Not connected to the server. Nothing was sent.",
  noSession: "This tab is not attached to a running project. Nothing was sent.",
  serverCannot: "This server cannot take pasted images yet. Nothing was sent.",
  readOnly: "This tab is read-only. Nothing was sent.",
  unconfirmed: "The image was sent, but its machine did not confirm saving it. Nothing was pasted; paste it again if you still want it.",
  savedNotPasted: "The image was saved on the tab's machine, but this tab cannot take input now, so nothing was pasted.",
  saved: "Image attached",
  uploading: "Sending image…",
  saving: "Saving on the tab's machine…",
  tooSlow: "The image is too large to send over this connection in time. Nothing was pasted. Try a smaller image or a faster connection.",
  cancelled: "Cancelled. Nothing was pasted.",
  waitBeforeEnter: "Wait for the image before pressing Enter.",
  dropOnlyImages: "Only images can be dropped into a terminal tab.",
} as const;

/** How one paste reports its upload. */
export interface TerminalImagePasteOptions {
  /** Called with the share of the image sent, from 0 to 1; 1 once all of it
   *  has left this browser. */
  onProgress?: (fraction: number) => void;
  /** Cancels the paste. While the image is still uploading, the only way to
   *  stop it is to close the connection, which the page then reconnects.
   *  Once it has all been sent, nothing more is waited for and nothing is
   *  pasted, though the tab's machine may already have saved it. */
  signal?: AbortSignal;
}

/** What one paste came to. Only `saved` pastes anything into the terminal. */
export type TerminalImagePasteResult =
  | { status: "saved"; pasteText: string }
  | { status: "refused"; reason: string }
  | { status: "unconfirmed" }
  | { status: "unavailable"; reason: string }
  | { status: "cancelled" };

/** Whether `type` names a format that can be pasted. `image/jpg` is
 *  accepted, because some browsers and tools write it. */
export function isPasteableImageType(type: string): boolean {
  const essence = type.split(";")[0].trim().toLowerCase();
  return (TERMINAL_IMAGE_TYPES as readonly string[]).includes(essence) || essence === "image/jpg";
}

/** Why `file` cannot be pasted, or null when it can. The tab's machine reads
 *  the bytes and checks again; this only spares sending what it would refuse. */
export function terminalImageProblem(file: Pick<File, "size" | "type">): string | null {
  if (!isPasteableImageType(file.type)) return TERMINAL_IMAGE_TEXTS.unsupported;
  if (file.size > TERMINAL_IMAGE_MAX_BYTES) return TERMINAL_IMAGE_TEXTS.tooLarge;
  return null;
}

/** The image files a paste or drop carries, in order, without repeats.
 *
 *  Browsers expose a clipboard image both as `files` and as a file `item`,
 *  and some only one of the two, so both are read. Anything that is not an
 *  image is left out: it is not this module's to handle. */
export function imageFilesOf(transfer: DataTransfer | null | undefined): File[] {
  if (!transfer) return [];
  const found: File[] = [];
  const seen = new Set<File>();
  const add = (file: File | null | undefined) => {
    if (!file || seen.has(file) || !file.type.toLowerCase().startsWith("image/")) return;
    seen.add(file);
    found.push(file);
  };
  for (const file of Array.from(transfer.files ?? [])) add(file);
  for (const item of Array.from(transfer.items ?? [])) {
    if (item.kind === "file") add(item.getAsFile());
  }
  // The same image can arrive as two File objects; one is enough.
  const unique: File[] = [];
  for (const file of found) {
    if (!unique.some((kept) => kept.size === file.size && kept.type === file.type && kept.name === file.name)) {
      unique.push(file);
    }
  }
  return unique;
}

/** Whether a paste should send an image rather than text.
 *
 *  Text wins when there is any: a spreadsheet or a document copies its cells
 *  both as text and as a picture of them, and a terminal user pasting those
 *  wants the text, which is what the terminal did before. A screenshot or an
 *  image copied from a page carries no plain text. */
export function pasteCarriesOnlyImages(transfer: DataTransfer | null | undefined): boolean {
  if (!transfer) return false;
  const text = transfer.getData("text/plain");
  return text.length === 0 && imageFilesOf(transfer).length > 0;
}

/** Whether a drag carries files, so the terminal may accept the drop. */
export function dragCarriesFiles(transfer: DataTransfer | null | undefined): boolean {
  return Boolean(transfer && Array.from(transfer.types ?? []).includes("Files"));
}

/** Read a file as base64, without its `data:` prefix. */
export function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      if (comma < 0) {
        reject(new Error("unexpected data URL"));
        return;
      }
      resolve(result.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

/** A request id the server accepts: short, plain ASCII. */
export function newTerminalImageRequestId(): string {
  const random = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `img-${random}`;
}

// ---- Waiting for answers -------------------------------------------------

interface Waiter {
  sessionId: string;
  paneId: number;
  resolve: (result: TerminalImagePasteResult) => void;
  /** Null until the wait for the answer has started. */
  timer: ReturnType<typeof setTimeout> | null;
  /** Stops watching the upload, while it is watched. */
  stopWatching?: () => void;
}

const waiters = new Map<string, Waiter>();

/** Wait for the answer to `requestId`. It settles exactly once: with the
 *  receipt, as unconfirmed when nothing arrives in time, or as unconfirmed
 *  when the connection drops first. Never resent.
 *
 *  With a `timeoutMs` the wait starts now. With `null` it starts when
 *  `startTerminalImageReceiptTimer` is called: `watchTerminalImageUpload`
 *  calls it once the upload is done. */
export function awaitTerminalImageReceipt(
  requestId: string,
  sessionId: string,
  paneId: number,
  timeoutMs: number | null = TERMINAL_IMAGE_RECEIPT_TIMEOUT_MS,
): Promise<TerminalImagePasteResult> {
  return new Promise((resolve) => {
    waiters.set(requestId, { sessionId, paneId, resolve, timer: null });
    if (timeoutMs !== null) startTerminalImageReceiptTimer(requestId, timeoutMs);
  });
}

/** Start the wait for `requestId`'s answer: at most `timeoutMs` from now. */
export function startTerminalImageReceiptTimer(
  requestId: string,
  timeoutMs = TERMINAL_IMAGE_RECEIPT_TIMEOUT_MS,
): void {
  const waiter = waiters.get(requestId);
  if (!waiter) return;
  if (waiter.timer) clearTimeout(waiter.timer);
  const timer = setTimeout(() => {
    if (waiters.get(requestId)?.timer !== timer) return;
    settleTerminalImagePaste(requestId, { status: "unconfirmed" });
  }, timeoutMs);
  waiter.timer = timer;
}

/** What an upload watcher reads: a WebSocket's `bufferedAmount`. */
export interface OutgoingBuffer {
  readonly bufferedAmount: number;
}

/** Image frames being watched, so each knows the image frames queued behind
 *  it. Other frames sent meanwhile (heartbeats, keystrokes) are a few bytes
 *  and are not counted. */
const uploads = new Set<{ queuedBehind: number }>();

/**
 * Watch the upload of a frame just handed to `socket.send`. Reports its
 * progress, starts the wait for its answer once its last byte has left this
 * browser, and gives up on it after `limitMs`.
 *
 * A WebSocket only says how many bytes it still holds to send
 * (`bufferedAmount`), in the order they were sent: the rest of the frames
 * queued before this one, the rest of this one, then the frames queued behind
 * it. So this frame's remaining bytes are what is held less what is queued
 * behind it, and never more than the frame: until the frames before it have
 * drained, none of it is sent.
 *
 * An upload still going after `limitMs` settles the paste as `tooSlow` and
 * calls `onTooSlow`, which closes the connection to stop the upload. A
 * browser may still finish sending it first, so the image may be saved on
 * the tab's machine; it is never pasted.
 */
export function watchTerminalImageUpload(options: {
  requestId: string;
  socket: OutgoingBuffer;
  frameBytes: number;
  onProgress?: (fraction: number) => void;
  onTooSlow?: () => void;
  pollMs?: number;
  limitMs?: number;
  receiptTimeoutMs?: number;
}): void {
  const {
    requestId,
    socket,
    frameBytes,
    onProgress,
    onTooSlow,
    pollMs = TERMINAL_IMAGE_UPLOAD_POLL_MS,
    limitMs = TERMINAL_IMAGE_UPLOAD_LIMIT_MS,
    receiptTimeoutMs = TERMINAL_IMAGE_RECEIPT_TIMEOUT_MS,
  } = options;
  const waiter = waiters.get(requestId);
  if (!waiter) return;
  // Images already uploading now have this one queued behind them.
  for (const other of uploads) other.queuedBehind += frameBytes;
  const self = { queuedBehind: 0 };
  uploads.add(self);
  const startedAt = Date.now();
  let lastFraction = -1;
  let interval: ReturnType<typeof setInterval> | null = null;
  const stop = () => {
    if (interval) clearInterval(interval);
    interval = null;
    uploads.delete(self);
    if (waiter.stopWatching === stop) waiter.stopWatching = undefined;
  };
  waiter.stopWatching = stop;
  const check = () => {
    if (waiters.get(requestId) !== waiter) {
      stop();
      return;
    }
    const held = Math.max(0, Number(socket.bufferedAmount) || 0);
    const remaining = Math.min(frameBytes, Math.max(0, held - self.queuedBehind));
    if (remaining === 0) {
      stop();
      onProgress?.(1);
      startTerminalImageReceiptTimer(requestId, receiptTimeoutMs);
      return;
    }
    if (Date.now() - startedAt >= limitMs) {
      stop();
      settleTerminalImagePaste(requestId, { status: "unavailable", reason: TERMINAL_IMAGE_TEXTS.tooSlow });
      onTooSlow?.();
      return;
    }
    const fraction = (frameBytes - remaining) / frameBytes;
    if (fraction !== lastFraction) {
      lastFraction = fraction;
      onProgress?.(fraction);
    }
  };
  check();
  if (waiter.stopWatching === stop) interval = setInterval(check, pollMs);
}

/** Apply a `terminal_image_paste_receipt`. A receipt for a paste nobody
 *  waits for, or naming another tab, is ignored. */
export function applyTerminalImageReceipt(data: Record<string, unknown>): void {
  const requestId = data.request_id;
  if (typeof requestId !== "string") return;
  const waiter = waiters.get(requestId);
  if (!waiter || waiter.sessionId !== data.session_id || waiter.paneId !== data.pane_id) return;
  waiters.delete(requestId);
  if (waiter.timer) clearTimeout(waiter.timer);
  waiter.stopWatching?.();
  const reason = typeof data.reason === "string" && data.reason.trim() ? data.reason : undefined;
  if (data.outcome === "saved" && typeof data.paste_text === "string" && data.paste_text.length > 0) {
    waiter.resolve({ status: "saved", pasteText: data.paste_text });
  } else if (data.outcome === "refused") {
    waiter.resolve({ status: "refused", reason: reason ?? "The image was not saved." });
  } else {
    waiter.resolve({ status: "unconfirmed" });
  }
}

/** Settle one waiting paste with `result`: its frame never left this
 *  browser, so there is nothing to wait for. */
export function settleTerminalImagePaste(requestId: string, result: TerminalImagePasteResult): void {
  const waiter = waiters.get(requestId);
  if (!waiter) return;
  waiters.delete(requestId);
  if (waiter.timer) clearTimeout(waiter.timer);
  waiter.stopWatching?.();
  waiter.resolve(result);
}

/** Cancel the paste `requestId` as a person asked: it settles as
 *  `cancelled`. Answers whether its image was still uploading, in which case
 *  the caller must close the connection to stop the upload. */
export function cancelTerminalImagePaste(requestId: string): "uploading" | "sent" | "none" {
  const waiter = waiters.get(requestId);
  if (!waiter) return "none";
  const uploading = Boolean(waiter.stopWatching);
  settleTerminalImagePaste(requestId, { status: "cancelled" });
  return uploading ? "uploading" : "sent";
}

/** Settle every waiting paste as unconfirmed: the connection dropped, and
 *  a receipt sent meanwhile is lost. Nothing is sent again. */
export function abandonTerminalImagePastes(): void {
  for (const requestId of [...waiters.keys()]) {
    settleTerminalImagePaste(requestId, { status: "unconfirmed" });
  }
}

/** How many pastes wait for an answer. For tests. */
export function pendingTerminalImagePasteCount(): number {
  return waiters.size;
}

/** The status line while an image uploads: the share sent, then, once all
 *  of it has left this browser, that the tab's machine is saving it. */
export function uploadingText(fraction: number): string {
  if (fraction >= 1) return TERMINAL_IMAGE_TEXTS.saving;
  const percent = Math.floor(Math.max(0, fraction) * 100);
  return percent > 0 ? `${TERMINAL_IMAGE_TEXTS.uploading} ${percent}%` : TERMINAL_IMAGE_TEXTS.uploading;
}

/** The status line for a finished paste. */
export function terminalImageResultMessage(result: TerminalImagePasteResult): string {
  switch (result.status) {
    case "saved":
      return TERMINAL_IMAGE_TEXTS.saved;
    case "refused":
    case "unavailable":
      return result.reason;
    case "unconfirmed":
      return TERMINAL_IMAGE_TEXTS.unconfirmed;
    case "cancelled":
      return TERMINAL_IMAGE_TEXTS.cancelled;
  }
}
