//! Private, bounded attachment drafts. All child access is relative to a verified directory fd.
#![cfg(unix)]

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Map, Value};
use std::{
    ffi::CString,
    fs::{File, Metadata},
    io::{Read, Seek, SeekFrom, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::fs::MetadataExt,
    },
    path::{Component, Path},
    sync::Mutex,
};
use uuid::Uuid;

const NAME: &str = "gpui-attachment-drafts-v1.json";
const STAGING: &str = ".gpui-attachment-drafts-v1.tmp";
const CHUNK: usize = 1024 * 1024;
const MAX: u64 = 48 * 1024 * 1024;
type StoreResult<T> = Result<T, ()>;

struct Root {
    directory: File,
    scope: String,
}

struct Transaction {
    root: Root,
    token: String,
    file: File,
    size: u64,
}

impl Drop for Transaction {
    fn drop(&mut self) {
        // Never remove a substituted entry, including after publication or a root rename.
        let _ = remove_staging(&self.root, &self.file);
    }
}

// One serial writer per leased runtime. Dropping a failed host must also
// release its unfinished transaction so recovery can resume in the next host.
#[derive(Default)]
pub(super) struct Store {
    pending: Mutex<Option<Transaction>>,
}

fn open_at(directory: &File, name: &str, flags: i32, mode: libc::c_uint) -> StoreResult<File> {
    let name = CString::new(name).map_err(|_| ())?;
    let fd = unsafe {
        libc::openat(
            directory.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_CLOEXEC | libc::O_NOFOLLOW,
            mode,
        )
    };
    if fd < 0 {
        Err(())
    } else {
        Ok(unsafe { File::from_raw_fd(fd) })
    }
}

fn private_directory(file: &File) -> StoreResult<Metadata> {
    let metadata = file.metadata().map_err(|_| ())?;
    if !metadata.is_dir()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o7777 != 0o700
    {
        return Err(());
    }
    Ok(metadata)
}

fn root(path: &Path, lease: &File) -> StoreResult<Root> {
    let text = path.to_str().ok_or(())?;
    if !path.is_absolute() || path.canonicalize().map_err(|_| ())?.as_os_str() != path.as_os_str() {
        return Err(());
    }
    // Walk from / without following even intermediate symlinks; canonicalize alone races.
    let mut directory = File::open("/").map_err(|_| ())?;
    for part in path.components() {
        match part {
            Component::RootDir => (),
            Component::Normal(name) => {
                directory = open_at(
                    &directory,
                    name.to_str().ok_or(())?,
                    libc::O_RDONLY | libc::O_DIRECTORY,
                    0,
                )?;
            }
            _ => return Err(()),
        }
    }
    let metadata = private_directory(&directory)?;
    let leased = private_directory(lease)?;
    if metadata.dev() != leased.dev() || metadata.ino() != leased.ino() {
        return Err(());
    }
    let scope = serde_json::to_string(&(text, metadata.dev(), metadata.ino())).map_err(|_| ())?;
    Ok(Root { directory, scope })
}

fn safe_file(file: &File) -> StoreResult<Metadata> {
    let metadata = file.metadata().map_err(|_| ())?;
    if !metadata.is_file()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o7777 != 0o600
        || metadata.nlink() != 1
        || metadata.len() > MAX
    {
        return Err(());
    }
    Ok(metadata)
}

fn revision(metadata: &Metadata) -> String {
    format!(
        "{}:{}:{}:{}:{}:{}:{}",
        metadata.dev(),
        metadata.ino(),
        metadata.len(),
        metadata.mtime(),
        metadata.mtime_nsec(),
        metadata.ctime(),
        metadata.ctime_nsec()
    )
}

fn existing_named(root: &Root, name: &str) -> StoreResult<Option<(File, Metadata)>> {
    let name = CString::new(name).map_err(|_| ())?;
    // O_NONBLOCK prevents a malicious FIFO from hanging before fstat rejects it.
    let fd = unsafe {
        libc::openat(
            root.directory.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK,
            0,
        )
    };
    if fd < 0 {
        return if std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT) {
            Ok(None)
        } else {
            Err(())
        };
    }
    let file = unsafe { File::from_raw_fd(fd) };
    let metadata = safe_file(&file)?;
    Ok(Some((file, metadata)))
}

fn existing(root: &Root) -> StoreResult<Option<(File, Metadata)>> {
    existing_named(root, NAME)
}

fn remove_staging(root: &Root, file: &File) -> StoreResult<()> {
    let Some((_, metadata)) = existing_named(root, STAGING)? else {
        return Ok(());
    };
    if revision(&metadata) != revision(&safe_file(file)?) {
        return Err(());
    }
    let name = CString::new(STAGING).map_err(|_| ())?;
    // Runtime's exclusive lease serializes directory mutations. Both verification and
    // unlink use the pinned root fd; replacing the root path cannot redirect cleanup.
    if unsafe { libc::unlinkat(root.directory.as_raw_fd(), name.as_ptr(), 0) } != 0 {
        return Err(());
    }
    Ok(())
}

fn current_revision(root: &Root) -> StoreResult<String> {
    Ok(existing(root)?
        .map(|(_, metadata)| revision(&metadata))
        .unwrap_or_default())
}

fn keys(args: &Map<String, Value>, required: &[&str], optional: &[&str]) -> StoreResult<()> {
    if required.iter().any(|key| !args.contains_key(*key))
        || args
            .keys()
            .any(|key| !required.contains(&key.as_str()) && !optional.contains(&key.as_str()))
    {
        return Err(());
    }
    Ok(())
}

fn string<'a>(args: &'a Map<String, Value>, key: &str) -> StoreResult<&'a str> {
    args.get(key).and_then(Value::as_str).ok_or(())
}

fn token(args: &Map<String, Value>) -> StoreResult<&str> {
    let text = string(args, "token")?;
    let parsed = Uuid::parse_str(text).map_err(|_| ())?;
    if parsed.get_version_num() != 4 || parsed.to_string() != text {
        return Err(());
    }
    Ok(text)
}

impl Store {
    fn execute(&self, root: Root, value: Value) -> StoreResult<Value> {
        let args = value.as_object().ok_or(())?;
        let op = string(args, "op")?;
        let mut pending = self.pending.lock().map_err(|_| ())?;
        match op {
            "read" => {
                keys(args, &["op", "offset"], &["revision"])?;
                let offset = args
                    .get("offset")
                    .and_then(Value::as_u64)
                    .filter(|n| *n <= MAX)
                    .ok_or(())?;
                let expected = args
                    .get("revision")
                    .map(|v| v.as_str().ok_or(()))
                    .transpose()?;
                let Some((mut file, metadata)) = existing(&root)? else {
                    if expected.is_some_and(|value| !value.is_empty()) {
                        return Err(());
                    }
                    return Ok(json!({"scope": root.scope, "size": 0, "data": "", "revision": ""}));
                };
                let rev = revision(&metadata);
                if expected.is_some_and(|value| value != rev) {
                    return Err(());
                }
                let count = metadata.len().saturating_sub(offset).min(CHUNK as u64) as usize;
                let mut bytes = vec![0; count];
                file.seek(SeekFrom::Start(offset)).map_err(|_| ())?;
                file.read_exact(&mut bytes).map_err(|_| ())?;
                if revision(&safe_file(&file)?) != rev || current_revision(&root)? != rev {
                    return Err(());
                }
                Ok(
                    json!({"scope": root.scope, "size": metadata.len(), "data": STANDARD.encode(bytes), "revision": rev}),
                )
            }
            "begin" => {
                keys(args, &["op"], &[])?;
                current_revision(&root)?;
                if pending.is_some() {
                    return Err(());
                }
                // A crash leaves at most one bounded file per root, independent of tokens.
                // Unsafe leftovers are evidence of corruption, not files we may heal.
                if let Some((file, _)) = existing_named(&root, STAGING)? {
                    remove_staging(&root, &file)?;
                }
                let token = Uuid::new_v4().to_string();
                let file = open_at(
                    &root.directory,
                    STAGING,
                    libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
                    0o600,
                )?;
                let tx = Transaction {
                    token: token.clone(),
                    root,
                    file,
                    size: 0,
                };
                // An unusual umask must fail closed, not create an unusable transaction.
                safe_file(&tx.file)?;
                *pending = Some(tx);
                Ok(json!({"token": token}))
            }
            "append" => {
                keys(args, &["op", "token", "data"], &[])?;
                let token = token(args)?;
                let data = string(args, "data")?;
                if data.len() > CHUNK.div_ceil(3) * 4 {
                    return Err(());
                }
                let bytes = STANDARD.decode(data).map_err(|_| ())?;
                if bytes.len() > CHUNK {
                    return Err(());
                }
                let tx = pending
                    .as_mut()
                    .filter(|tx| tx.token == token && tx.root.scope == root.scope)
                    .ok_or(())?;
                if tx.size + bytes.len() as u64 > MAX || safe_file(&tx.file)?.len() != tx.size {
                    return Err(());
                }
                if tx.file.write_all(&bytes).is_err() {
                    *pending = None;
                    return Err(());
                }
                tx.size += bytes.len() as u64;
                Ok(json!({}))
            }
            "commit" => {
                keys(args, &["op", "token", "revision"], &[])?;
                let token = token(args)?;
                let expected = string(args, "revision")?;
                let tx = pending
                    .as_ref()
                    .filter(|tx| tx.token == token && tx.root.scope == root.scope)
                    .ok_or(())?;
                if safe_file(&tx.file)?.len() != tx.size {
                    return Err(());
                }
                tx.file.sync_all().map_err(|_| ())?;
                if current_revision(&root)? != expected {
                    return Err(());
                }
                let name = CString::new(STAGING).map_err(|_| ())?;
                let destination = CString::new(NAME).map_err(|_| ())?;
                // Confirm the staging entry still names our descriptor before publishing it.
                let staging = open_at(
                    &root.directory,
                    STAGING,
                    libc::O_RDONLY | libc::O_NONBLOCK,
                    0,
                )?;
                if revision(&safe_file(&staging)?) != revision(&safe_file(&tx.file)?) {
                    return Err(());
                }
                if unsafe {
                    libc::renameat(
                        root.directory.as_raw_fd(),
                        name.as_ptr(),
                        root.directory.as_raw_fd(),
                        destination.as_ptr(),
                    )
                } != 0
                {
                    return Err(());
                }
                // A sync failure is an ambiguous commit: consume the token, never retry publication.
                let result = root.directory.sync_all().map_err(|_| ());
                *pending = None;
                result?;
                Ok(json!({}))
            }
            "abort" => {
                keys(args, &["op", "token"], &[])?;
                let token = token(args)?;
                if !pending
                    .as_ref()
                    .is_some_and(|tx| tx.token == token && tx.root.scope == root.scope)
                {
                    return Err(());
                }
                *pending = None;
                Ok(json!({}))
            }
            _ => Err(()),
        }
    }

    /// Errors deliberately contain no filesystem paths, supplied data, or OS diagnostics.
    /// Revisions are opaque metadata snapshots; the absent file's revision is the empty string.
    /// A failed commit retains its token for abort/retry, except after a successful rename.
    pub(super) fn invoke_leased(
        &self,
        path: &Path,
        lease: &File,
        args: Value,
    ) -> Result<Value, Value> {
        root(path, lease)
            .and_then(|root| self.execute(root, args))
            .map_err(|()| json!({"error": "Attachment storage operation failed."}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, OpenOptionsExt, PermissionsExt};

    fn fixture() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        (dir, root)
    }

    impl Store {
        fn invoke(&self, root: &Path, args: Value) -> Result<Value, Value> {
            self.invoke_leased(root, &File::open(root).unwrap(), args)
        }

        fn begin(&self, root: &Path) -> String {
            self.invoke(root, json!({"op":"begin"})).unwrap()["token"]
                .as_str()
                .unwrap()
                .to_owned()
        }

        fn append(&self, root: &Path, token: &str, bytes: &[u8]) {
            self.invoke(
                root,
                json!({"op":"append", "token":token, "data":STANDARD.encode(bytes)}),
            )
            .unwrap();
        }

        fn abort(&self, root: &Path, token: &str) {
            self.invoke(root, json!({"op":"abort", "token":token}))
                .unwrap();
        }
    }

    fn private_file(path: &Path, bytes: &[u8]) -> File {
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(path)
            .unwrap();
        file.write_all(bytes).unwrap();
        file
    }

    #[test]
    fn leave_restart_orphan() {
        let Some(path) = std::env::var_os("TAU_ATTACHMENT_STORE_CRASH_ROOT") else {
            return;
        };
        let path = Path::new(&path);
        let store = Store::default();
        let token = store.begin(path);
        store.append(path, &token, b"uncommitted");
        store
            .pending
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .file
            .set_len(MAX)
            .unwrap();
        // Exit without destructors, just as on a crash (but without a core dump).
        std::process::exit(0);
    }

    #[test]
    fn restart_orphans_are_bounded_and_never_replace_checkpoint() {
        let store = Store::default();
        let (_dir, root) = fixture();
        private_file(&root.join(NAME), b"checkpoint");
        for _ in 0..3 {
            assert!(std::process::Command::new(std::env::current_exe().unwrap())
                .arg("--exact")
                .arg(format!(
                    "{}::leave_restart_orphan",
                    module_path!().split_once("::").unwrap().1
                ))
                .env("TAU_ATTACHMENT_STORE_CRASH_ROOT", &root)
                .status()
                .unwrap()
                .success());
            assert_eq!(std::fs::metadata(root.join(STAGING)).unwrap().len(), MAX);
            assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2);
            assert_eq!(std::fs::read(root.join(NAME)).unwrap(), b"checkpoint");
        }
        let token = store.begin(&root);
        assert_eq!(Uuid::parse_str(&token).unwrap().get_version_num(), 4);
        assert_eq!(std::fs::metadata(root.join(STAGING)).unwrap().len(), 0);
        store.append(&root, &token, b"new draft");
        store.abort(&root, &token);
        assert!(!root.join(STAGING).exists());
        assert_eq!(std::fs::read(root.join(NAME)).unwrap(), b"checkpoint");
    }

    #[test]
    fn unsafe_stale_staging_fails_closed() {
        let store = Store::default();
        let (_dir, root) = fixture();
        let (_outside_dir, outside) = fixture();
        let target = outside.join("target");
        private_file(&target, b"untouched");
        private_file(&root.join(NAME), b"checkpoint");
        let stage = root.join(STAGING);
        for kind in [
            "symlink",
            "hardlink",
            "directory",
            "permissions",
            "oversize",
            "fifo",
        ] {
            match kind {
                "symlink" => symlink(&target, &stage).unwrap(),
                "hardlink" => std::fs::hard_link(&target, &stage).unwrap(),
                "directory" => std::fs::create_dir(&stage).unwrap(),
                "permissions" => {
                    private_file(&stage, b"unsafe")
                        .set_permissions(std::fs::Permissions::from_mode(0o644))
                        .unwrap();
                }
                "oversize" => private_file(&stage, b"").set_len(MAX + 1).unwrap(),
                "fifo" => {
                    let name = CString::new(stage.to_str().unwrap()).unwrap();
                    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
                }
                _ => unreachable!(),
            }
            let before = std::fs::symlink_metadata(&stage).unwrap();
            for _ in 0..3 {
                assert!(
                    store.invoke(&root, json!({"op":"begin"})).is_err(),
                    "{kind}"
                );
            }
            assert_eq!(
                revision(&before),
                revision(&std::fs::symlink_metadata(&stage).unwrap()),
                "{kind}"
            );
            assert_eq!(std::fs::read(&target).unwrap(), b"untouched");
            assert_eq!(std::fs::read(root.join(NAME)).unwrap(), b"checkpoint");
            if kind == "directory" {
                std::fs::remove_dir(&stage).unwrap();
            } else {
                std::fs::remove_file(&stage).unwrap();
            }
        }
        let token = store.begin(&root);
        store.abort(&root, &token);
    }

    #[test]
    fn staging_substitution_is_neither_published_nor_removed() {
        let store = Store::default();
        let (_dir, root) = fixture();
        private_file(&root.join(NAME), b"checkpoint");
        let token = store.begin(&root);
        store.append(&root, &token, b"draft");
        std::fs::rename(root.join(STAGING), root.join("saved")).unwrap();
        private_file(&root.join(STAGING), b"substituted");
        let lease = File::open(&root).unwrap();
        let rev = current_revision(&super::root(&root, &lease).unwrap()).unwrap();
        assert!(store
            .invoke(&root, json!({"op":"commit","token":token,"revision":rev}))
            .is_err());
        store.abort(&root, &token);
        assert_eq!(std::fs::read(root.join(STAGING)).unwrap(), b"substituted");
        assert_eq!(std::fs::read(root.join(NAME)).unwrap(), b"checkpoint");
    }

    #[test]
    fn root_replacement_cannot_redirect_transaction_or_cleanup() {
        let store = Store::default();
        let (_dir, root) = fixture();
        let lease = File::open(&root).unwrap();
        let moved = root.with_extension("moved");
        let token = store.begin(&root);
        store.append(&root, &token, b"draft");
        std::fs::rename(&root, &moved).unwrap();
        std::fs::create_dir(&root).unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        private_file(&root.join(STAGING), b"replacement");
        assert!(Store::default()
            .invoke_leased(&root, &lease, json!({"op":"begin"}))
            .is_err());
        assert!(Store::default()
            .invoke_leased(&root, &lease, json!({"op":"read","offset":0}))
            .is_err());
        private_file(&root.join(NAME), b"checkpoint");
        assert!(store
            .invoke(&root, json!({"op":"abort","token":token}))
            .is_err());
        assert!(store
            .invoke(&root, json!({"op":"commit","token":token,"revision":""}))
            .is_err());
        // The same inode at a different path must not acquire a second transaction.
        assert!(store.invoke(&moved, json!({"op":"begin"})).is_err());
        drop(store);
        assert!(!moved.join(STAGING).exists());
        assert_eq!(std::fs::read(root.join(STAGING)).unwrap(), b"replacement");
        assert_eq!(std::fs::read(root.join(NAME)).unwrap(), b"checkpoint");
        std::fs::remove_dir(&moved).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn failed_staging_validation_does_not_leak_descriptors() {
        let store = Store::default();
        let (_dir, root) = fixture();
        private_file(&root.join(STAGING), b"unsafe")
            .set_permissions(std::fs::Permissions::from_mode(0o644))
            .unwrap();
        let descriptors = || {
            std::fs::read_dir("/proc/self/fd")
                .unwrap()
                .flatten()
                .filter_map(|entry| std::fs::read_link(entry.path()).ok())
                .filter(|path| path.starts_with(&root))
                .count()
        };
        let before = descriptors();
        for _ in 0..128 {
            assert!(store.invoke(&root, json!({"op":"begin"})).is_err());
        }
        assert_eq!(descriptors(), before);
        std::fs::remove_file(root.join(STAGING)).unwrap();
        for _ in 0..128 {
            private_file(&root.join(STAGING), b"orphan");
            let token = store.begin(&root);
            store.abort(&root, &token);
        }
        assert_eq!(descriptors(), before);
    }

    #[test]
    fn streams_and_checks_revisions() {
        let store = Store::default();
        let (_dir, root) = fixture();
        let absent = store
            .invoke(&root, json!({"op":"read","offset":0}))
            .unwrap();
        assert_eq!(absent["revision"], "");
        assert_eq!(absent["data"], "");
        let metadata = std::fs::metadata(&root).unwrap();
        assert_eq!(
            absent["scope"],
            json!(
                serde_json::to_string(&(root.to_str().unwrap(), metadata.dev(), metadata.ino()))
                    .unwrap()
            )
        );
        let token = store.begin(&root);
        let first = vec![42; CHUNK];
        store.append(&root, &token, &first);
        store.append(&root, &token, b"end");
        store
            .invoke(&root, json!({"op":"commit","token":token,"revision":""}))
            .unwrap();
        let read = store
            .invoke(&root, json!({"op":"read","offset":0}))
            .unwrap();
        assert_eq!(read["size"], CHUNK + 3);
        assert_eq!(
            STANDARD.decode(read["data"].as_str().unwrap()).unwrap(),
            first
        );
        let tail = store
            .invoke(
                &root,
                json!({"op":"read","offset":CHUNK,"revision":read["revision"]}),
            )
            .unwrap();
        assert_eq!(tail["data"], STANDARD.encode(b"end"));
        let token = store.begin(&root);
        store.append(&root, &token, b"replacement");
        assert!(store
            .invoke(&root, json!({"op":"commit","token":token,"revision":""}))
            .is_err());
        store
            .invoke(
                &root,
                json!({"op":"commit","token":token,"revision":read["revision"]}),
            )
            .unwrap();
        assert!(store
            .invoke(
                &root,
                json!({"op":"read","offset":0,"revision":read["revision"]})
            )
            .is_err());
        assert_eq!(std::fs::read(root.join(NAME)).unwrap(), b"replacement");
        assert!(store
            .invoke(&root, json!({"op":"abort","token":token}))
            .is_err());
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 1);
    }

    #[test]
    fn rejects_unsafe_roots_files_and_does_not_heal() {
        let store = Store::default();
        let (_dir, root) = fixture();
        let (_outside, outside) = fixture();
        let target = outside.join("target");
        std::fs::write(&target, b"original").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
        symlink(&target, root.join(NAME)).unwrap();
        for op in [json!({"op":"read","offset":0}), json!({"op":"begin"})] {
            assert!(store.invoke(&root, op).is_err());
        }
        assert_eq!(std::fs::read(&target).unwrap(), b"original");
        std::fs::remove_file(root.join(NAME)).unwrap();
        std::fs::hard_link(&target, root.join(NAME)).unwrap();
        assert!(store.invoke(&root, json!({"op":"begin"})).is_err());
        std::fs::remove_file(root.join(NAME)).unwrap();
        std::fs::write(root.join(NAME), b"unsafe").unwrap();
        std::fs::set_permissions(root.join(NAME), std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(store.invoke(&root, json!({"op":"begin"})).is_err());
        std::fs::remove_file(root.join(NAME)).unwrap();
        std::fs::create_dir(root.join(NAME)).unwrap();
        assert!(store
            .invoke(&root, json!({"op":"read","offset":0}))
            .is_err());
        symlink(&root, outside.join("alias")).unwrap();
        assert!(store
            .invoke(&outside.join("alias"), json!({"op":"begin"}))
            .is_err());
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(store.invoke(&root, json!({"op":"begin"})).is_err());
    }

    #[test]
    fn validates_protocol_tokens_and_transaction_isolation() {
        let store = Store::default();
        let (_dir, root) = fixture();
        let (_other, other) = fixture();
        for args in [
            json!({"op":"begin","extra":true}),
            json!({"op":"read","offset":-1}),
            json!({"op":"read","offset":0.5}),
            json!({"op":"read","offset":0,"revision":null}),
            json!({"op":"read"}),
            json!({"op":"unknown"}),
            json!([]),
        ] {
            assert!(store.invoke(&root, args).is_err());
        }
        let token = store.begin(&root);
        assert!(store.invoke(&root, json!({"op":"begin"})).is_err());
        assert!(store
            .invoke(&other, json!({"op":"abort","token":token}))
            .is_err());
        assert!(store
            .invoke(&root, json!({"op":"abort","token":token.to_uppercase()}))
            .is_err());
        assert!(store
            .invoke(&root, json!({"op":"append","token":token,"data":"!"}))
            .is_err());
        assert!(store
            .invoke(
                &root,
                json!({"op":"append","token":token,"data":STANDARD.encode(vec![0; CHUNK + 1])})
            )
            .is_err());
        store.abort(&root, &token);
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
        assert!(store
            .invoke(&root, json!({"op":"abort","token":token}))
            .is_err());
    }

    #[test]
    fn replacing_host_releases_interrupted_write() {
        let (_dir, root) = fixture();
        let store = Store::default();
        let first = store.begin(&root);
        store.append(&root, &first, b"unfinished");
        drop(store);
        assert!(!root.join(STAGING).exists());
        let next = Store::default();
        let second = next.begin(&root);
        assert!(next
            .invoke(&root, json!({"op":"abort","token":first}))
            .is_err());
        next.abort(&root, &second);
    }

    #[test]
    fn enforces_aggregate_limit_and_rejects_unsafe_commit_destination() {
        let store = Store::default();
        let (_dir, root) = fixture();
        let token = store.begin(&root);
        let bytes = vec![1; CHUNK];
        for _ in 0..48 {
            store.append(&root, &token, &bytes);
        }
        assert!(store
            .invoke(
                &root,
                json!({"op":"append","token":token,"data":STANDARD.encode(b"x")})
            )
            .is_err());
        symlink("missing", root.join(NAME)).unwrap();
        assert!(store
            .invoke(&root, json!({"op":"commit","token":token,"revision":""}))
            .is_err());
        assert!(std::fs::symlink_metadata(root.join(NAME))
            .unwrap()
            .file_type()
            .is_symlink());
        store.abort(&root, &token);
        std::fs::remove_file(root.join(NAME)).unwrap();
        let file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(root.join(NAME))
            .unwrap();
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .unwrap();
        file.set_len(MAX + 1).unwrap();
        assert!(store.invoke(&root, json!({"op":"begin"})).is_err());
    }
}
