//! Dedicated candidate storage only; never installs a profile or changes the environment.
//! The lease coordinates Tau writers, not arbitrary concurrent same-user filesystem edits.

use crate::models::ProjectRegistry;
use std::{
    ffi::CString,
    fs::{self, File},
    io::{Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::Path,
};

const UNSAFE: &str = "The candidate profile is unsafe or unavailable.";
const STAGING: &str = ".candidate-workspace-bootstrap";
const REGISTRY_LIMIT: u64 = 8 * 1024 * 1024;
const AGENT_FILE_LIMIT: u64 = 1024 * 1024;

fn private_metadata(file: &File, directory: bool, limit: u64) -> Result<(), String> {
    let meta = file.metadata().map_err(|_| UNSAFE)?;
    if meta.uid() != unsafe { libc::geteuid() }
        || if directory {
            !meta.is_dir() || meta.mode() & 0o077 != 0
        } else {
            !meta.is_file() || meta.nlink() != 1 || meta.mode() & 0o022 != 0 || meta.len() > limit
        }
    {
        return Err(UNSAFE.into());
    }
    Ok(())
}

fn root_directory(root: &Path) -> Result<File, String> {
    if !root.is_absolute()
        || root.canonicalize().as_ref().ok().map(|p| p.as_os_str()) != Some(root.as_os_str())
    {
        return Err(UNSAFE.into());
    }
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY | libc::O_CLOEXEC)
        .open(root)
        .map_err(|_| UNSAFE)?;
    private_metadata(&file, true, 0)?;
    Ok(file)
}

// All child names are single components; every traversal is relative to a verified descriptor.
fn child(parent: &File, name: &str, flags: i32) -> Result<File, std::io::Error> {
    if name.is_empty() || name.contains('/') || matches!(name, "." | "..") {
        return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
    }
    let name =
        CString::new(name).map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
    let fd = unsafe {
        libc::openat(
            parent.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
            0o600,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn directory(parent: &File, name: &str, create: bool) -> Result<File, String> {
    match child(parent, name, libc::O_RDONLY | libc::O_DIRECTORY) {
        Ok(file) => {
            private_metadata(&file, true, 0)?;
            Ok(file)
        }
        Err(error) if create && error.kind() == std::io::ErrorKind::NotFound => {
            let name_c = CString::new(name).map_err(|_| UNSAFE)?;
            if unsafe { libc::mkdirat(parent.as_raw_fd(), name_c.as_ptr(), 0o700) } != 0 {
                return Err(UNSAFE.into());
            }
            directory(parent, name, false)
        }
        Err(_) => Err(UNSAFE.into()),
    }
}

fn optional_file(parent: &File, name: &str, limit: u64) -> Result<Option<File>, String> {
    match child(parent, name, libc::O_RDONLY) {
        Ok(file) => {
            private_metadata(&file, false, limit)?;
            Ok(Some(file))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(UNSAFE.into()),
    }
}

fn registry(tau: &File) -> Result<ProjectRegistry, String> {
    let file = optional_file(tau, "projects.json", REGISTRY_LIMIT)?.ok_or(UNSAFE)?;
    let mut bytes = Vec::new();
    file.take(REGISTRY_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| UNSAFE)?;
    if bytes.len() as u64 > REGISTRY_LIMIT {
        return Err(UNSAFE.into());
    }
    let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| UNSAFE)?;
    if value["version"] != 1
        || !value["activeProjectPath"].is_string()
        || !value["projects"].is_array()
    {
        return Err(UNSAFE.into());
    }
    serde_json::from_value(value).map_err(|_| UNSAFE.into())
}

fn layout(workspace: &File, create: bool) -> Result<File, String> {
    directory(workspace, "sessions", create)?;
    let tau = directory(workspace, "tau", create)?;
    directory(&tau, "projects", create)?;
    Ok(tau)
}

fn rename(parent: &File, from: &str, to: &str) -> Result<(), String> {
    let from = CString::new(from).map_err(|_| UNSAFE)?;
    let to = CString::new(to).map_err(|_| UNSAFE)?;
    if unsafe {
        libc::renameat(
            parent.as_raw_fd(),
            from.as_ptr(),
            parent.as_raw_fd(),
            to.as_ptr(),
        )
    } != 0
    {
        return Err(UNSAFE.into());
    }
    parent.sync_all().map_err(|_| UNSAFE.into())
}

fn only_entries(path: &Path, allowed: &[&str]) -> Result<(), String> {
    for entry in fs::read_dir(path).map_err(|_| UNSAFE)? {
        let entry = entry.map_err(|_| UNSAFE)?;
        if !allowed.iter().any(|name| entry.file_name() == *name) {
            return Err(UNSAFE.into());
        }
    }
    Ok(())
}

fn bootstrap(root: &Path, lease: &File) -> Result<(), String> {
    let staging = directory(lease, STAGING, true)?;
    let tau = layout(&staging, true)?;
    let path = root.join(STAGING);
    only_entries(&path, &["sessions", "tau"])?;
    only_entries(&path.join("sessions"), &[])?;
    only_entries(
        &path.join("tau"),
        &["projects", "projects.json", ".registry-pending"],
    )?;
    only_entries(&path.join("tau/projects"), &[])?;

    if optional_file(&tau, "projects.json", REGISTRY_LIMIT)?.is_some() {
        let existing = registry(&tau)?;
        if serde_json::to_value(existing).map_err(|_| UNSAFE)?
            != serde_json::to_value(ProjectRegistry::default()).map_err(|_| UNSAFE)?
        {
            return Err(UNSAFE.into());
        }
    } else {
        // Only unpublished staging bytes may be rewritten after interruption.
        optional_file(&tau, ".registry-pending", REGISTRY_LIMIT)?;
        let mut pending =
            child(&tau, ".registry-pending", libc::O_WRONLY | libc::O_CREAT).map_err(|_| UNSAFE)?;
        private_metadata(&pending, false, REGISTRY_LIMIT)?;
        pending.set_len(0).map_err(|_| UNSAFE)?;
        let bytes = serde_json::to_vec(&ProjectRegistry::default()).map_err(|_| UNSAFE)?;
        pending.write_all(&bytes).map_err(|_| UNSAFE)?;
        pending.sync_all().map_err(|_| UNSAFE)?;
        rename(&tau, ".registry-pending", "projects.json")?;
    }
    // A completed registry and a pending file together are not a bootstrap state we emit.
    only_entries(&path.join("tau"), &["projects", "projects.json"])?;
    tau.sync_all().map_err(|_| UNSAFE)?;
    staging.sync_all().map_err(|_| UNSAFE)?;
    rename(lease, STAGING, "workspace")
}

/// Requires an existing canonical, private root. Keep the returned lease alive
/// until every candidate worker has exited. Existing workspaces are never repaired.
pub(super) fn prepare(root: &Path) -> Result<File, String> {
    let lease = root_directory(root)?;
    lease
        .try_lock()
        .map_err(|_| "The candidate profile is already in use.")?;
    for name in ["agent", "tmp", "home"] {
        directory(&lease, name, true)?;
    }
    match child(&lease, "workspace", libc::O_RDONLY | libc::O_DIRECTORY) {
        Ok(workspace) => {
            private_metadata(&workspace, true, 0)?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => bootstrap(root, &lease)?,
        Err(_) => return Err(UNSAFE.into()),
    }
    check(root)?;
    Ok(lease)
}

/// Revalidates managed directories and immediate agent entries without reading
/// credential contents. Project trees are not traversed: real checkouts may contain symlinks.
pub(super) fn check(root: &Path) -> Result<(), String> {
    let root_file = root_directory(root)?;
    let agent = directory(&root_file, "agent", false)?;
    directory(&root_file, "tmp", false)?;
    directory(&root_file, "home", false)?;
    let workspace = directory(&root_file, "workspace", false)?;
    let tau = layout(&workspace, false)?;
    registry(&tau)?;
    for entry in fs::read_dir(root.join("agent")).map_err(|_| UNSAFE)? {
        let entry = entry.map_err(|_| UNSAFE)?;
        let name = entry.file_name();
        let name = name.to_str().ok_or(UNSAFE)?;
        // Covers auth.json, settings.json, models.json and future immediate files.
        let file = child(&agent, name, libc::O_RDONLY).map_err(|_| UNSAFE)?;
        let is_directory = file.metadata().map_err(|_| UNSAFE)?.is_dir();
        private_metadata(&file, is_directory, AGENT_FILE_LIMIT)?;
        if is_directory
            && matches!(
                name,
                "auth.json"
                    | "settings.json"
                    | "models.json"
                    | "keybindings.json"
                    | "AGENTS.md"
                    | "SYSTEM.md"
                    | "APPEND_SYSTEM.md"
                    | "package.json"
                    | "package-lock.json"
            )
        {
            return Err(UNSAFE.into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn root() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    #[test]
    fn bootstraps_blank_profile_and_holds_nonblocking_lease() {
        let temporary = root();
        let root = temporary.path().canonicalize().unwrap();
        let lease = prepare(&root).unwrap();
        assert!(prepare(&root).is_err());
        assert!(check(&root).is_ok());
        let workspace = directory(&lease, "workspace", false).unwrap();
        let tau = layout(&workspace, false).unwrap();
        assert!(registry(&tau).unwrap().projects.is_empty());
        assert_eq!(
            fs::read_dir(root.join("workspace/sessions"))
                .unwrap()
                .count(),
            0
        );
        drop(lease);
        assert!(prepare(&root).is_ok());
    }

    #[test]
    fn resumes_unpublished_partial_bootstrap() {
        let temporary = root();
        let root = temporary.path().canonicalize().unwrap();
        let lease = root_directory(&root).unwrap();
        let staging = directory(&lease, STAGING, true).unwrap();
        let tau = layout(&staging, true).unwrap();
        let mut pending = child(&tau, ".registry-pending", libc::O_WRONLY | libc::O_CREAT).unwrap();
        pending.write_all(b"{").unwrap();
        assert!(prepare(&root).is_ok());
        assert!(!root.join(STAGING).exists());
    }

    #[test]
    fn never_repairs_existing_registry() {
        for damaged in [None, Some(b"{".as_slice()), Some(b"{}".as_slice())] {
            let temporary = root();
            let root = temporary.path().canonicalize().unwrap();
            drop(prepare(&root).unwrap());
            let registry = root.join("workspace/tau/projects.json");
            fs::remove_file(&registry).unwrap();
            if let Some(bytes) = damaged {
                fs::write(&registry, bytes).unwrap();
            }
            assert!(prepare(&root).is_err());
            assert_eq!(fs::read(&registry).ok().as_deref(), damaged);
        }
    }

    #[test]
    fn rejects_redirected_layout_and_public_root() {
        let temporary = root();
        let root = temporary.path().canonicalize().unwrap();
        drop(prepare(&root).unwrap());
        fs::remove_dir(root.join("home")).unwrap();
        symlink(root.join("tmp"), root.join("home")).unwrap();
        assert!(check(&root).is_err());
        assert!(prepare(&root).is_err());
        fs::remove_file(root.join("home")).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(prepare(&root).is_err());
    }

    #[test]
    fn rejects_unsafe_agent_files_without_reading_contents() {
        let temporary = root();
        let root = temporary.path().canonicalize().unwrap();
        drop(prepare(&root).unwrap());
        let auth = root.join("agent/auth.json");
        fs::write(&auth, b"{}").unwrap();
        fs::set_permissions(&auth, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(check(&root).is_ok());
        fs::hard_link(&auth, root.join("auth-copy")).unwrap();
        assert!(check(&root).is_err());
        fs::remove_file(root.join("auth-copy")).unwrap();
        fs::set_permissions(&auth, fs::Permissions::from_mode(0o622)).unwrap();
        assert!(check(&root).is_err());
        fs::remove_file(&auth).unwrap();
        symlink(root.join("missing"), &auth).unwrap();
        assert!(check(&root).is_err());
        fs::remove_file(&auth).unwrap();
        let oversized = File::create(&auth).unwrap();
        oversized.set_len(AGENT_FILE_LIMIT + 1).unwrap();
        assert!(check(&root).is_err());
    }
}
