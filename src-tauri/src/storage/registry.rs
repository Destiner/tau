use crate::{
    models::ProjectRegistry,
    pi::login_shell_pi_agent_dir,
    profile::{self, SESSION_REGISTRY_FILENAME},
};
use serde::de::DeserializeOwned;
use std::{
    collections::HashMap,
    ffi::{OsStr, OsString},
    fs,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex, MutexGuard},
};

static STORAGE_WRITE_LOCK: Mutex<()> = Mutex::new(());
static ARCHIVE_INTENTS: LazyLock<Mutex<HashMap<(String, String), u64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) fn archive_revision(project: &str, session: &str) -> Result<u64, String> {
    ARCHIVE_INTENTS
        .lock()
        .map(|intents| {
            intents
                .get(&(project.to_owned(), session.to_owned()))
                .copied()
                .unwrap_or(0)
        })
        .map_err(|_| "Tau storage is unavailable.".to_string())
}

pub(super) fn adoption_is_current(
    project: &str,
    session: &str,
    revision: u64,
) -> Result<bool, String> {
    Ok(archive_revision(project, session)? == revision)
}

pub(super) fn mark_archive_intent(project: &str, session: &str) -> Result<(), String> {
    let mut intents = ARCHIVE_INTENTS
        .lock()
        .map_err(|_| "Tau storage is unavailable.".to_string())?;
    let revision = intents
        .entry((project.to_owned(), session.to_owned()))
        .or_default();
    *revision = revision.wrapping_add(1);
    Ok(())
}

pub(super) fn mutate_projects(
    mutation: impl FnOnce(&mut ProjectRegistry) -> Result<(), String>,
) -> Result<ProjectRegistry, String> {
    mutate_projects_at(&project_registry_path()?, mutation)
}

pub(super) fn mutate_projects_at(
    path: &Path,
    mutation: impl FnOnce(&mut ProjectRegistry) -> Result<(), String>,
) -> Result<ProjectRegistry, String> {
    let _write_guard = lock_storage_writes()?;
    let mut registry: ProjectRegistry = read_json_or_default(path)?;
    let before = serde_json::to_vec(&registry).map_err(|error| error.to_string())?;
    mutation(&mut registry)?;
    if serde_json::to_vec(&registry).map_err(|error| error.to_string())? != before {
        write_json_atomic(path, &registry)?;
    }
    Ok(registry)
}

pub(super) fn lock_storage_writes() -> Result<MutexGuard<'static, ()>, String> {
    STORAGE_WRITE_LOCK
        .lock()
        .map_err(|_| "Tau storage is unavailable.".to_string())
}

pub(super) fn project_registry_path() -> Result<PathBuf, String> {
    Ok(profile::current()?.data_dir().join("projects.json"))
}

pub(crate) fn registered_project(
    project_path: &str,
) -> Result<Option<crate::models::ProjectRecord>, String> {
    Ok(load_project_registry()?
        .projects
        .into_iter()
        .find(|project| project.path == project_path))
}

#[cfg(feature = "tauri-app")]
pub(crate) fn remote_project(
    project_path: &str,
) -> Result<crate::models::RemoteProjectRecord, String> {
    registered_project(project_path)?
        .and_then(|project| project.remote)
        .ok_or_else(|| "The remote project is no longer available.".to_string())
}

pub(super) fn load_project_registry() -> Result<ProjectRegistry, String> {
    read_json_or_default(&project_registry_path()?)
}
pub fn pi_agent_dir() -> Result<PathBuf, String> {
    #[cfg(all(unix, not(feature = "tauri-app")))]
    if let Some(candidate) = crate::Candidate::current() {
        return Ok(candidate.root().join("agent"));
    }
    if !crate::host_process::SUPPORTED {
        return Ok(profile::current()?.data_dir().join("pi"));
    }
    if let Some(path) = configured_pi_agent_dir(std::env::var_os("PI_CODING_AGENT_DIR"), None) {
        return Ok(path);
    }
    if let Some(path) =
        configured_pi_agent_dir(None, login_shell_pi_agent_dir().map(OsString::as_os_str))
    {
        return Ok(path);
    }
    dirs::home_dir()
        .map(|path| path.join(".pi/agent"))
        .ok_or_else(|| "Could not locate the home folder.".into())
}

pub(super) fn configured_pi_agent_dir(
    inherited: Option<OsString>,
    login_shell: Option<&OsStr>,
) -> Option<PathBuf> {
    inherited
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            login_shell
                .filter(|path| !path.is_empty())
                .map(PathBuf::from)
        })
}

pub(super) fn local_registry_path(project_path: &str) -> Result<PathBuf, String> {
    Ok(default_session_dir(project_path)?.join(SESSION_REGISTRY_FILENAME))
}

pub(crate) fn default_session_dir(project_path: &str) -> Result<PathBuf, String> {
    let profile = profile::current()?;
    let directory = profile.session_dir(project_path, &pi_agent_dir()?);
    #[cfg(not(feature = "tauri-app"))]
    validate_isolated_session_storage(
        profile.data_dir().parent().ok_or("Invalid test profile.")?,
        &directory,
    )?;
    Ok(directory)
}

/// Missing leaves are allowed for fresh sessions, but every existing ancestor
/// must resolve in place. This also rejects dangling symlinks before writes.
#[cfg(not(feature = "tauri-app"))]
pub(crate) fn validate_isolated_path(root: &Path, path: &Path) -> Result<(), String> {
    let unsafe_path = || "Local session storage is outside the test profile.".to_string();
    if !root.is_absolute()
        || root.canonicalize().as_deref().ok() != Some(root)
        || !path.starts_with(root)
        || path == root
        || path.components().any(|component| {
            matches!(
                component,
                std::path::Component::ParentDir | std::path::Component::CurDir
            )
        })
    {
        return Err(unsafe_path());
    }
    let mut current = PathBuf::new();
    for component in path.components() {
        current.push(component.as_os_str());
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || (current != path && !metadata.is_dir()) {
                    return Err(unsafe_path());
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err(unsafe_path()),
        }
    }
    Ok(())
}

/// Existing files must not alias another profile through a hardlink. Open every
/// component without following links and inspect the descriptor, not a prior stat.
#[cfg(not(feature = "tauri-app"))]
pub(super) fn open_isolated_file(path: &Path) -> Result<Option<fs::File>, String> {
    open_isolated_entry(path, false, false)
}

#[cfg(not(feature = "tauri-app"))]
fn open_isolated_entry(
    path: &Path,
    directory_leaf: bool,
    create_directories: bool,
) -> Result<Option<fs::File>, String> {
    use std::io;
    let invalid = || "Local session storage is unsafe or unavailable.".to_string();
    if !path.is_absolute()
        || path.components().any(|part| {
            !matches!(
                part,
                std::path::Component::RootDir | std::path::Component::Normal(_)
            )
        })
    {
        return Err(invalid());
    }
    #[cfg(unix)]
    let opened = {
        use std::ffi::CString;
        use std::os::{
            fd::{AsRawFd, FromRawFd},
            unix::ffi::OsStrExt,
        };
        let mut directory = fs::File::open("/").map_err(|_| invalid())?;
        let parts: Vec<_> = path
            .components()
            .filter_map(|part| match part {
                std::path::Component::Normal(name) => Some(name),
                _ => None,
            })
            .collect();
        if parts.is_empty() {
            return Err(invalid());
        }
        let mut result = None;
        for (index, part) in parts.iter().enumerate() {
            let name = CString::new(part.as_bytes()).map_err(|_| invalid())?;
            let last = index + 1 == parts.len();
            let flags = libc::O_RDONLY
                | libc::O_NOFOLLOW
                | libc::O_NONBLOCK
                | libc::O_CLOEXEC
                | if last && !directory_leaf {
                    0
                } else {
                    libc::O_DIRECTORY
                };
            let mut fd = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) };
            if fd < 0
                && create_directories
                && io::Error::last_os_error().kind() == io::ErrorKind::NotFound
            {
                if unsafe { libc::mkdirat(directory.as_raw_fd(), name.as_ptr(), 0o700) } != 0
                    && io::Error::last_os_error().kind() != io::ErrorKind::AlreadyExists
                {
                    return Err(invalid());
                }
                fd = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) };
            }
            if fd < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::NotFound {
                    return Ok(None);
                }
                return Err(invalid());
            }
            let file = unsafe { fs::File::from_raw_fd(fd) };
            if last {
                result = Some(file);
            } else {
                directory = file;
            }
        }
        result.ok_or_else(invalid)?
    };
    #[cfg(not(unix))]
    let opened = {
        let mut current = PathBuf::new();
        for part in path.components() {
            current.push(part.as_os_str());
            match fs::symlink_metadata(&current) {
                Ok(metadata) if metadata.file_type().is_symlink() => return Err(invalid()),
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    if create_directories {
                        fs::create_dir(&current).map_err(|_| invalid())?;
                    } else {
                        return Ok(None);
                    }
                }
                Err(_) => return Err(invalid()),
            }
        }
        fs::File::open(path).map_err(|_| invalid())?
    };
    let metadata = opened.metadata().map_err(|_| invalid())?;
    if (directory_leaf && !metadata.is_dir()) || (!directory_leaf && !metadata.is_file()) {
        return Err(invalid());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if (!directory_leaf && metadata.nlink() != 1)
            || metadata.uid() != unsafe { libc::geteuid() }
        {
            return Err(invalid());
        }
    }
    Ok(Some(opened))
}

#[cfg(not(feature = "tauri-app"))]
pub(crate) fn validate_isolated_session_file(root: &Path, path: &Path) -> Result<(), String> {
    validate_isolated_path(root, path)?;
    open_isolated_file(path)?;
    Ok(())
}

#[cfg(not(feature = "tauri-app"))]
pub(super) fn validate_isolated_session_storage(
    root: &Path,
    directory: &Path,
) -> Result<(), String> {
    validate_isolated_path(root, directory)?;
    let registry_path = directory.join(SESSION_REGISTRY_FILENAME);
    validate_isolated_session_file(root, &registry_path)?;
    validate_isolated_session_file(root, &registry_path.with_extension("tmp"))?;
    let registry: crate::models::TauSessionRegistry = read_json_or_default(&registry_path)?;
    for record in registry.sessions {
        if let Some(path) = record.path {
            validate_isolated_session_file(root, Path::new(&path))?;
        }
    }
    // Legacy records discover their paths by scanning the directory.
    if directory.is_dir() {
        for entry in fs::read_dir(directory).map_err(|_| "Cannot verify local session storage.")? {
            let path = entry
                .map_err(|_| "Cannot verify local session storage.")?
                .path();
            if path.extension() == Some(OsStr::new("jsonl")) {
                validate_isolated_session_file(root, &path)?;
            }
        }
    }
    Ok(())
}

pub(super) fn read_json_or_default<T: DeserializeOwned + Default>(
    path: &Path,
) -> Result<T, String> {
    #[cfg(feature = "tauri-app")]
    let bytes = {
        if !path.exists() {
            return Ok(T::default());
        }
        fs::read(path).map_err(|error| format!("Could not read {}: {error}", path.display()))?
    };
    #[cfg(not(feature = "tauri-app"))]
    let bytes = {
        use std::io::Read;
        const LIMIT: u64 = 8 * 1024 * 1024;
        let Some(file) = open_isolated_file(path)? else {
            return Ok(T::default());
        };
        let mut bytes = Vec::new();
        file.take(LIMIT + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Could not read isolated settings.")?;
        if bytes.len() as u64 > LIMIT {
            return Err("Isolated settings are too large.".into());
        }
        bytes
    };
    #[cfg(feature = "tauri-app")]
    let parsed = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Could not parse {}: {error}", path.display()));
    #[cfg(not(feature = "tauri-app"))]
    let parsed = serde_json::from_slice(&bytes)
        .map_err(|_| "Could not parse isolated settings.".to_string());
    parsed
}

pub(super) fn write_json_atomic(path: &Path, value: &impl serde::Serialize) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "The settings path is invalid.".to_string())?;
    #[cfg(feature = "tauri-app")]
    fs::create_dir_all(parent)
        .map_err(|error| format!("Could not create {}: {error}", parent.display()))?;
    let temporary = path.with_extension("tmp");
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|error| format!("Could not encode Tau settings: {error}"))?;
    #[cfg(feature = "tauri-app")]
    {
        fs::write(&temporary, bytes)
            .map_err(|error| format!("Could not write {}: {error}", temporary.display()))?;
        fs::rename(&temporary, path)
            .map_err(|error| format!("Could not save {}: {error}", path.display()))
    }
    #[cfg(not(feature = "tauri-app"))]
    {
        open_isolated_file(path)?;
        let existing_temporary = open_isolated_file(&temporary)
            .map_err(|_| "Could not write isolated settings: unsafe temporary file.")?;
        #[cfg(unix)]
        {
            use std::os::{
                fd::{AsRawFd, FromRawFd},
                unix::ffi::OsStrExt,
            };
            use std::{ffi::CString, io::Write};
            let directory = open_isolated_entry(parent, true, true)?
                .ok_or("Cannot open isolated settings folder.")?;
            let temporary_name = CString::new(
                temporary
                    .file_name()
                    .ok_or("Invalid isolated settings path.")?
                    .as_bytes(),
            )
            .map_err(|_| "Invalid isolated settings path.")?;
            let target_name = CString::new(
                path.file_name()
                    .ok_or("Invalid isolated settings path.")?
                    .as_bytes(),
            )
            .map_err(|_| "Invalid isolated settings path.")?;
            if existing_temporary.is_some()
                && unsafe { libc::unlinkat(directory.as_raw_fd(), temporary_name.as_ptr(), 0) } != 0
            {
                return Err("Cannot replace isolated settings temporary file.".into());
            }
            // Never truncate a preexisting inode, even if it changes after validation.
            let fd = unsafe {
                libc::openat(
                    directory.as_raw_fd(),
                    temporary_name.as_ptr(),
                    libc::O_WRONLY
                        | libc::O_CREAT
                        | libc::O_EXCL
                        | libc::O_NOFOLLOW
                        | libc::O_NONBLOCK
                        | libc::O_CLOEXEC,
                    0o600,
                )
            };
            if fd < 0 {
                return Err("Cannot create isolated settings temporary file.".into());
            }
            let mut file = unsafe { fs::File::from_raw_fd(fd) };
            file.write_all(&bytes)
                .map_err(|_| "Cannot write isolated settings.")?;
            if unsafe {
                libc::renameat(
                    directory.as_raw_fd(),
                    temporary_name.as_ptr(),
                    directory.as_raw_fd(),
                    target_name.as_ptr(),
                )
            } != 0
            {
                return Err("Cannot save isolated settings.".into());
            }
            Ok(())
        }
        #[cfg(not(unix))]
        {
            use std::io::Write;
            open_isolated_entry(parent, true, true)?
                .ok_or("Cannot open isolated settings folder.")?;
            if existing_temporary.is_some() {
                fs::remove_file(&temporary).map_err(|_| "Cannot replace isolated settings.")?;
            }
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temporary)
                .map_err(|_| "Cannot create isolated settings.")?;
            file.write_all(&bytes)
                .map_err(|_| "Cannot write isolated settings.")?;
            fs::rename(&temporary, path).map_err(|_| "Cannot save isolated settings.".into())
        }
    }
}

#[cfg(all(test, not(feature = "tauri-app")))]
mod isolated_tests {
    use super::*;
    use serde_json::json;

    fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().canonicalize().unwrap();
        let directory = root.join("sessions/project");
        (temporary, root, directory)
    }

    fn persist_session(directory: &Path, path: &Path) {
        fs::create_dir_all(directory).unwrap();
        fs::write(
            directory.join(SESSION_REGISTRY_FILENAME),
            serde_json::to_vec(&json!({
                "version": 1,
                "activeSessionId": "saved",
                "sessions": [{"id": "saved", "path": path, "archived": false}]
            }))
            .unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn isolated_fresh_and_resumed_local_sessions_remain_available() {
        let (_temporary, root, directory) = fixture();
        validate_isolated_session_storage(&root, &directory).unwrap();
        assert!(!directory.exists()); // Verification does not seed or mutate storage.
        let path = directory.join("saved.jsonl");
        persist_session(&directory, &path);
        fs::write(&path, b"{\"type\":\"session\",\"id\":\"saved\"}\n").unwrap();
        for _ in 0..2 {
            validate_isolated_session_storage(&root, &directory).unwrap();
            let rows = super::super::sessions::list_sessions_in(&directory).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].id, "saved");
        }
        // Missing in-profile files are valid stale records, not an escape.
        fs::remove_file(&path).unwrap();
        validate_isolated_session_storage(&root, &directory).unwrap();
    }

    #[test]
    fn isolated_resume_rejects_persisted_outside_session_before_snapshot() {
        let (_temporary, root, directory) = fixture();
        let outside = tempfile::tempdir().unwrap();
        let path = outside.path().join("saved.jsonl");
        fs::write(&path, b"not a session: must never be parsed").unwrap();
        persist_session(&directory, &path);
        let before = fs::read(directory.join(SESSION_REGISTRY_FILENAME)).unwrap();
        assert_eq!(
            validate_isolated_session_storage(&root, &directory).unwrap_err(),
            "Local session storage is outside the test profile."
        );
        assert_eq!(
            fs::read(directory.join(SESSION_REGISTRY_FILENAME)).unwrap(),
            before
        );
        assert_eq!(
            fs::read(&path).unwrap(),
            b"not a session: must never be parsed"
        );
        // Reject nonexistent external paths too: they may appear after resume.
        fs::remove_file(&path).unwrap();
        assert!(validate_isolated_session_storage(&root, &directory).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn isolated_resume_rejects_symlinked_project_directory_before_archive_write() {
        use std::os::unix::fs::symlink;
        let (_temporary, root, directory) = fixture();
        let outside = tempfile::tempdir().unwrap();
        let path = outside.path().join("saved.jsonl");
        persist_session(outside.path(), &path);
        let registry = outside.path().join(SESSION_REGISTRY_FILENAME);
        let before = fs::read(&registry).unwrap();
        fs::create_dir_all(directory.parent().unwrap()).unwrap();
        symlink(outside.path(), &directory).unwrap();
        assert!(validate_isolated_session_storage(&root, &directory).is_err());
        assert_eq!(fs::read(registry).unwrap(), before);
        assert!(!outside
            .path()
            .join(Path::new(SESSION_REGISTRY_FILENAME).with_extension("tmp"))
            .exists());
    }

    #[cfg(unix)]
    #[test]
    fn isolated_resume_rejects_registry_temporary_and_legacy_session_symlinks() {
        use std::os::unix::fs::symlink;
        let (_temporary, root, directory) = fixture();
        fs::create_dir_all(&directory).unwrap();
        let outside = tempfile::tempdir().unwrap();
        let target = outside.path().join("target");
        fs::write(&target, b"{}").unwrap();
        for path in [
            directory.join(SESSION_REGISTRY_FILENAME),
            directory
                .join(SESSION_REGISTRY_FILENAME)
                .with_extension("tmp"),
            directory.join("legacy.jsonl"),
        ] {
            symlink(&target, &path).unwrap();
            assert!(validate_isolated_session_storage(&root, &directory).is_err());
            fs::remove_file(&target).unwrap(); // Dangling symlinks must also fail closed.
            assert!(validate_isolated_session_storage(&root, &directory).is_err());
            fs::remove_file(&path).unwrap();
            fs::write(&target, b"{}").unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn isolated_storage_rejects_hardlinked_registry_temporary_and_legacy_files() {
        let (_temporary, root, directory) = fixture();
        fs::create_dir_all(&directory).unwrap();
        let source = root.join("source");
        fs::write(&source, b"{}").unwrap();
        for path in [
            directory.join(SESSION_REGISTRY_FILENAME),
            directory
                .join(SESSION_REGISTRY_FILENAME)
                .with_extension("tmp"),
            directory.join("legacy.jsonl"),
        ] {
            fs::hard_link(&source, &path).unwrap();
            assert!(validate_isolated_session_storage(&root, &directory).is_err());
            assert!(read_json_or_default::<serde_json::Value>(&path).is_err());
            assert!(write_json_atomic(&path, &json!({"changed": true})).is_err());
            assert_eq!(fs::read(&source).unwrap(), b"{}");
            fs::remove_file(&path).unwrap();
        }
        let registry = directory.join(SESSION_REGISTRY_FILENAME);
        let temporary = registry.with_extension("tmp");
        fs::hard_link(&source, &temporary).unwrap();
        assert!(write_json_atomic(&registry, &json!({"sessions": []})).is_err());
        assert!(!registry.exists());
        assert_eq!(fs::read(&source).unwrap(), b"{}");
        fs::remove_file(&temporary).unwrap();
        let saved = directory.join("saved.jsonl");
        persist_session(&directory, &saved);
        fs::hard_link(&source, &saved).unwrap();
        assert!(validate_isolated_session_storage(&root, &directory).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn isolated_storage_rejects_fifo_without_waiting_for_a_writer() {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        let (_temporary, root, directory) = fixture();
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("legacy.jsonl");
        let name = CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        assert!(open_isolated_file(&path).is_err());
        assert!(validate_isolated_session_storage(&root, &directory).is_err());
        assert!(super::super::discovery::parse_session_file(&path).is_err());
        fs::remove_file(&path).unwrap();
        let registry = directory.join(SESSION_REGISTRY_FILENAME);
        let name = CString::new(registry.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        assert!(read_json_or_default::<serde_json::Value>(&registry).is_err());
    }

    #[test]
    fn isolated_containment_rejects_parent_traversal_and_sibling_prefixes() {
        let (_temporary, root, directory) = fixture();
        assert!(validate_isolated_path(&root, &directory.join("../../outside")).is_err());
        let sibling = root.with_extension("sibling").join("saved.jsonl");
        assert!(validate_isolated_path(&root, &sibling).is_err());
        assert!(validate_isolated_path(&root, Path::new("relative.jsonl")).is_err());
    }
}
