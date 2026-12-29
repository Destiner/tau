//! Bounded local snapshots. This is not a sandbox against a malicious process
//! running as the same user; such a process can also read Tau's address space.
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};

const DENIED: &str = "File preview unavailable: choose a safe local file in a registered project.";
const MAX_BYTES: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    project: String,
    path: String,
    limit: usize,
}

pub(super) fn invoke(args: Value) -> Result<Value, Value> {
    let request: Request = serde_json::from_value(args).map_err(|_| json!(DENIED))?;
    snapshot(&request, || {
        crate::storage::registered_project(&request.project)
            .map_err(|_| ())?
            .filter(|record| record.remote.is_none())
            .map(|_| ())
            .ok_or(())
    })
    .map(|(bytes, truncated)| {
        json!({"bytes": base64::engine::general_purpose::STANDARD.encode(bytes), "truncated": truncated})
    })
    .map_err(|()| json!(DENIED))
}

fn components(path: &str) -> Result<Vec<&str>, ()> {
    if !path.starts_with('/')
        || path.len() > 4096
        || path.chars().any(|c| c.is_control() || c == '\\')
    {
        return Err(());
    }
    let parts: Vec<_> = path[1..].split('/').collect();
    if parts.len() > 64
        || parts
            .iter()
            .any(|p| p.is_empty() || *p == "." || *p == "..")
    {
        return Err(());
    }
    Ok(parts)
}

fn sensitive(part: &str) -> bool {
    let name = part.to_ascii_lowercase();
    let stem = name.split('.').next().unwrap_or_default();
    name.starts_with(".env")
        || matches!(
            name.as_str(),
            ".git"
                | ".gitconfig"
                | ".git-credentials"
                | ".bash_history"
                | ".zsh_history"
                | ".pi"
                | ".ssh"
                | ".aws"
                | ".azure"
                | ".gnupg"
                | ".config"
                | ".docker"
                | ".kube"
                | ".npmrc"
                | ".netrc"
                | ".pypirc"
        )
        || matches!(
            stem,
            "credentials" | "secret" | "secrets" | "id_rsa" | "id_ed25519" | "id_ecdsa" | "id_dsa"
        )
        || [".key", ".pem", ".p12", ".pfx", ".keystore"]
            .iter()
            .any(|ext| name.ends_with(ext))
}

fn snapshot(
    request: &Request,
    authorize: impl FnMut() -> Result<(), ()>,
) -> Result<(Vec<u8>, bool), ()> {
    let project = components(&request.project)?;
    let path = components(&request.path)?;
    if request.limit == 0
        || request.limit > MAX_BYTES
        || path.len() <= project.len()
        || !path.starts_with(&project)
        || path.iter().any(|part| sensitive(part))
    {
        return Err(());
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    return native::read(&path, project.len(), request.limit, authorize, || {});
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = authorize;
        Err(())
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod native {
    use std::{
        ffi::CString,
        fs::File,
        io::Read,
        mem::MaybeUninit,
        os::fd::{AsRawFd, FromRawFd, RawFd},
        time::{Duration, Instant},
    };

    type Stat = libc::stat;

    fn stat(fd: RawFd) -> Result<Stat, ()> {
        let mut value = MaybeUninit::uninit();
        // SAFETY: fstat initializes the supplied stat on success.
        if unsafe { libc::fstat(fd, value.as_mut_ptr()) } != 0 {
            return Err(());
        }
        Ok(unsafe { value.assume_init() })
    }

    fn entry(fd: RawFd, name: &CString) -> Result<Stat, ()> {
        let mut value = MaybeUninit::uninit();
        // SAFETY: name is NUL-terminated; no symlinks are followed.
        if unsafe {
            libc::fstatat(
                fd,
                name.as_ptr(),
                value.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        } != 0
        {
            return Err(());
        }
        Ok(unsafe { value.assume_init() })
    }

    fn open(fd: RawFd, name: &CString, directory: bool) -> Result<File, ()> {
        let flags = libc::O_RDONLY
            | libc::O_NOFOLLOW
            | libc::O_NONBLOCK
            | libc::O_CLOEXEC
            | libc::O_NOCTTY
            | if directory { libc::O_DIRECTORY } else { 0 };
        // SAFETY: borrowed directory and C string remain live during openat.
        let result = unsafe { libc::openat(fd, name.as_ptr(), flags) };
        if result < 0 {
            return Err(());
        }
        // SAFETY: openat returned a fresh owned descriptor.
        Ok(unsafe { File::from_raw_fd(result) })
    }

    fn stable(a: &Stat, b: &Stat) -> bool {
        // Sibling activity changes directory timestamps, size and link count.
        // Pin each directory by identity and permissions, not its contents.
        a.st_dev == b.st_dev
            && a.st_ino == b.st_ino
            && a.st_mode == b.st_mode
            && a.st_uid == b.st_uid
            && a.st_gid == b.st_gid
            && a.st_rdev == b.st_rdev
            && (a.st_mode & libc::S_IFMT == libc::S_IFDIR
                || (a.st_nlink == b.st_nlink
                    && a.st_size == b.st_size
                    && a.st_mtime == b.st_mtime
                    && a.st_mtime_nsec == b.st_mtime_nsec
                    && a.st_ctime == b.st_ctime
                    && a.st_ctime_nsec == b.st_ctime_nsec))
    }

    fn safe(stat: &Stat, project: bool, directory: bool) -> bool {
        // SAFETY: geteuid has no preconditions.
        let uid = unsafe { libc::geteuid() };
        let owner = stat.st_uid == uid || (!project && stat.st_uid == 0);
        // Root-owned sticky temporary ancestors are safe for an owned child;
        // never grant this exception to the project or its descendants.
        let sticky_ancestor =
            !project && directory && stat.st_uid == 0 && stat.st_mode & libc::S_ISVTX != 0;
        owner
            && (stat.st_mode & 0o022 == 0 || sticky_ancestor)
            && stat.st_mode & 0o6000 == 0
            && if directory {
                stat.st_mode & libc::S_IFMT == libc::S_IFDIR
            } else {
                stat.st_mode & libc::S_IFMT == libc::S_IFREG && stat.st_nlink == 1
            }
    }

    // Inspect ACLs as well as mode bits; never silently ignore metadata errors.
    #[cfg(target_os = "linux")]
    fn no_acl(file: &File) -> bool {
        let name = c"system.posix_acl_access";
        // SAFETY: null buffer with zero size queries the attribute length.
        let result =
            unsafe { libc::fgetxattr(file.as_raw_fd(), name.as_ptr(), std::ptr::null_mut(), 0) };
        result < 0
            && matches!(
                std::io::Error::last_os_error().raw_os_error(),
                Some(libc::ENODATA) | Some(libc::ENOTSUP)
            )
    }

    #[cfg(target_os = "macos")]
    fn no_acl(file: &File) -> bool {
        unsafe extern "C" {
            fn acl_get_fd_np(fd: libc::c_int, kind: libc::c_int) -> *mut libc::c_void;
            fn acl_get_entry(
                acl: *mut libc::c_void,
                entry_id: libc::c_int,
                entry: *mut *mut libc::c_void,
            ) -> libc::c_int;
            fn acl_get_tag_type(entry: *mut libc::c_void, tag: *mut libc::c_int) -> libc::c_int;
            fn acl_get_permset(
                entry: *mut libc::c_void,
                perms: *mut *mut libc::c_void,
            ) -> libc::c_int;
            fn acl_get_perm_np(perms: *mut libc::c_void, perm: libc::c_int) -> libc::c_int;
            fn acl_free(object: *mut libc::c_void) -> libc::c_int;
        }
        // SAFETY: Darwin's opaque ACL objects are owned until acl_free; entry
        // and permission pointers are borrowed from that live object.
        unsafe {
            let acl = acl_get_fd_np(file.as_raw_fd(), 0x100); // ACL_TYPE_EXTENDED
            if acl.is_null() {
                return std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT);
            }
            let valid = (|| {
                let mut id = 0; // ACL_FIRST_ENTRY, then ACL_NEXT_ENTRY
                loop {
                    let mut entry = std::ptr::null_mut();
                    if acl_get_entry(acl, id, &mut entry) != 0 {
                        return std::io::Error::last_os_error().raw_os_error()
                            == Some(libc::EINVAL);
                    }
                    id = -1;
                    let mut tag = 0;
                    if acl_get_tag_type(entry, &mut tag) != 0 {
                        return false;
                    }
                    if tag == 2 {
                        continue;
                    } // ACL_EXTENDED_DENY (e.g. macOS home folders)
                    if tag != 1 {
                        return false;
                    }
                    let mut perms = std::ptr::null_mut();
                    if acl_get_permset(entry, &mut perms) != 0 {
                        return false;
                    }
                    for bit in [2, 4, 5, 6, 8, 10, 12, 13] {
                        if acl_get_perm_np(perms, 1 << bit) != 0 {
                            return false;
                        }
                    }
                }
            })();
            acl_free(acl);
            valid
        }
    }

    struct Pin {
        file: File,
        initial: Stat,
        name: CString,
        project: bool,
    }

    pub(super) fn read(
        parts: &[&str],
        project_depth: usize,
        limit: usize,
        mut authorize: impl FnMut() -> Result<(), ()>,
        after_read: impl FnOnce(),
    ) -> Result<(Vec<u8>, bool), ()> {
        let deadline = Instant::now() + Duration::from_millis(1500);
        let check_time = || {
            if Instant::now() < deadline {
                Ok(())
            } else {
                Err(())
            }
        };
        authorize()?;
        check_time()?;
        let root = open(libc::AT_FDCWD, &CString::new("/").map_err(|_| ())?, true)?;
        let root_stat = stat(root.as_raw_fd())?;
        if !safe(&root_stat, false, true) || !no_acl(&root) {
            return Err(());
        }
        let mut pins: Vec<Pin> = Vec::with_capacity(parts.len());
        for (index, part) in parts.iter().enumerate() {
            check_time()?;
            let parent = pins
                .last()
                .map_or(root.as_raw_fd(), |pin| pin.file.as_raw_fd());
            let name = CString::new(*part).map_err(|_| ())?;
            let directory = index + 1 != parts.len();
            let project = index + 1 >= project_depth;
            let before = entry(parent, &name)?;
            // In particular, do not open a FIFO, socket or device observed here.
            // O_DIRECTORY protects directory opens; the final regular open uses
            // NONBLOCK/NOCTTY and must still match the preflight inode exactly.
            if !safe(&before, project, directory) {
                return Err(());
            }
            let file = open(parent, &name, directory)?;
            let opened = stat(file.as_raw_fd())?;
            if !stable(&before, &opened) || !no_acl(&file) {
                return Err(());
            }
            pins.push(Pin {
                file,
                initial: opened,
                name,
                project,
            });
        }
        let leaf = pins.last_mut().ok_or(())?;
        if leaf.initial.st_size < 0 {
            return Err(());
        }
        let mut bytes = Vec::with_capacity(limit + 1);
        let mut buffer = [0u8; 64 * 1024];
        while bytes.len() <= limit {
            check_time()?;
            let count = buffer.len().min(limit + 1 - bytes.len());
            let read = match leaf.file.read(&mut buffer[..count]) {
                Ok(n) => n,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return Err(()),
            };
            if read == 0 {
                break;
            }
            bytes.extend_from_slice(&buffer[..read]);
        }
        let expected = (leaf.initial.st_size as u64).min((limit + 1) as u64) as usize;
        if bytes.len() != expected {
            return Err(());
        }
        after_read();
        authorize()?;
        check_time()?;
        if !stable(&root_stat, &stat(root.as_raw_fd())?) || !no_acl(&root) {
            return Err(());
        }
        for (index, pin) in pins.iter().enumerate() {
            check_time()?;
            let parent = if index == 0 {
                root.as_raw_fd()
            } else {
                pins[index - 1].file.as_raw_fd()
            };
            let current = stat(pin.file.as_raw_fd())?;
            let linked = entry(parent, &pin.name)?;
            let directory = index + 1 != pins.len();
            if !stable(&pin.initial, &current)
                || !stable(&current, &linked)
                || !safe(&current, pin.project, directory)
                || !no_acl(&pin.file)
            {
                return Err(());
            }
        }
        check_time()?;
        let truncated = bytes.len() > limit;
        bytes.truncate(limit);
        Ok((bytes, truncated))
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod tests {
    use super::*;
    use std::{
        fs,
        os::unix::fs::{symlink, PermissionsExt},
        path::PathBuf,
    };

    fn fixture() -> (tempfile::TempDir, Request) {
        let temp = tempfile::tempdir().unwrap();
        fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let project = temp.path().canonicalize().unwrap().join("project");
        fs::create_dir(&project).unwrap();
        fs::set_permissions(&project, fs::Permissions::from_mode(0o700)).unwrap();
        let path = project.join("file.txt");
        fs::write(&path, b"hello").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        (
            temp,
            Request {
                project: project.to_str().unwrap().into(),
                path: path.to_str().unwrap().into(),
                limit: 5,
            },
        )
    }

    #[test]
    fn normal_empty_exact_and_truncated() {
        let (_temp, mut r) = fixture();
        assert_eq!(snapshot(&r, || Ok(())).unwrap(), (b"hello".to_vec(), false));
        r.limit = 3;
        assert_eq!(snapshot(&r, || Ok(())).unwrap(), (b"hel".to_vec(), true));
        fs::write(&r.path, b"").unwrap();
        assert_eq!(snapshot(&r, || Ok(())).unwrap(), (vec![], false));
    }

    #[test]
    fn registration_is_rechecked_after_read() {
        let mut calls = 0;
        let (_temp, r) = fixture();
        assert!(snapshot(&r, || {
            calls += 1;
            if calls == 1 {
                Ok(())
            } else {
                Err(())
            }
        })
        .is_err());
        assert_eq!(calls, 2);
    }

    #[test]
    fn rejects_traversal_outside_sensitive_and_invalid_limits() {
        let (_temp, mut r) = fixture();
        let original = r.path.clone();
        assert!(!sensitive(".gitignore"));
        assert!(!sensitive(".github"));
        assert!(sensitive(".PI"));
        for suffix in [
            "../file.txt",
            "./file.txt",
            "dir/../file.txt",
            ".env.local",
            ".envrc",
            ".git/config",
            "credentials.json",
            "secrets",
            "id_ed25519",
            "cert.pem",
            "dir//file",
        ] {
            r.path = format!("{}/{suffix}", r.project);
            assert!(snapshot(&r, || Ok(())).is_err(), "{suffix}");
        }
        r.path = format!("{}-other/file.txt", r.project);
        assert!(snapshot(&r, || Ok(())).is_err());
        r.path = original;
        for limit in [0, MAX_BYTES + 1] {
            r.limit = limit;
            assert!(snapshot(&r, || Ok(())).is_err());
        }
        for value in [
            json!({"project":"/x","path":"/x/a","limit":1.5}),
            json!({"project":"/x","path":"/x/a","limit":-1}),
        ] {
            assert!(invoke(value).is_err());
        }
    }

    #[test]
    fn rejects_symlinks_hardlinks_fifo_and_directories() {
        let (_temp, mut r) = fixture();
        let original = r.path.clone();
        let alias = PathBuf::from(&r.project).join("alias");
        symlink(&original, &alias).unwrap();
        r.path = alias.to_str().unwrap().into();
        assert!(snapshot(&r, || Ok(())).is_err());
        fs::remove_file(&alias).unwrap();
        fs::hard_link(&original, &alias).unwrap();
        r.path = original.clone();
        assert!(snapshot(&r, || Ok(())).is_err());
        fs::remove_file(&alias).unwrap();
        fs::create_dir(&alias).unwrap();
        fs::set_permissions(&alias, fs::Permissions::from_mode(0o700)).unwrap();
        r.path = alias.to_str().unwrap().into();
        assert!(snapshot(&r, || Ok(())).is_err());
        fs::remove_dir(&alias).unwrap();
        let fifo = std::ffi::CString::new(alias.to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        r.path = alias.to_str().unwrap().into();
        assert!(snapshot(&r, || Ok(())).is_err());
        fs::remove_file(&alias).unwrap();
        symlink(&r.project, &alias).unwrap();
        r.path = format!("{}/file.txt", alias.display());
        assert!(snapshot(&r, || Ok(())).is_err());
        r.path = r.project.clone();
        assert!(snapshot(&r, || Ok(())).is_err());
        let ancestor_alias = PathBuf::from(&r.project).with_file_name("redirect");
        symlink(&r.project, &ancestor_alias).unwrap();
        r.project = ancestor_alias.to_str().unwrap().into();
        r.path = format!("{}/file.txt", r.project);
        assert!(snapshot(&r, || Ok(())).is_err());
    }

    #[test]
    fn rejects_unsafe_file_and_project_permissions() {
        let (_temp, r) = fixture();
        for mode in [0o666, 0o620, 0o4644] {
            fs::set_permissions(&r.path, fs::Permissions::from_mode(mode)).unwrap();
            assert!(snapshot(&r, || Ok(())).is_err());
        }
        fs::set_permissions(&r.path, fs::Permissions::from_mode(0o600)).unwrap();
        fs::set_permissions(&r.project, fs::Permissions::from_mode(0o777)).unwrap();
        assert!(snapshot(&r, || Ok(())).is_err());
    }

    #[test]
    fn rejects_unsafe_ancestors_and_expired_deadline() {
        let (temp, r) = fixture();
        fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o770)).unwrap();
        assert!(snapshot(&r, || Ok(())).is_err());
        fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o700)).unwrap();
        let parts = components(&r.path).unwrap();
        assert!(native::read(
            &parts,
            components(&r.project).unwrap().len(),
            r.limit,
            || Ok(()),
            || std::thread::sleep(std::time::Duration::from_millis(1550)),
        )
        .is_err());
    }

    #[test]
    fn sibling_changes_do_not_invalidate_a_pinned_path() {
        let (temp, r) = fixture();
        let result = native::read(
            &components(&r.path).unwrap(),
            components(&r.project).unwrap().len(),
            r.limit,
            || Ok(()),
            || {
                fs::create_dir(temp.path().join("other-project")).unwrap();
                fs::create_dir(std::path::Path::new(&r.project).join("other-folder")).unwrap();
            },
        );
        assert_eq!(result, Ok((b"hello".to_vec(), false)));
    }

    #[test]
    fn rejects_mutation_file_replacement_and_directory_replacement() {
        for action in 0..4 {
            let (_temp, r) = fixture();
            let parts = components(&r.path).unwrap();
            let mut reached_hook = false;
            assert!(native::read(
                &parts,
                components(&r.project).unwrap().len(),
                r.limit,
                || Ok(()),
                || {
                    reached_hook = true;
                    match action {
                        0 => fs::write(&r.path, b"other").unwrap(),
                        1 => {
                            fs::rename(&r.path, format!("{}.old", r.path)).unwrap();
                            fs::write(&r.path, b"hello").unwrap();
                        }
                        2 => {
                            fs::rename(&r.project, format!("{}.old", r.project)).unwrap();
                            fs::create_dir(&r.project).unwrap();
                            fs::write(&r.path, b"hello").unwrap();
                        }
                        _ => fs::hard_link(&r.path, format!("{}.link", r.path)).unwrap(),
                    }
                }
            )
            .is_err());
            assert!(reached_hook);
        }
    }
}
