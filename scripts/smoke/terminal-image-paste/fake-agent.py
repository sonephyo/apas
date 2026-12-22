#!/usr/bin/env python3
"""A stand-in for Claude Code's TUI, for the image-paste smoke test.

It does what Claude Code 2.1 and Codex 0.179 do with a pasted image path:
it turns on bracketed paste, and when a paste holds the shell-escaped path of
an image file, it reads that file and shows `[Image #N]`. It prints the
file's SHA-256 and mode, so the smoke test can tell that the very bytes the
browser sent were readable by the agent on the tab's machine.

APAS launches it as a Claude tab (`claude_path`), so it ignores the flags
APAS passes. It needs no network and no account.
"""
import hashlib
import os
import sys
import termios
import tty

MAGIC = (b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff", b"GIF87a", b"GIF89a")

if "--version" in sys.argv[1:]:
    print("0.0.0 (APAS smoke-test fake agent)")
    sys.exit(0)


def out(text):
    os.write(1, text.encode())


def split_escaped(text):
    """Split a pasted string on unescaped spaces, undoing backslash escapes."""
    words, word, escaped = [], "", False
    for ch in text:
        if escaped:
            word += ch
            escaped = False
        elif ch == "\\":
            escaped = True
        elif ch == " ":
            if word:
                words.append(word)
            word = ""
        else:
            word += ch
    if word:
        words.append(word)
    return words


def is_image(path):
    try:
        with open(path, "rb") as handle:
            head = handle.read(12)
    except OSError:
        return False
    return head.startswith(MAGIC) or (head[:4] == b"RIFF" and head[8:12] == b"WEBP")


def main():
    fd = 0
    saved = termios.tcgetattr(fd) if os.isatty(fd) else None
    if saved is not None:
        tty.setraw(fd)
    images = 0
    out("\x1b[?2004h")  # bracketed paste on, as Claude Code and Codex do
    out("fake-agent ready\r\nfake-agent> ")
    buffer = b""
    try:
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            buffer += chunk
            while True:
                start = buffer.find(b"\x1b[200~")
                if start < 0:
                    break
                end = buffer.find(b"\x1b[201~", start)
                if end < 0:
                    break
                pasted = buffer[start + 6:end].decode("utf-8", "replace")
                buffer = buffer[end + 6:]
                for word in split_escaped(pasted):
                    if is_image(word):
                        images += 1
                        with open(word, "rb") as handle:
                            digest = hashlib.sha256(handle.read()).hexdigest()
                        mode = oct(os.stat(word).st_mode & 0o777)
                        out(f"\r\n[Image #{images}] sha256={digest} mode={mode}\r\n")
                    else:
                        out(f"\r\n[Pasted text: {word}]\r\n")
                out("fake-agent> ")
            if b"\x03" in buffer or b"\x04" in buffer:
                break
            if b"\x1b[200~" not in buffer:
                buffer = b""
    finally:
        out("\x1b[?2004l")
        if saved is not None:
            termios.tcsetattr(fd, termios.TCSADRAIN, saved)


main()
