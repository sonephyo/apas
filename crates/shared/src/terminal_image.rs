//! Pasting an image into a terminal tab: the wire contract.
//!
//! In a local terminal, Claude Code and Codex take an image from the
//! clipboard (Ctrl+V) or from a pasted image path, and attach it to the
//! prompt as `[Image #1]`. A web terminal tab runs the agent on another
//! machine, whose clipboard is not the person's, so the browser sends the
//! image instead: the tab's machine saves it to a private file and answers
//! with the text to paste, which is that file's path. The browser pastes that
//! text into the terminal as any paste, and the agent attaches the image the
//! way it does for a path pasted locally.
//!
//! The image goes to the instance that runs the tab and to no other, as the
//! tab's keystrokes do. The server checks the image before forwarding it, and
//! the tab's CLI checks it again before writing anything.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// A project instance (CLI) can save an image pasted into one of its terminal
/// tabs and answer with [`crate::CliToServer::TerminalImagePasteReceipt`].
/// A viewer advertises the same name to say it understands
/// [`crate::ServerToWeb::TerminalImagePasteReceipt`]; the server sends that
/// frame only to a connection that negotiated it, because older native builds
/// drop their socket on a frame type their schema lacks.
pub const TERMINAL_IMAGE_PASTE_CAPABILITY: &str = "terminal_image_paste_v1";

/// Largest image that can be pasted, in bytes, before base64. A screenshot of
/// a large display is a few megabytes as PNG.
pub const TERMINAL_IMAGE_MAX_BYTES: usize = 10 * 1024 * 1024;

/// Longest request id a viewer may send.
pub const TERMINAL_IMAGE_REQUEST_ID_MAX_BYTES: usize = 128;

/// The image formats Claude Code and Codex attach from a pasted path.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TerminalImageFormat {
    Png,
    Jpeg,
    Gif,
    Webp,
}

impl TerminalImageFormat {
    pub const ALL: [Self; 4] = [Self::Png, Self::Jpeg, Self::Gif, Self::Webp];

    /// The format a browser's MIME type names, ignoring case and parameters.
    /// `image/jpg` is accepted, because some browsers and tools write it.
    pub fn from_mime_type(mime_type: &str) -> Option<Self> {
        let essence = mime_type
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        match essence.as_str() {
            "image/png" => Some(Self::Png),
            "image/jpeg" | "image/jpg" => Some(Self::Jpeg),
            "image/gif" => Some(Self::Gif),
            "image/webp" => Some(Self::Webp),
            _ => None,
        }
    }

    pub fn mime_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Gif => "image/gif",
            Self::Webp => "image/webp",
        }
    }

    /// The file extension the saved image gets. The agents decide from the
    /// extension that a pasted path is an image.
    pub fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpg",
            Self::Gif => "gif",
            Self::Webp => "webp",
        }
    }

    /// The format the bytes themselves are in, read from their signature.
    pub fn sniff(bytes: &[u8]) -> Option<Self> {
        if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            Some(Self::Png)
        } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
            Some(Self::Jpeg)
        } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
            Some(Self::Gif)
        } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
            Some(Self::Webp)
        } else {
            None
        }
    }
}

/// How the tab's instance answered one pasted image.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TerminalImagePasteOutcome {
    /// The image is saved on the tab's machine; `paste_text` is what to paste.
    Saved,
    /// Nothing was saved, for the reason given.
    Refused,
    /// No answer in time. The image may have been saved; nothing was pasted.
    /// A client never sends it again by itself.
    Uncertain,
}

/// Why a pasted image is refused before anything is written. The texts are
/// shown to the person as they are.
pub const TERMINAL_IMAGE_EMPTY: &str = "The pasted image is empty.";
pub const TERMINAL_IMAGE_TOO_LARGE: &str = "The pasted image is larger than 10 MB.";
pub const TERMINAL_IMAGE_UNSUPPORTED: &str =
    "Only PNG, JPEG, GIF and WebP images can be pasted into a terminal tab.";

/// Check a pasted image and say which format it is in.
///
/// The bytes decide the format; the declared MIME type only has to name one
/// of the supported formats. Browsers label clipboard images inconsistently
/// (a JPEG copied from one page arrives as `image/png` from another), and the
/// saved file is named after what it really is, so a mismatch is not refused.
pub fn check_terminal_image(mime_type: &str, bytes: &[u8]) -> Result<TerminalImageFormat, String> {
    if bytes.is_empty() {
        return Err(TERMINAL_IMAGE_EMPTY.to_string());
    }
    if bytes.len() > TERMINAL_IMAGE_MAX_BYTES {
        return Err(TERMINAL_IMAGE_TOO_LARGE.to_string());
    }
    if TerminalImageFormat::from_mime_type(mime_type).is_none() {
        return Err(TERMINAL_IMAGE_UNSUPPORTED.to_string());
    }
    TerminalImageFormat::sniff(bytes).ok_or_else(|| TERMINAL_IMAGE_UNSUPPORTED.to_string())
}

/// The longest base64 text that can carry [`TERMINAL_IMAGE_MAX_BYTES`], with
/// padding. A longer payload is refused without decoding it.
pub const fn terminal_image_max_base64_len() -> usize {
    TERMINAL_IMAGE_MAX_BYTES.div_ceil(3) * 4
}

/// Whether a viewer's request id can be used.
pub fn is_valid_terminal_image_request_id(request_id: &str) -> bool {
    !request_id.is_empty()
        && request_id.len() <= TERMINAL_IMAGE_REQUEST_ID_MAX_BYTES
        && request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
}

/// The text to paste for a saved image: its absolute path, with every
/// character a shell would split or expand escaped by a backslash, which is
/// how a terminal pastes a file dragged onto it. Claude Code and Codex both
/// read such a path as the file it names and attach the image.
pub fn terminal_image_paste_text(path: &str) -> String {
    let mut text = String::with_capacity(path.len());
    for character in path.chars() {
        let plain = character.is_ascii_alphanumeric()
            || matches!(
                character,
                '/' | '.' | '_' | '-' | '+' | ',' | '@' | '%' | ':' | '='
            );
        if !plain {
            text.push('\\');
        }
        text.push(character);
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10, b'J', b'F'];
    const GIF: &[u8] = b"GIF89a\x01\0\x01\0";
    const WEBP: &[u8] = b"RIFF\x24\0\0\0WEBPVP8 ";

    #[test]
    fn sniffs_every_supported_format_from_its_signature() {
        assert_eq!(
            TerminalImageFormat::sniff(PNG),
            Some(TerminalImageFormat::Png)
        );
        assert_eq!(
            TerminalImageFormat::sniff(JPEG),
            Some(TerminalImageFormat::Jpeg)
        );
        assert_eq!(
            TerminalImageFormat::sniff(GIF),
            Some(TerminalImageFormat::Gif)
        );
        assert_eq!(
            TerminalImageFormat::sniff(b"GIF87a.."),
            Some(TerminalImageFormat::Gif)
        );
        assert_eq!(
            TerminalImageFormat::sniff(WEBP),
            Some(TerminalImageFormat::Webp)
        );
    }

    #[test]
    fn does_not_sniff_other_files_as_images() {
        for bytes in [
            &b""[..],
            b"hello",
            b"%PDF-1.7",
            b"<svg xmlns='http://www.w3.org/2000/svg'/>",
            b"RIFF\x24\0\0\0WAVEfmt ",
            b"\x89PNG",
            b"RIFF",
        ] {
            assert_eq!(TerminalImageFormat::sniff(bytes), None, "{bytes:?}");
        }
    }

    #[test]
    fn reads_mime_types_without_case_or_parameters() {
        assert_eq!(
            TerminalImageFormat::from_mime_type("IMAGE/PNG"),
            Some(TerminalImageFormat::Png)
        );
        assert_eq!(
            TerminalImageFormat::from_mime_type("image/jpg"),
            Some(TerminalImageFormat::Jpeg)
        );
        assert_eq!(
            TerminalImageFormat::from_mime_type("image/webp; charset=binary"),
            Some(TerminalImageFormat::Webp)
        );
        for other in ["image/svg+xml", "image/bmp", "text/plain", "", "image/"] {
            assert_eq!(TerminalImageFormat::from_mime_type(other), None, "{other}");
        }
    }

    #[test]
    fn every_format_round_trips_through_its_mime_type_and_has_an_extension() {
        for format in TerminalImageFormat::ALL {
            assert_eq!(
                TerminalImageFormat::from_mime_type(format.mime_type()),
                Some(format)
            );
            assert!(!format.extension().is_empty());
        }
    }

    #[test]
    fn the_bytes_decide_the_format_when_the_label_disagrees() {
        assert_eq!(
            check_terminal_image("image/png", JPEG),
            Ok(TerminalImageFormat::Jpeg)
        );
    }

    #[test]
    fn refuses_empty_oversized_unlabelled_and_unrecognised_images() {
        assert_eq!(
            check_terminal_image("image/png", b""),
            Err(TERMINAL_IMAGE_EMPTY.to_string())
        );
        let mut big = PNG.to_vec();
        big.resize(TERMINAL_IMAGE_MAX_BYTES + 1, 0);
        assert_eq!(
            check_terminal_image("image/png", &big),
            Err(TERMINAL_IMAGE_TOO_LARGE.to_string())
        );
        assert_eq!(
            check_terminal_image("image/svg+xml", PNG),
            Err(TERMINAL_IMAGE_UNSUPPORTED.to_string())
        );
        assert_eq!(
            check_terminal_image("image/png", b"not an image"),
            Err(TERMINAL_IMAGE_UNSUPPORTED.to_string())
        );
    }

    #[test]
    fn accepts_an_image_of_exactly_the_largest_size() {
        let mut exact = PNG.to_vec();
        exact.resize(TERMINAL_IMAGE_MAX_BYTES, 0);
        assert_eq!(
            check_terminal_image("image/png", &exact),
            Ok(TerminalImageFormat::Png)
        );
    }

    #[test]
    fn the_base64_limit_fits_the_largest_image_and_nothing_larger() {
        let limit = terminal_image_max_base64_len();
        assert_eq!(limit % 4, 0);
        assert!(limit >= TERMINAL_IMAGE_MAX_BYTES * 4 / 3);
        assert!((limit / 4) * 3 < TERMINAL_IMAGE_MAX_BYTES + 3);
    }

    #[test]
    fn request_ids_are_short_and_plain() {
        assert!(is_valid_terminal_image_request_id(
            "img-0b6c1f4e-2b3a-4c5d-8e9f-001122334455"
        ));
        assert!(!is_valid_terminal_image_request_id(""));
        assert!(!is_valid_terminal_image_request_id(
            &"a".repeat(TERMINAL_IMAGE_REQUEST_ID_MAX_BYTES + 1)
        ));
        assert!(!is_valid_terminal_image_request_id("has space"));
        assert!(!is_valid_terminal_image_request_id("new\nline"));
    }

    #[test]
    fn paste_text_leaves_an_ordinary_path_as_it_is() {
        let path =
            "/var/tmp/apas-pasted-images-1000/4907fd53/pane-3/paste-20261221-063155-1a2b3c4d.png";
        assert_eq!(terminal_image_paste_text(path), path);
    }

    #[test]
    fn paste_text_escapes_what_a_shell_would_split_or_expand() {
        assert_eq!(
            terminal_image_paste_text("/Users/a b/Library/Application Support/x.png"),
            "/Users/a\\ b/Library/Application\\ Support/x.png"
        );
        assert_eq!(
            terminal_image_paste_text("/tmp/it's $HOME (1)*.png"),
            "/tmp/it\\'s\\ \\$HOME\\ \\(1\\)\\*.png"
        );
    }
}
