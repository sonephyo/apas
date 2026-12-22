import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * An image pasted or dropped into a terminal tab is sent to the tab's
 * machine, and the path that machine saved it at is pasted into the
 * terminal, which is how Claude Code and Codex attach an image in a local
 * terminal. A paste with text stays an ordinary text paste.
 */

const term = vi.hoisted(() => ({
  focus: vi.fn(),
  open: vi.fn(),
  write: vi.fn(),
  reset: vi.fn(),
  refresh: vi.fn(),
  dispose: vi.fn(),
  loadAddon: vi.fn(),
  attachCustomKeyEventHandler: vi.fn(),
  onData: vi.fn(() => ({ dispose: vi.fn() })),
  hasSelection: vi.fn(() => false),
  paste: vi.fn(),
  options: {} as Record<string, unknown>,
  cols: 80,
  rows: 24,
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: function Terminal() {
    return term;
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: function FitAddon() {
    return { fit: vi.fn(), activate: vi.fn(), dispose: vi.fn() };
  },
}));
vi.mock("@xterm/addon-clipboard", () => ({
  ClipboardAddon: function ClipboardAddon() {
    return { activate: vi.fn(), dispose: vi.fn() };
  },
}));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: function WebglAddon() {
    return { activate: vi.fn(), dispose: vi.fn(), onContextLoss: vi.fn() };
  },
}));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

const storeState = vi.hoisted(() => ({
  attachTerminal: vi.fn(),
  sendTerminalInput: vi.fn(),
  sendTerminalResize: vi.fn(),
  pasteTerminalImage: vi.fn(),
  connected: true,
  negotiatedCapabilities: new Set<string>(["terminal_image_paste_v1"]),
}));

vi.mock("@/lib/store", () => ({
  useStore: (selector: (s: typeof storeState) => unknown) => selector(storeState),
}));

vi.mock("@/lib/useTheme", () => ({
  useTheme: () => ({ theme: "system", isDark: true }),
}));

import { TerminalPane } from "./TerminalPane";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SAVED = "/var/tmp/apas-pasted-images-1000/p/pane-5/paste-1.png";
const STOPPED = "zoo-006 is not running this project. Open the project again to start it there.";

function image(name = "image.png", type = "image/png"): File {
  return new File([PNG], name, { type });
}

function transfer(files: File[], text = ""): DataTransfer {
  return {
    files,
    items: files.map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })),
    types: files.length > 0 ? ["Files"] : ["text/plain"],
    getData: (format: string) => (format === "text/plain" ? text : ""),
    dropEffect: "none",
  } as unknown as DataTransfer;
}

/** The element xterm is opened in, which carries the listeners. */
function terminalElement(container: HTMLElement): HTMLElement {
  const element = container.querySelector<HTMLElement>("div.p-1");
  if (!element) throw new Error("terminal element not rendered");
  return element;
}

/** A paste aimed at xterm's textarea inside the terminal element. Returns
 *  whether anything after the pane's own listener would still see it. */
function paste(target: HTMLElement, data: DataTransfer): { reachedXterm: boolean; prevented: boolean } {
  const textarea = document.createElement("textarea");
  target.appendChild(textarea);
  let reachedXterm = false;
  textarea.addEventListener("paste", () => {
    reachedXterm = true;
  });
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: data });
  textarea.dispatchEvent(event);
  textarea.remove();
  return { reachedXterm, prevented: event.defaultPrevented };
}

function dragEvent(type: string, data: DataTransfer): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: data });
  return event;
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
}

/** Let an upload run long enough to cover the terminal. */
async function waitForCover() {
  await act(async () => {
    vi.advanceTimersByTime(1000);
  });
}

describe("TerminalPane image paste", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storeState.negotiatedCapabilities = new Set(["terminal_image_paste_v1"]);
    storeState.pasteTerminalImage.mockResolvedValue({ status: "saved", pasteText: SAVED });
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(640);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(384);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("sends a pasted screenshot to the tab's machine and pastes the saved path", async () => {
    const { container } = render(<TerminalPane paneId={5} />);
    const shot = image();
    const result = paste(terminalElement(container), transfer([shot]));
    expect(result).toEqual({ reachedXterm: false, prevented: true });
    await settle();
    expect(storeState.pasteTerminalImage).toHaveBeenCalledWith(5, shot, expect.objectContaining({}));
    expect(term.paste).toHaveBeenCalledWith(SAVED);
    expect(screen.getByTestId("terminal-image-status").textContent).toBe("Image attached");
    // The path goes through xterm's paste, never straight to the pty.
    expect(storeState.sendTerminalInput).not.toHaveBeenCalled();
  });

  it("leaves a paste with text to xterm, as before", async () => {
    const { container } = render(<TerminalPane paneId={5} />);
    const result = paste(terminalElement(container), transfer([image()], "cells\tas text"));
    expect(result).toEqual({ reachedXterm: true, prevented: false });
    const textOnly = paste(terminalElement(container), transfer([], "ls -la"));
    expect(textOnly).toEqual({ reachedXterm: true, prevented: false });
    await settle();
    expect(storeState.pasteTerminalImage).not.toHaveBeenCalled();
    expect(term.paste).not.toHaveBeenCalled();
  });

  it("shows why nothing was pasted, and pastes nothing", async () => {
    storeState.pasteTerminalImage.mockResolvedValue({
      status: "refused",
      reason: "This tab's agent is not running. Reboot it, then paste the image again.",
    });
    const { container } = render(<TerminalPane paneId={5} />);
    paste(terminalElement(container), transfer([image()]));
    await settle();
    expect(term.paste).not.toHaveBeenCalled();
    const status = screen.getByTestId("terminal-image-status");
    expect(status.getAttribute("role")).toBe("status");
    expect(status.textContent).toBe(
      "This tab's agent is not running. Reboot it, then paste the image again.",
    );
  });

  it("says when the machine did not confirm, and pastes nothing", async () => {
    storeState.pasteTerminalImage.mockResolvedValue({ status: "unconfirmed" });
    const { container } = render(<TerminalPane paneId={5} />);
    paste(terminalElement(container), transfer([image()]));
    await settle();
    expect(term.paste).not.toHaveBeenCalled();
    expect(screen.getByTestId("terminal-image-status").textContent).toContain("did not confirm");
  });

  it("sends dropped images in order and separates their paths", async () => {
    storeState.pasteTerminalImage
      .mockResolvedValueOnce({ status: "saved", pasteText: "/a.png" })
      .mockResolvedValueOnce({ status: "saved", pasteText: "/b.jpg" });
    const { container } = render(<TerminalPane paneId={5} />);
    const target = terminalElement(container);
    const first = image("a.png");
    const second = image("b.jpg", "image/jpeg");
    const over = dragEvent("dragover", transfer([first, second]));
    target.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
    await settle();
    expect(screen.getByTestId("terminal-image-status").textContent).toContain("Drop an image");

    const drop = dragEvent("drop", transfer([first, second]));
    target.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    await settle();
    expect(storeState.pasteTerminalImage.mock.calls.map((call) => call[1])).toEqual([first, second]);
    expect(term.paste.mock.calls).toEqual([["/a.png"], [" /b.jpg"]]);
    expect(screen.getByTestId("terminal-image-status").textContent).toBe("2 images attached");
  });

  it("queues an image pasted while another is being sent, and pastes both in order", async () => {
    let finishFirst: (value: unknown) => void = () => {};
    storeState.pasteTerminalImage
      .mockImplementationOnce(() => new Promise((resolve) => {
        finishFirst = resolve;
      }))
      .mockResolvedValueOnce({ status: "saved", pasteText: "/second.png" });
    vi.useFakeTimers();
    const { container } = render(<TerminalPane paneId={5} />);
    const target = terminalElement(container);
    const first = image("first.png");
    const second = image("second.png");
    paste(target, transfer([first]));
    await settle();
    paste(target, transfer([second]));
    await settle();
    await waitForCover();
    expect(storeState.pasteTerminalImage).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("terminal-image-status").textContent).toBe("Sending image… (1 more waiting)");

    await act(async () => finishFirst({ status: "saved", pasteText: "/first.png" }));
    await settle();
    expect(storeState.pasteTerminalImage.mock.calls.map((call) => call[1])).toEqual([first, second]);
    expect(term.paste.mock.calls).toEqual([["/first.png"], [" /second.png"]]);
    expect(screen.getByTestId("terminal-image-status").textContent).toBe("2 images attached");
  });

  it("drops the waiting images when one is not saved", async () => {
    let finishFirst: (value: unknown) => void = () => {};
    storeState.pasteTerminalImage.mockImplementationOnce(() => new Promise((resolve) => {
      finishFirst = resolve;
    }));
    const { container } = render(<TerminalPane paneId={5} />);
    const target = terminalElement(container);
    paste(target, transfer([image("first.png")]));
    await settle();
    paste(target, transfer([image("second.png")]));
    await act(async () => finishFirst({ status: "refused", reason: "The pasted image is larger than 10 MB." }));
    await settle();
    expect(storeState.pasteTerminalImage).toHaveBeenCalledTimes(1);
    expect(term.paste).not.toHaveBeenCalled();
    expect(screen.getByTestId("terminal-image-status").textContent).toBe("The pasted image is larger than 10 MB.");
  });

  it("shows the upload's progress, then the save, then the result", async () => {
    let finish: (value: unknown) => void = () => {};
    let progress: ((fraction: number) => void) | undefined;
    storeState.pasteTerminalImage.mockImplementationOnce(
      (_pane: number, _file: File, options?: { onProgress?: (fraction: number) => void }) => {
        progress = options?.onProgress;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    vi.useFakeTimers();
    const { container } = render(<TerminalPane paneId={5} />);
    paste(terminalElement(container), transfer([image()]));
    await settle();
    // Nothing shows for the first second: a quick paste never covers the terminal.
    expect(screen.queryByTestId("terminal-image-status")).toBeNull();
    await waitForCover();
    expect(screen.getByTestId("terminal-image-cover")).toBeTruthy();
    const status = () => screen.getByTestId("terminal-image-status").textContent;
    expect(status()).toBe("Sending image…");
    await act(async () => progress?.(0.456));
    expect(status()).toBe("Sending image… 45%");
    // The bar follows the upload, in the dark terminal palette's blue.
    const bar = screen.getByTestId("terminal-image-progress").firstElementChild as HTMLElement;
    expect(bar.style.width).toBe("45%");
    expect(bar.style.background).toBe("rgb(59, 142, 234)");
    const card = screen.getByTestId("terminal-image-cover").firstElementChild as HTMLElement;
    expect(card.style.background).toBe("rgb(10, 10, 10)");
    expect(card.style.color).toBe("rgb(229, 229, 229)");
    await act(async () => progress?.(1));
    expect(status()).toBe("Saving on the tab's machine…");
    await act(async () => finish({ status: "saved", pasteText: SAVED }));
    await settle();
    // The cover goes; "Image attached" shows in the corner.
    expect(screen.queryByTestId("terminal-image-cover")).toBeNull();
    expect(status()).toBe("Image attached");
    expect(term.paste).toHaveBeenCalledWith(SAVED);
  });

  it("says an upload took too long, and pastes nothing", async () => {
    storeState.pasteTerminalImage.mockResolvedValue({
      status: "unavailable",
      reason: "The image is too large to send over this connection in time. Nothing was pasted. Try a smaller image or a faster connection.",
    });
    const { container } = render(<TerminalPane paneId={5} />);
    paste(terminalElement(container), transfer([image()]));
    await settle();
    expect(term.paste).not.toHaveBeenCalled();
    expect(screen.getByTestId("terminal-image-status").textContent).toContain("too large to send over this connection");
    // A failure covers the terminal, in red, with no bar.
    const card = screen.getByTestId("terminal-image-cover").firstElementChild as HTMLElement;
    expect(card.style.borderColor).toBe("rgb(241, 76, 76)");
    expect(screen.queryByTestId("terminal-image-progress")).toBeNull();
  });

  it("never covers the terminal for a quick paste", async () => {
    vi.useFakeTimers();
    const { container } = render(<TerminalPane paneId={5} />);
    paste(terminalElement(container), transfer([image()]));
    await settle();
    await waitForCover();
    expect(screen.queryByTestId("terminal-image-cover")).toBeNull();
    expect(screen.getByTestId("terminal-image-status").textContent).toBe("Image attached");
  });

  it("cancels the image being sent and those waiting behind it from the cover", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    storeState.pasteTerminalImage.mockImplementationOnce(
      (_pane: number, _file: File, options?: { signal?: AbortSignal }) => {
        signal = options?.signal;
        return new Promise((resolve) => {
          options?.signal?.addEventListener("abort", () => resolve({ status: "cancelled" }));
        });
      },
    );
    const { container } = render(<TerminalPane paneId={5} />);
    const target = terminalElement(container);
    paste(target, transfer([image("first.png")]));
    await settle();
    paste(target, transfer([image("second.png")]));
    await settle();
    await waitForCover();
    expect(screen.getByTestId("terminal-image-cover").textContent).toContain("Wait for the image before pressing Enter.");
    await act(async () => {
      fireEvent.click(screen.getByTestId("terminal-image-cancel"));
    });
    await settle();
    expect(signal?.aborted).toBe(true);
    expect(storeState.pasteTerminalImage).toHaveBeenCalledTimes(1);
    expect(term.paste).not.toHaveBeenCalled();
    expect(screen.queryByTestId("terminal-image-cover")).toBeNull();
    expect(screen.getByTestId("terminal-image-status").textContent).toBe("Cancelled. Nothing was pasted.");
    expect(term.focus).toHaveBeenCalled();
  });

  it("keeps a failure on screen until a key or a click dismisses it", async () => {
    vi.useFakeTimers();
    storeState.pasteTerminalImage.mockResolvedValue({ status: "unconfirmed" });
    const { container } = render(<TerminalPane paneId={5} />);
    paste(terminalElement(container), transfer([image()]));
    await settle();
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByTestId("terminal-image-status").textContent).toContain("did not confirm");
    // Not by a key pressed elsewhere on the page (another, hidden tab), nor
    // by a modifier alone.
    const elsewhere = document.createElement("textarea");
    document.body.appendChild(elsewhere);
    await act(async () => {
      fireEvent.keyDown(elsewhere, { key: "a" });
      fireEvent.keyDown(terminalElement(container), { key: "Meta" });
    });
    expect(screen.getByTestId("terminal-image-cover")).toBeTruthy();
    // A key pressed in this tab does.
    await act(async () => {
      fireEvent.keyDown(terminalElement(container), { key: "a" });
    });
    expect(screen.queryByTestId("terminal-image-cover")).toBeNull();
    expect(screen.queryByTestId("terminal-image-status")).toBeNull();

    paste(terminalElement(container), transfer([image()]));
    await settle();
    expect(screen.getByTestId("terminal-image-dismiss")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByTestId("terminal-image-cover"));
    });
    expect(screen.queryByTestId("terminal-image-cover")).toBeNull();
  });

  it("refuses a drop with no image instead of letting the browser open the file", async () => {
    const { container } = render(<TerminalPane paneId={5} />);
    const drop = dragEvent("drop", transfer([new File(["x"], "notes.txt", { type: "text/plain" })]));
    terminalElement(container).dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    await settle();
    expect(storeState.pasteTerminalImage).not.toHaveBeenCalled();
    expect(screen.getByTestId("terminal-image-status").textContent).toBe(
      "Only images can be dropped into a terminal tab.",
    );
  });

  it("sends nothing for a tab that cannot take input, and says why", async () => {
    const { container } = render(<TerminalPane paneId={5} inputDisabledReason={STOPPED} />);
    paste(terminalElement(container), transfer([image()]));
    await settle();
    expect(storeState.pasteTerminalImage).not.toHaveBeenCalled();
    expect(screen.getByTestId("terminal-image-status").textContent).toBe(STOPPED);
  });

  it("says the server cannot take images when it did not negotiate them", async () => {
    storeState.negotiatedCapabilities = new Set();
    const { container } = render(<TerminalPane paneId={5} />);
    paste(terminalElement(container), transfer([image()]));
    await settle();
    expect(storeState.pasteTerminalImage).not.toHaveBeenCalled();
    expect(screen.getByTestId("terminal-image-status").textContent).toBe(
      "This server cannot take pasted images yet. Nothing was sent.",
    );
  });
});
