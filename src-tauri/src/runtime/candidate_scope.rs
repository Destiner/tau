//! Candidate-only checks, in addition to the caller's isolated ancestor checks.
use std::{
    fs,
    io::{BufRead, BufReader, Read},
    path::{Component, Path},
};

const DENIED: &str = "The candidate project or session is unsafe or unavailable.";
const HEADER_LIMIT: u64 = 64 * 1024;

fn plain_path(path: &Path) -> bool {
    path.is_absolute()
        && path
            .components()
            .all(|part| matches!(part, Component::RootDir | Component::Normal(_)))
        && path
            .components()
            .collect::<std::path::PathBuf>()
            .as_os_str()
            == path.as_os_str()
}

fn safe_name(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            !name.is_empty() && !name.contains([':', '\\']) && !name.chars().any(char::is_control)
        })
}

// An absent checkout must remain removable. Its session metadata lives in a
// separate directory; only an actual launch requires an existing checkout.
pub(crate) fn registration(data: &Path, path: &Path) -> Result<(), String> {
    let parent = data.join("projects");
    if plain_path(path)
        && safe_name(path)
        && path.parent() == Some(parent.as_path())
        && parent.canonicalize().as_deref().ok() == Some(parent.as_path())
        && parent.is_dir()
        && matches!(fs::symlink_metadata(path), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    {
        return Ok(());
    }
    project(data, path)
}

pub(super) fn project(data: &Path, path: &Path) -> Result<(), String> {
    super::projects::validate_import(data, path).map_err(|_| DENIED.to_string())?;
    if !plain_path(path) || !safe_name(path) {
        return Err(DENIED.into());
    }
    let metadata = fs::symlink_metadata(path).map_err(|_| DENIED)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if !metadata.is_dir()
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o022 != 0
        {
            return Err(DENIED.into());
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        Err(DENIED.into())
    }
}

pub(super) fn session(
    project: &str,
    directory: &Path,
    path: &Path,
    require_existing: bool,
) -> Result<(), String> {
    let cwd = Path::new(project);
    if !plain_path(cwd)
        || !cwd.is_dir()
        || cwd.canonicalize().ok().as_deref() != Some(cwd)
        || !plain_path(directory)
        || !plain_path(path)
        || path.parent() != Some(directory)
        || !safe_name(path)
        || path
            .extension()
            .is_none_or(|extension| extension != "jsonl")
    {
        return Err(DENIED.into());
    }
    // The caller supplies the expected per-project directory and validates all
    // ancestors. Missing directories are allowed only for advisory registration.
    match fs::symlink_metadata(directory) {
        Ok(metadata)
            if metadata.is_dir() && directory.canonicalize().ok().as_deref() == Some(directory) => {
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && !require_existing => {
            return Ok(());
        }
        _ => return Err(DENIED.into()),
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let file = match fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(path)
        {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && !require_existing => {
                return Ok(());
            }
            Err(_) => return Err(DENIED.into()),
        };
        let metadata = file.metadata().map_err(|_| DENIED)?;
        if !metadata.is_file()
            || metadata.nlink() != 1
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o077 != 0
        {
            return Err(DENIED.into());
        }
        let mut header = Vec::new();
        BufReader::new(file.take(HEADER_LIMIT))
            .read_until(b'\n', &mut header)
            .map_err(|_| DENIED)?;
        if header.last() != Some(&b'\n') {
            return Err(DENIED.into());
        }
        let value: serde_json::Value = serde_json::from_slice(&header).map_err(|_| DENIED)?;
        if value["type"] != "session" || value["cwd"].as_str() != Some(project) {
            return Err(DENIED.into());
        }
        // Detect replacement during validation; this is not a lease for later
        // path-based reads. Callers must revalidate at each use boundary.
        let current = fs::symlink_metadata(path).map_err(|_| DENIED)?;
        if !current.is_file()
            || current.dev() != metadata.dev()
            || current.ino() != metadata.ino()
            || current.nlink() != 1
            || current.uid() != metadata.uid()
            || current.mode() & 0o077 != 0
            || path.canonicalize().ok().as_deref() != Some(path)
        {
            return Err(DENIED.into());
        }
        Ok(())
    }
    #[cfg(not(unix))]
    Err(DENIED.into())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn fixture() -> (tempfile::TempDir, std::path::PathBuf, std::path::PathBuf) {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().canonicalize().unwrap();
        let project = root.join("projects/Sample");
        fs::create_dir_all(&project).unwrap();
        fs::set_permissions(&project, fs::Permissions::from_mode(0o700)).unwrap();
        let directory = root.join("sessions/project");
        fs::create_dir_all(&directory).unwrap();
        (temporary, project, directory)
    }

    fn transcript(path: &Path, cwd: &Path) {
        let header = serde_json::json!({"type": "session", "cwd": cwd});
        fs::write(path, format!("{header}\n")).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }

    #[test]
    fn projects_require_real_direct_owned_nonwritable_directories() {
        let (_temporary, checkout, _) = fixture();
        let data = checkout.parent().unwrap().parent().unwrap();
        assert!(project(data, &checkout).is_ok());
        fs::create_dir(checkout.join("nested")).unwrap();
        assert!(project(data, &checkout.join("nested")).is_err());
        for name in [".DS_Store", "file"] {
            let path = data.join("projects").join(name);
            fs::write(&path, "").unwrap();
            assert!(project(data, &path).is_err());
        }
        for name in ["bad:name", "bad\\name"] {
            let path = data.join("projects").join(name);
            fs::create_dir(&path).unwrap();
            assert!(project(data, &path).is_err());
        }
        let alias = data.join("projects/alias");
        symlink(&checkout, &alias).unwrap();
        assert!(project(data, &alias).is_err());
        assert!(project(data, &checkout.join("../Sample")).is_err());
        fs::set_permissions(&checkout, fs::Permissions::from_mode(0o770)).unwrap();
        assert!(project(data, &checkout).is_err());
        fs::set_permissions(&checkout, fs::Permissions::from_mode(0o707)).unwrap();
        assert!(project(data, &checkout).is_err());
    }

    #[test]
    fn absent_registration_does_not_authorize_launch_or_a_redirect() {
        let (_temporary, checkout, _) = fixture();
        let data = checkout.parent().unwrap().parent().unwrap();
        let moved = data.join("projects/Moved");
        fs::rename(&checkout, &moved).unwrap();
        assert!(registration(data, &checkout).is_ok());
        assert!(project(data, &checkout).is_err());
        assert!(registration(data, &data.join("missing")).is_err());
        assert!(registration(data, &checkout.join("nested")).is_err());
        symlink(&moved, &checkout).unwrap();
        assert!(registration(data, &checkout).is_err());
        fs::remove_dir(&moved).unwrap();
        assert!(registration(data, &checkout).is_err());
    }

    #[test]
    fn sessions_bind_to_exact_project_and_directory() {
        let (_temporary, checkout, directory) = fixture();
        let cwd = checkout.to_str().unwrap();
        let path = directory.join("session.jsonl");
        transcript(&path, &checkout);
        assert!(session(cwd, &directory, &path, true).is_ok());
        assert!(session(cwd, &directory, &directory.join("../session.jsonl"), false).is_err());
        assert!(session(cwd, &directory, Path::new("session.jsonl"), false).is_err());
        assert!(session(cwd, &checkout, &path, true).is_err());
        assert!(session(cwd, &directory, &directory.join("file.txt"), false).is_err());
        transcript(&path, checkout.parent().unwrap());
        assert!(session(cwd, &directory, &path, true).is_err());
        let alias = checkout.parent().unwrap().join("alias");
        symlink(&checkout, &alias).unwrap();
        transcript(&path, &alias);
        assert!(session(cwd, &directory, &path, true).is_err());
        assert!(session(alias.to_str().unwrap(), &directory, &path, true).is_err());
    }

    #[test]
    fn sessions_allow_missing_registration_but_reject_aliases_and_public_files() {
        let (_temporary, checkout, directory) = fixture();
        let cwd = checkout.to_str().unwrap();
        let path = directory.join("session.jsonl");
        assert!(session(cwd, &directory, &path, false).is_ok());
        assert!(session(cwd, &directory, &path, true).is_err());
        let missing = directory.join("missing");
        assert!(session(cwd, &missing, &missing.join("new.jsonl"), false).is_ok());
        assert!(session(cwd, &missing, &missing.join("new.jsonl"), true).is_err());
        transcript(&path, &checkout);
        let alias = directory.join("alias.jsonl");
        fs::hard_link(&path, &alias).unwrap();
        assert!(session(cwd, &directory, &path, true).is_err());
        fs::remove_file(&alias).unwrap();
        symlink(&path, &alias).unwrap();
        assert!(session(cwd, &directory, &alias, true).is_err());
        fs::remove_file(&alias).unwrap();
        symlink(directory.join("absent"), &alias).unwrap();
        assert!(session(cwd, &directory, &alias, false).is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        assert!(session(cwd, &directory, &path, true).is_err());
        assert!(session(cwd, &directory, &directory, true).is_err());
    }

    #[test]
    fn header_reads_are_bounded_without_limiting_transcript_size() {
        let (_temporary, checkout, directory) = fixture();
        let cwd = checkout.to_str().unwrap();
        let path = directory.join("session.jsonl");
        transcript(&path, &checkout);
        let mut bytes = fs::read(&path).unwrap();
        bytes.extend(vec![b'x'; HEADER_LIMIT as usize * 2]);
        fs::write(&path, bytes).unwrap();
        assert!(session(cwd, &directory, &path, true).is_ok());
        for bytes in [
            vec![b'x'; HEADER_LIMIT as usize + 1],
            b"{}\n".to_vec(),
            b"not-json\n".to_vec(),
        ] {
            fs::write(&path, bytes).unwrap();
            assert!(session(cwd, &directory, &path, true).is_err());
        }
    }
}
