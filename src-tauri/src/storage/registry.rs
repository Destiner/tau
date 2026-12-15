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
pub(super) fn validate_isolated_path(root: &Path, path: &Path) -> Result<(), String> {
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
    let mut ancestor = path;
    loop {
        match fs::symlink_metadata(ancestor) {
            Ok(_) => {
                if ancestor.canonicalize().as_deref().ok() != Some(ancestor) {
                    return Err(unsafe_path());
                }
                return Ok(());
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                ancestor = ancestor.parent().ok_or_else(unsafe_path)?;
            }
            Err(_) => return Err(unsafe_path()),
        }
    }
}

#[cfg(not(feature = "tauri-app"))]
pub(super) fn validate_isolated_session_storage(
    root: &Path,
    directory: &Path,
) -> Result<(), String> {
    validate_isolated_path(root, directory)?;
    let registry_path = directory.join(SESSION_REGISTRY_FILENAME);
    validate_isolated_path(root, &registry_path)?;
    validate_isolated_path(root, &registry_path.with_extension("tmp"))?;
    let registry: crate::models::TauSessionRegistry = read_json_or_default(&registry_path)?;
    for record in registry.sessions {
        if let Some(path) = record.path {
            validate_isolated_path(root, Path::new(&path))?;
        }
    }
    // Legacy records discover their paths by scanning the directory.
    if directory.is_dir() {
        for entry in fs::read_dir(directory).map_err(|_| "Cannot verify local session storage.")? {
            let path = entry
                .map_err(|_| "Cannot verify local session storage.")?
                .path();
            if path.extension() == Some(OsStr::new("jsonl")) {
                validate_isolated_path(root, &path)?;
            }
        }
    }
    Ok(())
}

pub(super) fn read_json_or_default<T: DeserializeOwned + Default>(
    path: &Path,
) -> Result<T, String> {
    if !path.exists() {
        return Ok(T::default());
    }
    let bytes =
        fs::read(path).map_err(|error| format!("Could not read {}: {error}", path.display()))?;
    serde_json::from_slice(&bytes)
        .map_err(|error| format!("Could not parse {}: {error}", path.display()))
}

pub(super) fn write_json_atomic(path: &Path, value: &impl serde::Serialize) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "The settings path is invalid.".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|error| format!("Could not create {}: {error}", parent.display()))?;
    let temporary = path.with_extension("tmp");
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|error| format!("Could not encode Tau settings: {error}"))?;
    fs::write(&temporary, bytes)
        .map_err(|error| format!("Could not write {}: {error}", temporary.display()))?;
    fs::rename(&temporary, path)
        .map_err(|error| format!("Could not save {}: {error}", path.display()))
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

    #[test]
    fn isolated_containment_rejects_parent_traversal_and_sibling_prefixes() {
        let (_temporary, root, directory) = fixture();
        assert!(validate_isolated_path(&root, &directory.join("../../outside")).is_err());
        let sibling = root.with_extension("sibling").join("saved.jsonl");
        assert!(validate_isolated_path(&root, &sibling).is_err());
        assert!(validate_isolated_path(&root, Path::new("relative.jsonl")).is_err());
    }
}
