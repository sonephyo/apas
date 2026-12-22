//! Images pasted into terminal tabs, saved where the tab's agent can read
//! them.
//!
//! A web terminal tab's agent runs on this machine, and the person's clipboard
//! is in their browser. The browser sends the image; this module saves it to
//! a private file and answers with the text the browser pastes into the tab:
//! the file's path, which Claude Code and Codex attach as `[Image #N]`, as
//! they do for a path pasted in a local terminal.
//!
//! Where: `/var/tmp/apas-pasted-images-<uid>/<project>/pane-<id>/`. Host-local
//! on purpose: the home directory is NFS on the shared hosts, and the agent
//! that reads the file runs here. `/var/tmp` exists on Linux and macOS, and
//! its path has no space, so the pasted text is a plain path. Directories are
//! `0700` and must belong to this user and not be symlinks; files are created
//! exclusively with `0600`, so an existing file is never overwritten or
//! followed.
//!
//! How long: an agent reads the image when the path is pasted, and keeps it
//! in its own conversation. Each save removes this tab's images older than
//! [`RETENTION`] and all but its newest [`MAX_IMAGES_PER_TAB`].

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// How long a saved image is kept.
pub(crate) const RETENTION: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// How many saved images one tab keeps.
pub(crate) const MAX_IMAGES_PER_TAB: usize = 50;
/// Prefix of every saved file; pruning touches nothing else.
const FILE_PREFIX: &str = "paste-";

/// A saved image: where it is and what to paste for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SavedImage {
    pub path: PathBuf,
    pub paste_text: String,
}

/// The directory every saved image of this user goes under.
pub(crate) fn default_root() -> PathBuf {
    PathBuf::from("/var/tmp").join(format!("apas-pasted-images-{}", current_uid()))
}

#[cfg(unix)]
fn current_uid() -> u32 {
    // SAFETY: getuid has no preconditions and cannot fail.
    unsafe { libc::getuid() }
}

#[cfg(not(unix))]
fn current_uid() -> u32 {
    0
}

/// Save one pasted image for tab `pane_id` of `project`, under `root`.
///
/// The image is checked again here: the server checked it too, but this is
/// the side that writes it. `now` names the file and dates the pruning.
/// Every error is a sentence to show the person.
pub(crate) fn save_pasted_image(
    root: &Path,
    project: &str,
    pane_id: u32,
    mime_type: &str,
    bytes: &[u8],
    now: SystemTime,
) -> Result<SavedImage, String> {
    let format = shared::check_terminal_image(mime_type, bytes)?;
    let project = safe_component(project)
        .ok_or_else(|| "The project's identifier cannot name a folder.".to_string())?;
    let project_dir = root.join(project);
    let tab_dir = project_dir.join(format!("pane-{pane_id}"));
    for dir in [root, project_dir.as_path(), tab_dir.as_path()] {
        ensure_private_dir(dir).map_err(|error| {
            tracing::warn!(dir = %dir.display(), %error, "pasted-image folder refused");
            format!("The image could not be saved on this machine: {error}")
        })?;
    }
    let stamp = chrono::DateTime::<chrono::Utc>::from(now).format("%Y%m%d-%H%M%S");
    let unique = uuid::Uuid::new_v4().simple().to_string();
    let path = tab_dir.join(format!(
        "{FILE_PREFIX}{stamp}-{}.{}",
        &unique[..8],
        format.extension()
    ));
    write_new_private(&path, bytes).map_err(|error| {
        tracing::warn!(path = %path.display(), %error, "pasted image not written");
        format!("The image could not be saved on this machine: {error}")
    })?;
    prune(&tab_dir, now, Some(&path));
    let paste_text = shared::terminal_image_paste_text(&path.to_string_lossy());
    Ok(SavedImage { path, paste_text })
}

/// A path component made only of characters that cannot climb out of or
/// rename a folder. Project ids are UUIDs.
fn safe_component(value: &str) -> Option<&str> {
    (!value.is_empty()
        && value.len() <= 128
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.')))
    .then_some(value)
}

/// Create `dir` owner-only if it is missing; otherwise require that it is a
/// real directory of this user that nobody else can enter.
#[cfg(unix)]
fn ensure_private_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    match fs::symlink_metadata(dir) {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let mut builder = fs::DirBuilder::new();
            builder.mode(0o700);
            if let Err(error) = builder.create(dir) {
                if error.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(error);
                }
            }
        }
        Err(error) => return Err(error),
    }
    let metadata = fs::symlink_metadata(dir)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(std::io::Error::other(format!(
            "{} is not a plain folder",
            dir.display()
        )));
    }
    if metadata.uid() != current_uid() {
        return Err(std::io::Error::other(format!(
            "{} belongs to another user",
            dir.display()
        )));
    }
    if metadata.mode() & 0o077 != 0 {
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn ensure_private_dir(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dir)
}

/// Write `bytes` to a new file at `path`, readable by this user only. Fails
/// if anything already exists there, a symlink included.
fn write_new_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    let written = file.write_all(bytes).and_then(|()| file.sync_all());
    if written.is_err() {
        let _ = fs::remove_file(path);
    }
    written
}

/// Remove this tab's saved images older than [`RETENTION`] and all but the
/// newest [`MAX_IMAGES_PER_TAB`]. `keep` is never removed: it is the image
/// just saved, whose path is about to be pasted. Only regular files this
/// module named are touched, and a failure is logged and otherwise ignored.
pub(crate) fn prune(tab_dir: &Path, now: SystemTime, keep: Option<&Path>) {
    let Ok(entries) = fs::read_dir(tab_dir) else {
        return;
    };
    let mut images: Vec<(SystemTime, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().starts_with(FILE_PREFIX))
        .filter_map(|entry| {
            let metadata = entry.path().symlink_metadata().ok()?;
            metadata
                .is_file()
                .then(|| (metadata.modified().unwrap_or(now), entry.path()))
        })
        .collect();
    // Newest first, so everything past the limit is the oldest.
    images.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    for (index, (modified, path)) in images.iter().enumerate() {
        if keep == Some(path.as_path()) {
            continue;
        }
        let expired = now
            .duration_since(*modified)
            .is_ok_and(|age| age > RETENTION);
        if expired || index >= MAX_IMAGES_PER_TAB {
            if let Err(error) = fs::remove_file(path) {
                tracing::debug!(path = %path.display(), %error, "old pasted image not removed");
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
    const JPEG: &[u8] = &[0xFF, 0xD8, 0xFF, 0xE0, 0, 0x10];
    const PROJECT: &str = "4907fd53-0253-400b-a9ac-6c8709767a3e";

    fn root() -> (tempfile::TempDir, PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("apas-pasted-images-test");
        (temp, root)
    }

    fn mode(path: &Path) -> u32 {
        fs::symlink_metadata(path).unwrap().mode() & 0o777
    }

    #[test]
    fn saves_the_bytes_owner_only_under_the_tabs_own_folder() {
        let (_temp, root) = root();
        let saved =
            save_pasted_image(&root, PROJECT, 3, "image/png", PNG, SystemTime::now()).unwrap();
        assert_eq!(fs::read(&saved.path).unwrap(), PNG);
        assert_eq!(
            saved.path.parent().unwrap(),
            root.join(PROJECT).join("pane-3")
        );
        assert_eq!(saved.path.extension().unwrap(), "png");
        assert!(saved
            .path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(FILE_PREFIX));
        assert_eq!(mode(&saved.path), 0o600);
        for dir in [
            root.clone(),
            root.join(PROJECT),
            root.join(PROJECT).join("pane-3"),
        ] {
            assert_eq!(mode(&dir), 0o700, "{}", dir.display());
        }
        assert_eq!(fs::metadata(&saved.path).unwrap().uid(), current_uid());
    }

    #[test]
    fn the_paste_text_is_the_saved_path() {
        let (_temp, root) = root();
        let saved =
            save_pasted_image(&root, PROJECT, 3, "image/png", PNG, SystemTime::now()).unwrap();
        assert_eq!(
            saved.paste_text,
            shared::terminal_image_paste_text(&saved.path.to_string_lossy())
        );
        assert!(saved.paste_text.starts_with('/'));
    }

    #[test]
    fn names_the_file_after_what_the_bytes_are() {
        let (_temp, root) = root();
        let saved =
            save_pasted_image(&root, PROJECT, 3, "image/png", JPEG, SystemTime::now()).unwrap();
        assert_eq!(saved.path.extension().unwrap(), "jpg");
    }

    #[test]
    fn two_pastes_in_the_same_second_get_two_files() {
        let (_temp, root) = root();
        let now = SystemTime::now();
        let first = save_pasted_image(&root, PROJECT, 3, "image/png", PNG, now).unwrap();
        let second = save_pasted_image(&root, PROJECT, 3, "image/png", PNG, now).unwrap();
        assert_ne!(first.path, second.path);
        assert!(first.path.exists() && second.path.exists());
    }

    #[test]
    fn refuses_what_is_not_an_image_and_writes_nothing() {
        let (_temp, root) = root();
        let error = save_pasted_image(
            &root,
            PROJECT,
            3,
            "image/png",
            b"#!/bin/sh\n",
            SystemTime::now(),
        )
        .unwrap_err();
        assert_eq!(error, shared::TERMINAL_IMAGE_UNSUPPORTED);
        assert!(!root.exists());
    }

    #[test]
    fn refuses_a_project_id_that_would_leave_the_folder() {
        let (_temp, root) = root();
        for project in ["", "..", ".", "a/b", "../escape", "x y"] {
            assert!(
                save_pasted_image(&root, project, 3, "image/png", PNG, SystemTime::now()).is_err(),
                "{project:?}"
            );
        }
        assert!(!root.exists());
    }

    #[test]
    fn refuses_a_symlinked_folder() {
        let (temp, root) = root();
        let elsewhere = temp.path().join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &root).unwrap();
        let error =
            save_pasted_image(&root, PROJECT, 3, "image/png", PNG, SystemTime::now()).unwrap_err();
        assert!(error.contains("not a plain folder"), "{error}");
        assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 0);
    }

    #[test]
    fn tightens_a_folder_others_could_enter() {
        let (_temp, root) = root();
        fs::create_dir_all(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
        save_pasted_image(&root, PROJECT, 3, "image/png", PNG, SystemTime::now()).unwrap();
        assert_eq!(mode(&root), 0o700);
    }

    #[test]
    fn never_writes_through_an_existing_file() {
        let (temp, _root) = root();
        let target = temp.path().join("target");
        fs::write(&target, b"keep").unwrap();
        let link = temp.path().join("link.png");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(write_new_private(&link, PNG).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"keep");
    }

    #[test]
    fn pruning_removes_expired_images_and_keeps_the_newest() {
        let (_temp, root) = root();
        let dir = root.join(PROJECT).join("pane-3");
        fs::create_dir_all(&dir).unwrap();
        let now = SystemTime::now();
        let old = dir.join("paste-old.png");
        fs::write(&old, PNG).unwrap();
        let eight_days_ago = now - Duration::from_secs(8 * 24 * 60 * 60);
        fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(eight_days_ago)
            .unwrap();
        let other = dir.join("notes.txt");
        fs::write(&other, b"not ours").unwrap();
        let fresh = dir.join("paste-fresh.png");
        fs::write(&fresh, PNG).unwrap();
        prune(&dir, now, None);
        assert!(!old.exists(), "an image past retention is removed");
        assert!(fresh.exists());
        assert!(
            other.exists(),
            "files this module did not name are left alone"
        );
    }

    #[test]
    fn pruning_keeps_at_most_the_limit_and_never_the_image_just_saved() {
        let (_temp, root) = root();
        let dir = root.join(PROJECT).join("pane-3");
        fs::create_dir_all(&dir).unwrap();
        let now = SystemTime::now();
        let mut paths = Vec::new();
        for index in 0..(MAX_IMAGES_PER_TAB + 5) {
            let path = dir.join(format!("paste-{index:03}.png"));
            fs::write(&path, PNG).unwrap();
            let age = Duration::from_secs((MAX_IMAGES_PER_TAB + 5 - index) as u64);
            fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(now - age)
                .unwrap();
            paths.push(path);
        }
        // The oldest file stands in for the image just saved.
        let keep = paths[0].clone();
        prune(&dir, now, Some(&keep));
        let left = fs::read_dir(&dir).unwrap().count();
        assert_eq!(left, MAX_IMAGES_PER_TAB + 1);
        assert!(keep.exists());
        assert!(paths.last().unwrap().exists(), "the newest are kept");
        assert!(!paths[1].exists(), "the oldest past the limit go");
    }

    #[test]
    fn the_default_root_is_host_local_and_names_this_user() {
        let root = default_root();
        assert!(root.starts_with("/var/tmp"));
        assert!(root
            .to_string_lossy()
            .ends_with(&format!("apas-pasted-images-{}", current_uid())));
        assert!(!root.to_string_lossy().contains(' '));
    }
}
