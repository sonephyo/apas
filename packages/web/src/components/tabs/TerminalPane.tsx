"use client";

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { ClipboardAddon } from "@xterm/addon-clipboard";
import { FitAddon } from "@xterm/addon-fit";
import { useStore } from "@/lib/store";
import {
  subscribeTerminal,
  type TerminalEvent,
  type TerminalLifecycle,
} from "@/lib/terminalBus";
import {
  applyTerminalEvent,
  createTerminalRenderState,
  terminalLifecycleBanner,
} from "@/lib/terminalReconciler";
import { SOLARIZED as SZ, readStoredTheme, themeIsDark } from "@/lib/theme";
import { useTheme } from "@/lib/useTheme";
import {
  handleTerminalClipboardKey,
  WriteOnlyTerminalClipboardProvider,
} from "@/lib/terminalClipboard";
import {
  dragCarriesFiles,
  imageFilesOf,
  pasteCarriesOnlyImages,
  TERMINAL_IMAGE_PASTE_CAPABILITY,
  TERMINAL_IMAGE_TEXTS,
  terminalImageResultMessage,
  uploadingText,
} from "@/lib/terminalImagePaste";
import "@xterm/xterm/css/xterm.css";

/**
 * Light and dark palettes for the hosted TUI.
 *
 * Both define all 16 ANSI colours, not just background/foreground. A TUI
 * paints almost everything with the ANSI palette, and xterm's built-in
 * defaults are tuned for a dark background — on white, its `brightYellow`,
 * `brightWhite`, and `brightBlack` are close to invisible. Flipping only
 * bg/fg would give a light terminal with unreadable output.
 *
 * `background` / `foreground` match the app's own CSS variables in
 * `globals.css`, so the terminal sits flush with the surrounding chrome
 * instead of looking like a pasted-in rectangle.
 */
const TERMINAL_THEMES = {
  dark: {
    background: "#0a0a0a",
    foreground: "#e5e5e5",
    cursor: "#e5e5e5",
    cursorAccent: "#0a0a0a",
    selectionBackground: "#264f78",
    black: "#1e1e1e",
    red: "#f14c4c",
    green: "#23d18b",
    yellow: "#f5f543",
    blue: "#3b8eea",
    magenta: "#d670d6",
    cyan: "#29b8db",
    white: "#e5e5e5",
    brightBlack: "#7f7f7f",
    brightRed: "#f14c4c",
    brightGreen: "#23d18b",
    brightYellow: "#f5f543",
    brightBlue: "#3b8eea",
    brightMagenta: "#d670d6",
    brightCyan: "#29b8db",
    brightWhite: "#ffffff",
  },
  light: {
    background: "#ffffff",
    foreground: "#171717",
    cursor: "#171717",
    cursorAccent: "#ffffff",
    selectionBackground: "#add6ff",
    // Darkened so they hold contrast against white. The "bright" half is
    // deliberately not brighter than the normal half here — on a light
    // background "bright" has to mean *more saturated*, or bold text
    // disappears.
    black: "#000000",
    red: "#cd3131",
    green: "#00825e",
    yellow: "#8a6d00",
    blue: "#0451a5",
    magenta: "#a1258f",
    cyan: "#0598bc",
    white: "#555555",
    brightBlack: "#666666",
    brightRed: "#cd3131",
    brightGreen: "#00825e",
    brightYellow: "#8a6d00",
    brightBlue: "#0451a5",
    brightMagenta: "#a1258f",
    brightCyan: "#0598bc",
    brightWhite: "#171717",
  },
} as const;

const SOLARIZED_THEMES = {
  // Solarized began as a terminal scheme, so these are its published ANSI
  // values rather than an approximation of the CSS palette.
  "solarized-dark": {
    background: SZ.base03,
    foreground: SZ.base0,
    cursor: SZ.base1,
    cursorAccent: SZ.base03,
    selectionBackground: SZ.base02,
    black: SZ.base02,
    red: SZ.red,
    green: SZ.green,
    yellow: SZ.yellow,
    blue: SZ.blue,
    magenta: SZ.magenta,
    cyan: SZ.cyan,
    white: SZ.base2,
    brightBlack: SZ.base01,
    brightRed: SZ.orange,
    brightGreen: SZ.base01,
    brightYellow: SZ.base00,
    brightBlue: SZ.base0,
    brightMagenta: SZ.violet,
    brightCyan: SZ.base1,
    brightWhite: SZ.base3,
  },
  "solarized-light": {
    background: SZ.base3,
    foreground: SZ.base00,
    cursor: SZ.base01,
    cursorAccent: SZ.base3,
    selectionBackground: SZ.base2,
    black: SZ.base02,
    red: SZ.red,
    green: SZ.green,
    yellow: SZ.yellow,
    blue: SZ.blue,
    magenta: SZ.magenta,
    cyan: SZ.cyan,
    // On a light background ANSI "white" must stay dark enough to read —
    // base2/base3 here would make that text vanish, the same trap the built-in
    // light theme avoids.
    white: SZ.base00,
    brightBlack: SZ.base1,
    brightRed: SZ.orange,
    brightGreen: SZ.base1,
    brightYellow: SZ.base0,
    brightBlue: SZ.base01,
    brightMagenta: SZ.violet,
    brightCyan: SZ.base00,
    brightWhite: SZ.base02,
  },
} as const;

const DARK_QUERY = "(prefers-color-scheme: dark)";

/**
 * OS preference, used only to resolve the "System" theme.
 *
 * Defaults to dark when `matchMedia` is unavailable (jsdom in tests, older
 * browsers): that matches the palette the terminal shipped with.
 */
function prefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return true;
  }
  return window.matchMedia(DARK_QUERY).matches;
}

export function terminalThemeFor(dark: boolean, theme?: string) {
  if (theme === "solarized-dark" || theme === "solarized-light") {
    return SOLARIZED_THEMES[theme];
  }
  return dark ? TERMINAL_THEMES.dark : TERMINAL_THEMES.light;
}

/** The palette matching whatever theme the app is currently showing. */
function currentTerminalTheme() {
  const t = readStoredTheme();
  return terminalThemeFor(themeIsDark(t, prefersDark()), t);
}

/**
 * Renders a `PaneKind: "terminal"` pane: the provider's real interactive
 * TUI, hosted on a pty by the CLI and streamed here as raw bytes.
 *
 * Must be loaded with `ssr: false` — xterm.js touches `document` at import
 * time and Next would fail to prerender it.
 */
export function TerminalPane({
  paneId,
  visible = true,
  inputDisabledReason,
}: {
  paneId: number;
  /**
   * Whether this pane is the one on screen. Tabs are hidden with
   * `display: none` rather than unmounted, and the browser blurs whatever
   * had focus inside a hidden subtree, so the terminal needs telling when it
   * comes back. Defaults to true for callers that mount and unmount instead.
   */
  visible?: boolean;
  /**
   * Why this pane cannot take input now: its machine is not running the
   * project, or this viewer may not use that machine (`describeTabHosts`).
   * The terminal still attaches and shows the retained screen, but sends no
   * keystrokes and no sizes while this is set. The server can only refuse
   * them, and each refusal comes back as an error toast: one per keystroke,
   * and two just for opening the tab.
   */
  inputDisabledReason?: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const renderStateRef = useRef(createTerminalRenderState());
  // Whether the emulator holds output since it was last reset: a tab that
  // cannot be used says it shows retained output only when it does.
  const shownRef = useRef(false);
  const [lifecycleView, setLifecycleView] = useState<{
    lifecycle?: TerminalLifecycle;
    status?: string;
    shown?: boolean;
  }>({ lifecycle: undefined });

  // Snapshot/live reconciliation state lives in a ref so reconnects do not
  // tear down the terminal (which would drop focus and scroll position).
  const lastSizeRef = useRef<{ cols: number; rows: number }>({ cols: 0, rows: 0 });

  // Read by `applyFit` and the input handler instead of being captured:
  // adding it to their dependencies would recreate the terminal, and drop its
  // scrollback, whenever the pane's machine stops or starts.
  const inputDisabledRef = useRef(Boolean(inputDisabledReason));
  const wasInputDisabledRef = useRef(Boolean(inputDisabledReason));

  const attachTerminal = useStore((s) => s.attachTerminal);
  const sendTerminalInput = useStore((s) => s.sendTerminalInput);
  const sendTerminalResize = useStore((s) => s.sendTerminalResize);
  const connected = useStore((s) => s.connected);
  const pasteTerminalImage = useStore((s) => s.pasteTerminalImage);
  const imagePasteNegotiated = useStore((s) =>
    Boolean(s.negotiatedCapabilities?.has(TERMINAL_IMAGE_PASTE_CAPABILITY)));
  // Subscribing to the theme is what makes the *picker* reach the terminal.
  // Watching matchMedia alone only caught OS changes, so choosing Solarized
  // left the terminal on the old palette until the OS happened to flip.
  const { theme, isDark } = useTheme();

  // Repaint whenever the resolved theme changes, for as long as the pane is
  // mounted.
  // Repainting in place beats recreating the terminal: the hosted TUI owns the
  // screen and would not know to redraw, so a rebuild would leave a blank pane
  // until the user pressed a key.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = terminalThemeFor(isDark, theme);
    // The WebGL renderer caches glyphs with their colours baked in, so a theme
    // swap alone can leave the old palette on screen until something else
    // invalidates those cells.
    term.refresh(0, term.rows - 1);
    // Repainting in place beats recreating the terminal: the hosted TUI owns
    // the screen and would not know to redraw, so a rebuild would leave a blank
    // pane until the user pressed a key.
  }, [theme, isDark]);

  /** Fit to the container and report the size when it actually changed. */
  const applyFit = useCallback(() => {
    const container = containerRef.current;
    const term = termRef.current;
    const fit = fitRef.current;
    if (!container || !term || !fit) return;
    // A hidden tab measures 0x0; fitting to that would send a degenerate
    // size to the pty and make the TUI redraw at one column.
    if (container.clientWidth === 0 || container.clientHeight === 0) return;
    try {
      fit.fit();
    } catch {
      return;
    }
    // Fitted locally, but not reported: the server would refuse the size.
    // It goes out once the pane can take input again (below).
    if (inputDisabledRef.current) return;
    const { cols, rows } = term;
    if (cols !== lastSizeRef.current.cols || rows !== lastSizeRef.current.rows) {
      lastSizeRef.current = { cols, rows };
      sendTerminalResize(paneId, cols, rows);
    }
  }, [paneId, sendTerminalResize]);

  // A layout effect, so the flag changes before any ResizeObserver callback
  // can see it: the refusal banner that arrives with it resizes the terminal
  // in the same frame, and that size must not go out.
  useLayoutEffect(() => {
    const disabled = Boolean(inputDisabledReason);
    inputDisabledRef.current = disabled;
    const wasDisabled = wasInputDisabledRef.current;
    wasInputDisabledRef.current = disabled;
    if (disabled || !wasDisabled) return;
    // Usable again: the size was withheld meanwhile, and the instance that
    // just started may have a default-size pty, as after a reconnect below.
    lastSizeRef.current = { cols: 0, rows: 0 };
    applyFit();
  }, [inputDisabledReason, applyFit]);

  // Images pasted or dropped into the terminal. The status says what
  // happened to them: an image is never pasted silently and never resent.
  // An upload that takes longer than a moment covers the terminal (see
  // `TerminalImageCover`), and so does a failure, until it is dismissed; a
  // quick paste only shows "Image attached" in the corner.
  const [imageStatus, setImageStatus] = useState<ImageStatus | null>(null);
  const [imageCover, setImageCover] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const imageStatusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const imageCoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const imageAbortRef = useRef<AbortController | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const showImageStatus = useCallback((status: ImageStatus | null, clearAfterMs?: number) => {
    if (imageStatusTimerRef.current) clearTimeout(imageStatusTimerRef.current);
    imageStatusTimerRef.current = null;
    setImageStatus(status);
    if (status && clearAfterMs) {
      imageStatusTimerRef.current = setTimeout(() => setImageStatus(null), clearAfterMs);
    }
  }, []);
  const hideImageCover = useCallback(() => {
    if (imageCoverTimerRef.current) clearTimeout(imageCoverTimerRef.current);
    imageCoverTimerRef.current = null;
    setImageCover(false);
  }, []);
  /** A failure covers the terminal until it is dismissed, so it cannot be
   *  missed. */
  const showImageError = useCallback((text: string) => {
    if (imageCoverTimerRef.current) clearTimeout(imageCoverTimerRef.current);
    imageCoverTimerRef.current = null;
    showImageStatus({ tone: "error", text });
    setImageCover(true);
  }, [showImageStatus]);
  const dismissImageError = useCallback(() => {
    showImageStatus(null);
    hideImageCover();
    termRef.current?.focus();
  }, [showImageStatus, hideImageCover]);
  // An upload still going when the tab goes away is left to finish: it is
  // never pasted, and cancelling it would close the page's connection.
  useEffect(() => () => {
    if (imageStatusTimerRef.current) clearTimeout(imageStatusTimerRef.current);
    if (imageCoverTimerRef.current) clearTimeout(imageCoverTimerRef.current);
  }, []);
  // A key pressed in this tab dismisses a failure, and still reaches the
  // terminal. Only this tab's keys: visited tabs stay mounted while hidden,
  // and typing in another must not dismiss a failure nobody has seen. A
  // modifier alone (switching windows, say) dismisses nothing. Caught in the
  // capture phase, since xterm stops the keys it handles.
  const imageErrorShown = imageCover && imageStatus?.tone === "error";
  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!imageErrorShown || !wrapper) return;
    const onKey = (event: KeyboardEvent) => {
      if (MODIFIER_KEYS.has(event.key)) return;
      dismissImageError();
    };
    wrapper.addEventListener("keydown", onKey, true);
    return () => wrapper.removeEventListener("keydown", onKey, true);
  }, [imageErrorShown, dismissImageError]);

  // Read by the listeners the terminal-lifetime effect installs, so neither
  // changing recreates the terminal.
  const inputDisabledReasonRef = useRef(inputDisabledReason);
  inputDisabledReasonRef.current = inputDisabledReason;
  const imagePasteNegotiatedRef = useRef(imagePasteNegotiated);
  imagePasteNegotiatedRef.current = imagePasteNegotiated;
  const imageBusyRef = useRef(false);
  const imageQueueRef = useRef<File[]>([]);
  /** Cancel the image being sent and the ones waiting behind it. */
  const cancelImages = useCallback(() => {
    imageQueueRef.current = [];
    imageAbortRef.current?.abort();
  }, []);

  /** Send images to the tab's machine one at a time and paste the text each
   *  answer carries, as if the person had pasted the saved file's path. The
   *  agent attaches it then, as it does a path pasted in a local terminal.
   *  Images go one at a time, in the order they were pasted or dropped. */
  const sendImages = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    const disabled = inputDisabledReasonRef.current;
    if (disabled) {
      showImageError(disabled);
      return;
    }
    if (!imagePasteNegotiatedRef.current) {
      showImageError(TERMINAL_IMAGE_TEXTS.serverCannot);
      return;
    }
    // An image pasted while another is being sent waits its turn behind it.
    imageQueueRef.current.push(...files);
    if (imageBusyRef.current) {
      showImageStatus({
        tone: "busy",
        text: `${TERMINAL_IMAGE_TEXTS.uploading} (${imageQueueRef.current.length} more waiting)`,
      });
      return;
    }
    imageBusyRef.current = true;
    // A quick paste never covers the terminal; one still going after a
    // second does.
    hideImageCover();
    imageCoverTimerRef.current = setTimeout(() => {
      imageCoverTimerRef.current = null;
      setImageCover(true);
    }, TERMINAL_IMAGE_COVER_DELAY_MS);
    try {
      let attached = 0;
      for (let file = imageQueueRef.current.shift(); file; file = imageQueueRef.current.shift()) {
        // Counted when shown, so an image pasted meanwhile is included.
        const busy = (text: string, progress?: number) => {
          const waiting = imageQueueRef.current.length;
          showImageStatus({
            tone: "busy",
            text: waiting > 0 ? `${text} (${waiting} more waiting)` : text,
            progress,
          });
        };
        busy(TERMINAL_IMAGE_TEXTS.uploading, 0);
        const abort = new AbortController();
        imageAbortRef.current = abort;
        const result = await pasteTerminalImage(paneId, file, {
          onProgress: (fraction) => busy(uploadingText(fraction), fraction),
          signal: abort.signal,
        });
        if (imageAbortRef.current === abort) imageAbortRef.current = null;
        const term = termRef.current;
        if (result.status === "cancelled") {
          // Asked for, so it needs no dismissing.
          imageQueueRef.current = [];
          hideImageCover();
          showImageStatus({ tone: "notice", text: TERMINAL_IMAGE_TEXTS.cancelled }, 3000);
          termRef.current?.focus();
          return;
        }
        if (result.status !== "saved") {
          // The first image that is not saved stops the ones behind it.
          imageQueueRef.current = [];
          showImageError(terminalImageResultMessage(result));
          return;
        }
        if (!term || inputDisabledRef.current) {
          imageQueueRef.current = [];
          showImageError(
            inputDisabledReasonRef.current
              ? `${TERMINAL_IMAGE_TEXTS.savedNotPasted} ${inputDisabledReasonRef.current}`
              : TERMINAL_IMAGE_TEXTS.savedNotPasted,
          );
          return;
        }
        // Separate consecutive images so each path is read on its own.
        term.paste(attached > 0 ? ` ${result.pasteText}` : result.pasteText);
        attached += 1;
      }
      hideImageCover();
      showImageStatus({
        tone: "done",
        text: attached > 1 ? `${attached} images attached` : TERMINAL_IMAGE_TEXTS.saved,
      }, 2500);
      termRef.current?.focus();
    } finally {
      imageBusyRef.current = false;
      if (imageCoverTimerRef.current) clearTimeout(imageCoverTimerRef.current);
      imageCoverTimerRef.current = null;
    }
  }, [paneId, pasteTerminalImage, showImageStatus, showImageError, hideImageCover]);
  const sendImagesRef = useRef(sendImages);
  sendImagesRef.current = sendImages;

  // Terminal lifetime: created once per pane, torn down on unmount.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      convertEol: false,
      cursorBlink: true,
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, "Cascadia Mono", "Roboto Mono", monospace',
      fontSize: 13,
      // The hosted TUI owns the screen and scrolls itself; a large xterm
      // scrollback would just fight an alt-screen app.
      scrollback: 1000,
      theme: currentTerminalTheme(),
    });
    const fit = new FitAddon();
    const clipboard = new ClipboardAddon(
      undefined,
      new WriteOnlyTerminalClipboardProvider(),
    );
    term.loadAddon(fit);
    term.loadAddon(clipboard);
    term.open(container);
    termRef.current = term;
    fitRef.current = fit;

    // WebGL is a big win for full-screen repaints but is unavailable on
    // some browsers/GPUs (and in jsdom). The DOM renderer is a correct
    // fallback, so a failure here isn't worth surfacing.
    let disposed = false;
    void (async () => {
      try {
        const { WebglAddon } = await import("@xterm/addon-webgl");
        if (disposed) return;
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => webgl.dispose());
        term.loadAddon(webgl);
      } catch {
        /* DOM renderer already active */
      }
    })();

    const unsubscribe = subscribeTerminal(paneId, (event: TerminalEvent) => {
      const accepted = applyTerminalEvent(renderStateRef.current, event, {
        write: (bytes) => {
          if (bytes.length > 0) shownRef.current = true;
          term.write(bytes);
        },
        reset: () => {
          shownRef.current = false;
          term.reset();
        },
      });
      // Output remains entirely outside React. Only low-frequency lifecycle
      // changes update component state to render or clear the status banner.
      if (accepted && event.kind !== "output") {
        setLifecycleView({
          lifecycle: renderStateRef.current.lifecycle,
          status: renderStateRef.current.status,
          shown: shownRef.current,
        });
      }
    });

    // Keystrokes for a pane that cannot take input are dropped here; the
    // reason is shown beside the terminal.
    const onData = term.onData((data) => {
      if (!inputDisabledRef.current) sendTerminalInput(paneId, data);
    });
    term.attachCustomKeyEventHandler((event) =>
      handleTerminalClipboardKey(event, term.hasSelection()),
    );

    // A paste that carries only an image (a screenshot, an image copied from
    // a page) is sent to the tab's machine instead of being dropped: xterm
    // reads text only, so it would paste nothing. Caught in the capture
    // phase, before xterm's own listener on its textarea. A paste with text
    // stays xterm's, as before.
    const onPaste = (event: ClipboardEvent) => {
      if (!pasteCarriesOnlyImages(event.clipboardData)) return;
      event.preventDefault();
      event.stopPropagation();
      void sendImagesRef.current(imageFilesOf(event.clipboardData));
    };
    // A file dropped on the page would otherwise be opened by the browser in
    // place of the app.
    const onDragOver = (event: DragEvent) => {
      if (!dragCarriesFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setDragActive(true);
    };
    const onDragLeave = (event: DragEvent) => {
      if (event.relatedTarget instanceof Node && container.contains(event.relatedTarget)) return;
      setDragActive(false);
    };
    const onDrop = (event: DragEvent) => {
      if (!dragCarriesFiles(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      setDragActive(false);
      const images = imageFilesOf(event.dataTransfer);
      if (images.length === 0) {
        showImageError(TERMINAL_IMAGE_TEXTS.dropOnlyImages);
        return;
      }
      void sendImagesRef.current(images);
    };
    container.addEventListener("paste", onPaste, true);
    container.addEventListener("dragover", onDragOver);
    container.addEventListener("dragleave", onDragLeave);
    container.addEventListener("drop", onDrop);

    const observer = new ResizeObserver(() => applyFit());
    observer.observe(container);
    applyFit();
    term.focus();

    return () => {
      disposed = true;
      container.removeEventListener("paste", onPaste, true);
      container.removeEventListener("dragover", onDragOver);
      container.removeEventListener("dragleave", onDragLeave);
      container.removeEventListener("drop", onDrop);
      observer.disconnect();
      unsubscribe();
      onData.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [paneId, sendTerminalInput, applyFit, showImageError]);

  // Restore focus when this pane becomes the visible one.
  //
  // Visited tabs stay mounted and are merely hidden, which is deliberate:
  // unmounting would tear down the xterm instance and force a re-attach,
  // losing scrollback. But hiding a subtree blurs whatever had focus inside
  // it, and the mount effect above runs once per pane — so returning to a
  // tab you had already opened left focus on the document body and typing
  // went nowhere. The same applied to the terminal/conversation toggle,
  // which hides the terminal the same way.
  const wasVisibleRef = useRef(visible);
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = visible;
    // Only on the edge. Focusing on every render would fight the user
    // clicking into the composer, a dialog, or the tab bar itself.
    if (!visible || wasVisible) return;
    termRef.current?.focus();
  }, [visible]);

  // (Re)attach whenever the socket comes up. The pty kept running on the
  // CLI across a dropped browser connection, so replaying the server's
  // scrollback is what restores the screen.
  useEffect(() => {
    if (!connected) return;
    renderStateRef.current.snapshotSeen = false;
    renderStateRef.current.pending = [];
    attachTerminal(paneId);
    // Re-send the size: the CLI may have restarted with a default pty.
    lastSizeRef.current = { cols: 0, rows: 0 };
    applyFit();
  }, [connected, paneId, attachTerminal, applyFit]);

  const lifecycleBanner = terminalLifecycleBanner(
    lifecycleView.lifecycle,
    lifecycleView.status,
    Boolean(inputDisabledReason),
    lifecycleView.shown,
  );

  return (
    // The wrapper must track the xterm theme, or a light terminal sits inside
    // a black frame wherever the padding shows through. Tailwind's `dark:`
    // runs in `media` mode here, so it follows the same signal the palette
    // above does and the two cannot disagree.
    <div ref={wrapperRef} className="relative flex h-full w-full flex-col bg-white dark:bg-[#0a0a0a]">
      {lifecycleBanner && (
        <div className="border-b border-neutral-300 bg-neutral-100 px-3 py-1.5 text-xs text-amber-700 dark:border-neutral-700 dark:bg-neutral-900 dark:text-amber-400">
          {lifecycleBanner}
        </div>
      )}
      {/* The title explains, where the typing happens, why keys do nothing. */}
      <div ref={containerRef} title={inputDisabledReason} className="min-h-0 flex-1 overflow-hidden p-1" />
      {imageCover && imageStatus && (imageStatus.tone === "busy" || imageStatus.tone === "error") ? (
        <TerminalImageCover
          palette={terminalThemeFor(isDark, theme)}
          status={imageStatus}
          onCancel={cancelImages}
          onDismiss={dismissImageError}
        />
      ) : (dragActive || (imageStatus && imageStatus.tone !== "busy" && imageStatus.tone !== "error")) && (
        <TerminalImageStatus
          palette={terminalThemeFor(isDark, theme)}
          tone={dragActive ? "busy" : imageStatus?.tone ?? "busy"}
          text={dragActive ? "Drop an image to attach it to the prompt" : imageStatus?.text ?? ""}
        />
      )}
    </div>
  );
}

/** What the image status shows. `notice` is neither good nor bad news,
 *  such as a cancelled paste. */
interface ImageStatus {
  tone: "busy" | "done" | "error" | "notice";
  text: string;
  /** The share of the upload sent, 0 to 1, while one is under way. */
  progress?: number;
}

/** How long an image is sent before its upload covers the terminal. A
 *  paste that is quicker only shows "Image attached". */
const TERMINAL_IMAGE_COVER_DELAY_MS = 1000;

/** Keys that, pressed alone, do not dismiss a failure. */
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn"]);

/** The colour of a status's border, dot and bar. */
function imageStatusAccent(palette: ReturnType<typeof terminalThemeFor>, tone: ImageStatus["tone"]): string {
  switch (tone) {
    case "error":
      return palette.red;
    case "done":
      return palette.green;
    case "notice":
      return palette.brightBlack;
    case "busy":
      return palette.blue;
  }
}

/**
 * An image upload that takes more than a moment, or a paste that failed,
 * covering the whole terminal so it cannot be missed.
 *
 * The terminal stays dimly visible behind it, dimmed as the app's dialogs
 * dim the page, and keys still reach it: the backdrop lets clicks through to
 * the terminal while an image uploads, and only the card in the middle takes
 * them. Typing is not blocked, because Esc
 * and Ctrl+C must still reach the agent; instead the card asks the person to
 * wait before pressing Enter, since text sent now would reach the agent
 * before the image's path.
 *
 * Cancel stops the image and any waiting behind it. A failure stays until a
 * click or a key dismisses it.
 */
function TerminalImageCover({
  palette,
  status,
  onCancel,
  onDismiss,
}: {
  palette: ReturnType<typeof terminalThemeFor>;
  status: ImageStatus;
  onCancel: () => void;
  onDismiss: () => void;
}) {
  const failed = status.tone === "error";
  const accent = imageStatusAccent(palette, status.tone);
  const share = status.progress === undefined ? undefined : Math.min(1, Math.max(0, status.progress));
  return (
    <div
      data-testid="terminal-image-cover"
      className={`absolute inset-0 z-10 flex items-center justify-center bg-black/40 p-4 ${failed ? "" : "pointer-events-none"}`}
      onClick={failed ? onDismiss : undefined}
    >
      <div
        className="pointer-events-auto w-[28rem] max-w-full rounded-xl border-2 px-6 py-5 text-base shadow-2xl"
        style={{ background: palette.background, color: palette.foreground, borderColor: accent }}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <span aria-hidden className="mt-2 inline-block h-3 w-3 shrink-0 rounded-full" style={{ background: accent }} />
          <span role="status" aria-live="polite" data-testid="terminal-image-status" className="font-medium leading-snug">
            {status.text}
          </span>
        </div>
        {!failed && share !== undefined && (
          <div
            aria-hidden
            data-testid="terminal-image-progress"
            className="mt-4 h-2.5 w-full overflow-hidden rounded-full"
            style={{ background: palette.selectionBackground }}
          >
            <div
              className="h-full rounded-full transition-[width] duration-200"
              style={{ width: `${Math.floor(share * 100)}%`, background: accent }}
            />
          </div>
        )}
        <div className="mt-4 flex items-center justify-between gap-3 text-sm">
          <span style={{ color: palette.brightBlack }}>
            {failed ? "Press any key or click to dismiss." : TERMINAL_IMAGE_TEXTS.waitBeforeEnter}
          </span>
          <button
            type="button"
            data-testid={failed ? "terminal-image-dismiss" : "terminal-image-cancel"}
            className="shrink-0 rounded-md border px-3 py-1.5 font-medium"
            style={{ borderColor: accent, color: palette.foreground }}
            onClick={failed ? onDismiss : onCancel}
          >
            {failed ? "Dismiss" : "Cancel"}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * A short status over the terminal's top right corner: "Image attached",
 * "Cancelled", or the drop hint while an image is dragged over the
 * terminal. Uploads and failures use `TerminalImageCover` instead. Its
 * colours are the terminal's own for the current theme: the terminal's
 * background and text, with its blue (drag), green (attached) or grey
 * (cancelled) as the border. So it reads in every theme, Solarized included,
 * and matches the terminal under it.
 */
function TerminalImageStatus({
  palette,
  tone,
  text,
}: {
  palette: ReturnType<typeof terminalThemeFor>;
  tone: ImageStatus["tone"];
  text: string;
}) {
  const accent = imageStatusAccent(palette, tone);
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="terminal-image-status"
      className="pointer-events-none absolute right-4 top-3 z-10 w-[22rem] max-w-[calc(100%-2rem)] rounded-lg border-2 px-4 py-3 text-sm font-medium leading-snug shadow-lg"
      style={{ background: palette.background, color: palette.foreground, borderColor: accent }}
    >
      <div className="flex items-start gap-2">
        <span aria-hidden className="mt-1.5 inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: accent }} />
        <span>{text}</span>
      </div>
    </div>
  );
}

export default TerminalPane;
