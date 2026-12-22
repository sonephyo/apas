import { afterEach, describe, expect, it, vi } from "vitest";
import {
  abandonTerminalImagePastes,
  applyTerminalImageReceipt,
  awaitTerminalImageReceipt,
  dragCarriesFiles,
  imageFilesOf,
  isPasteableImageType,
  newTerminalImageRequestId,
  pasteCarriesOnlyImages,
  pendingTerminalImagePasteCount,
  readFileAsBase64,
  settleTerminalImagePaste,
  TERMINAL_IMAGE_MAX_BYTES,
  TERMINAL_IMAGE_TEXTS,
  terminalImageProblem,
  terminalImageResultMessage,
} from "./terminalImagePaste";

const SID = "11111111-1111-4111-8111-111111111111";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function file(name: string, type: string, bytes: BlobPart = PNG): File {
  return new File([bytes], name, { type });
}

/** A DataTransfer as a browser hands one to a paste or drop listener. */
function transfer({
  files = [] as File[],
  items,
  text = "",
  types,
}: {
  files?: File[];
  items?: { kind: string; file: File | null }[];
  text?: string;
  types?: string[];
}): DataTransfer {
  const itemList = (items ?? files.map((f) => ({ kind: "file", file: f }))).map((item) => ({
    kind: item.kind,
    type: item.file?.type ?? "text/plain",
    getAsFile: () => item.file,
  }));
  return {
    files,
    items: itemList,
    types: types ?? (files.length > 0 ? ["Files"] : ["text/plain"]),
    getData: (format: string) => (format === "text/plain" ? text : ""),
  } as unknown as DataTransfer;
}

afterEach(() => {
  abandonTerminalImagePastes();
  vi.useRealTimers();
});

describe("which images can be pasted", () => {
  it("takes the formats Claude Code and Codex attach, ignoring case and parameters", () => {
    for (const type of ["image/png", "image/jpeg", "image/jpg", "image/gif", "image/webp", "IMAGE/PNG", "image/png; x=1"]) {
      expect(isPasteableImageType(type), type).toBe(true);
    }
    for (const type of ["image/svg+xml", "image/bmp", "image/heic", "text/plain", ""]) {
      expect(isPasteableImageType(type), type).toBe(false);
    }
  });

  it("says why an image cannot be pasted, with the server's own sentences", () => {
    expect(terminalImageProblem({ type: "image/png", size: 10 })).toBeNull();
    expect(terminalImageProblem({ type: "image/png", size: TERMINAL_IMAGE_MAX_BYTES })).toBeNull();
    expect(terminalImageProblem({ type: "image/png", size: TERMINAL_IMAGE_MAX_BYTES + 1 }))
      .toBe(TERMINAL_IMAGE_TEXTS.tooLarge);
    expect(terminalImageProblem({ type: "image/svg+xml", size: 10 }))
      .toBe(TERMINAL_IMAGE_TEXTS.unsupported);
  });
});

describe("reading a paste or a drop", () => {
  it("finds image files in files and in items, once each", () => {
    const shot = file("image.png", "image/png");
    const photo = file("photo.jpg", "image/jpeg");
    // Chrome lists a clipboard image in both places, as one File object.
    expect(imageFilesOf(transfer({ files: [shot], items: [{ kind: "file", file: shot }] }))).toEqual([shot]);
    // Some browsers expose only items.
    expect(imageFilesOf(transfer({ files: [], items: [{ kind: "file", file: photo }] }))).toEqual([photo]);
    // And the same image as two File objects counts once.
    const copy = file("image.png", "image/png");
    expect(imageFilesOf(transfer({ files: [shot], items: [{ kind: "file", file: copy }] }))).toEqual([shot]);
  });

  it("leaves out what is not an image", () => {
    const notes = file("notes.txt", "text/plain");
    const shot = file("image.png", "image/png");
    expect(imageFilesOf(transfer({ files: [notes, shot] }))).toEqual([shot]);
    expect(imageFilesOf(transfer({ items: [{ kind: "string", file: null }] }))).toEqual([]);
    expect(imageFilesOf(null)).toEqual([]);
  });

  it("sends an image only when the paste carries no text", () => {
    const shot = file("image.png", "image/png");
    expect(pasteCarriesOnlyImages(transfer({ files: [shot] }))).toBe(true);
    // A spreadsheet copies its cells as text and as a picture: the text wins.
    expect(pasteCarriesOnlyImages(transfer({ files: [shot], text: "a\tb" }))).toBe(false);
    expect(pasteCarriesOnlyImages(transfer({ text: "ls -la" }))).toBe(false);
    expect(pasteCarriesOnlyImages(null)).toBe(false);
  });

  it("accepts a drag only when it carries files", () => {
    expect(dragCarriesFiles(transfer({ files: [file("a.png", "image/png")] }))).toBe(true);
    expect(dragCarriesFiles(transfer({ text: "dragged text", types: ["text/plain"] }))).toBe(false);
  });

  it("reads a file as base64 without its data URL prefix", async () => {
    expect(await readFileAsBase64(file("a.png", "image/png"))).toBe("iVBORw0KGgo=");
  });

  it("makes request ids the server accepts", () => {
    const id = newTerminalImageRequestId();
    expect(id).toMatch(/^img-[A-Za-z0-9._:-]+$/);
    expect(id.length).toBeLessThanOrEqual(128);
    expect(newTerminalImageRequestId()).not.toBe(id);
  });
});

describe("waiting for the tab's machine", () => {
  it("settles with the text to paste when the image is saved", async () => {
    const answer = awaitTerminalImageReceipt("img-1", SID, 3);
    applyTerminalImageReceipt({
      type: "terminal_image_paste_receipt",
      session_id: SID,
      pane_id: 3,
      request_id: "img-1",
      outcome: "saved",
      paste_text: "/var/tmp/apas-pasted-images-1000/p/pane-3/paste-1.png",
    });
    await expect(answer).resolves.toEqual({
      status: "saved",
      pasteText: "/var/tmp/apas-pasted-images-1000/p/pane-3/paste-1.png",
    });
    expect(pendingTerminalImagePasteCount()).toBe(0);
  });

  it("settles with the reason when the image is refused", async () => {
    const answer = awaitTerminalImageReceipt("img-2", SID, 3);
    applyTerminalImageReceipt({
      session_id: SID,
      pane_id: 3,
      request_id: "img-2",
      outcome: "refused",
      reason: "This tab's agent is not running. Reboot it, then paste the image again.",
    });
    await expect(answer).resolves.toEqual({
      status: "refused",
      reason: "This tab's agent is not running. Reboot it, then paste the image again.",
    });
  });

  it("treats an uncertain answer, or a saved one without text, as unconfirmed", async () => {
    const uncertain = awaitTerminalImageReceipt("img-3", SID, 3);
    applyTerminalImageReceipt({ session_id: SID, pane_id: 3, request_id: "img-3", outcome: "uncertain" });
    await expect(uncertain).resolves.toEqual({ status: "unconfirmed" });
    const empty = awaitTerminalImageReceipt("img-4", SID, 3);
    applyTerminalImageReceipt({ session_id: SID, pane_id: 3, request_id: "img-4", outcome: "saved" });
    await expect(empty).resolves.toEqual({ status: "unconfirmed" });
  });

  it("ignores a receipt for another tab or for a paste nobody waits for", async () => {
    const answer = awaitTerminalImageReceipt("img-5", SID, 3);
    applyTerminalImageReceipt({ session_id: SID, pane_id: 4, request_id: "img-5", outcome: "saved", paste_text: "/x.png" });
    applyTerminalImageReceipt({ session_id: "other", pane_id: 3, request_id: "img-5", outcome: "saved", paste_text: "/x.png" });
    applyTerminalImageReceipt({ session_id: SID, pane_id: 3, request_id: "unknown", outcome: "saved", paste_text: "/x.png" });
    expect(pendingTerminalImagePasteCount()).toBe(1);
    applyTerminalImageReceipt({ session_id: SID, pane_id: 3, request_id: "img-5", outcome: "saved", paste_text: "/y.png" });
    await expect(answer).resolves.toEqual({ status: "saved", pasteText: "/y.png" });
  });

  it("is unconfirmed when no answer comes in time, and a late answer changes nothing", async () => {
    vi.useFakeTimers();
    const answer = awaitTerminalImageReceipt("img-6", SID, 3, 1000);
    vi.advanceTimersByTime(1000);
    await expect(answer).resolves.toEqual({ status: "unconfirmed" });
    applyTerminalImageReceipt({ session_id: SID, pane_id: 3, request_id: "img-6", outcome: "saved", paste_text: "/late.png" });
    expect(pendingTerminalImagePasteCount()).toBe(0);
  });

  it("settles every waiting paste as unconfirmed when the connection drops", async () => {
    const first = awaitTerminalImageReceipt("img-7", SID, 3);
    const second = awaitTerminalImageReceipt("img-8", SID, 4);
    abandonTerminalImagePastes();
    await expect(first).resolves.toEqual({ status: "unconfirmed" });
    await expect(second).resolves.toEqual({ status: "unconfirmed" });
    expect(pendingTerminalImagePasteCount()).toBe(0);
  });

  it("settles one paste whose frame never left the browser", async () => {
    const answer = awaitTerminalImageReceipt("img-9", SID, 3);
    settleTerminalImagePaste("img-9", { status: "unavailable", reason: TERMINAL_IMAGE_TEXTS.notConnected });
    await expect(answer).resolves.toEqual({ status: "unavailable", reason: TERMINAL_IMAGE_TEXTS.notConnected });
  });

  it("words every outcome for the status line", () => {
    expect(terminalImageResultMessage({ status: "saved", pasteText: "/x" })).toBe("Image attached");
    expect(terminalImageResultMessage({ status: "refused", reason: "No." })).toBe("No.");
    expect(terminalImageResultMessage({ status: "unavailable", reason: "Offline." })).toBe("Offline.");
    expect(terminalImageResultMessage({ status: "unconfirmed" })).toBe(TERMINAL_IMAGE_TEXTS.unconfirmed);
  });
});
