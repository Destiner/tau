//! Bounded snapshots of explicitly selected local files; no project-root restriction.
use serde_json::{json, Value};

const MAX_BYTES: u64 = 16 * 1024 * 1024;

/// Accepts `{path: string, limit: integer}` (0..=16 MiB), returning `{base64, size}`.
/// Errors deliberately contain neither the path nor OS error details.
pub fn invoke(args: Value) -> Result<Value, Value> {
    snapshot(args).map_err(|_| json!({"code": "attachment_input_failed"}))
}

fn snapshot(args: Value) -> Result<Value, ()> {
    let args = args.as_object().ok_or(())?;
    if args.len() != 2 {
        return Err(());
    }
    let path = args.get("path").and_then(Value::as_str).ok_or(())?;
    let limit = args.get("limit").and_then(Value::as_u64).ok_or(())?;
    if limit > MAX_BYTES {
        return Err(());
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        unix::snapshot(path, limit)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (path, limit);
        Err(())
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
mod unix {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::{json, Value};
    use std::{
        ffi::CString,
        fs::{File, Metadata},
        io::Read,
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::fs::MetadataExt,
        },
    };

    fn open_at(parent: libc::c_int, name: &str, directory: bool) -> Result<File, ()> {
        let name = CString::new(name).map_err(|_| ())?;
        let flags = libc::O_RDONLY
            | libc::O_NOFOLLOW
            | libc::O_CLOEXEC
            | libc::O_NONBLOCK
            | if directory { libc::O_DIRECTORY } else { 0 };
        // Each lookup is relative to an owned, already-open directory, never a re-resolved path.
        let fd = unsafe { libc::openat(parent, name.as_ptr(), flags) };
        if fd < 0 {
            return Err(());
        }
        // SAFETY: openat returned a new descriptor owned exclusively by this File.
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    fn open(path: &str) -> Result<File, ()> {
        // Path::components normalizes repeated separators and '.', so validate the raw spelling.
        if path.len() > 4096 || !path.starts_with('/') || path.contains('\0') {
            return Err(());
        }
        let parts: Vec<_> = path[1..].split('/').collect();
        if parts
            .iter()
            .any(|part| part.is_empty() || *part == "." || *part == "..")
        {
            return Err(());
        }
        let mut file = open_at(libc::AT_FDCWD, "/", true)?;
        for (index, part) in parts.iter().enumerate() {
            file = open_at(file.as_raw_fd(), part, index + 1 < parts.len())?;
        }
        Ok(file)
    }

    fn unchanged(before: &Metadata, after: &Metadata) -> bool {
        before.dev() == after.dev()
            && before.ino() == after.ino()
            && before.mode() == after.mode()
            && before.nlink() == after.nlink()
            && before.uid() == after.uid()
            && before.gid() == after.gid()
            && before.len() == after.len()
            && before.mtime() == after.mtime()
            && before.mtime_nsec() == after.mtime_nsec()
            && before.ctime() == after.ctime()
            && before.ctime_nsec() == after.ctime_nsec()
    }

    fn read_snapshot(file: File, before: Metadata, limit: u64) -> Result<Vec<u8>, ()> {
        if !before.is_file() || before.len() > limit {
            return Err(());
        }
        let mut bytes = Vec::with_capacity(before.len() as usize);
        // One extra byte detects growth without letting a concurrent writer extend the read forever.
        let mut reader = file.take(before.len() + 1);
        reader.read_to_end(&mut bytes).map_err(|_| ())?;
        let after = reader.get_ref().metadata().map_err(|_| ())?;
        if bytes.len() as u64 != before.len() || !unchanged(&before, &after) {
            return Err(());
        }
        Ok(bytes)
    }

    pub(super) fn snapshot(path: &str, limit: u64) -> Result<Value, ()> {
        let file = open(path)?;
        let before = file.metadata().map_err(|_| ())?;
        let bytes = read_snapshot(file, before, limit)?;
        // At most 22,369,624 base64 bytes plus fixed JSON overhead: strictly below 32 MiB.
        Ok(json!({"base64": STANDARD.encode(&bytes), "size": bytes.len()}))
    }

    #[cfg(test)]
    mod tests {
        use super::super::{invoke, MAX_BYTES};
        use super::*;
        use std::{fs, os::unix::fs::symlink, path::PathBuf};

        fn temp() -> tempfile::TempDir {
            // macOS /tmp and /var are symlinks; resolve only the trusted test fixture root.
            let root = std::env::temp_dir().canonicalize().unwrap();
            tempfile::tempdir_in(root).unwrap()
        }

        fn request(path: impl Into<PathBuf>, limit: u64) -> Result<Value, Value> {
            invoke(json!({"path": path.into(), "limit": limit}))
        }

        #[test]
        fn binary_and_empty_files_in_spaces_outside_repository() {
            let temp = temp();
            let directory = temp.path().join("attachment spaces");
            fs::create_dir(&directory).unwrap();
            let binary = directory.join("binary file");
            fs::write(&binary, [0, 255, 128, 10]).unwrap();
            assert_eq!(
                request(binary, 4).unwrap(),
                json!({"base64": "AP+ACg==", "size": 4})
            );
            let empty = directory.join("empty file");
            fs::write(&empty, []).unwrap();
            assert_eq!(request(empty, 0).unwrap(), json!({"base64": "", "size": 0}));
        }

        #[test]
        fn rejects_final_and_ancestor_symlinks() {
            let temp = temp();
            let directory = temp.path().join("real");
            fs::create_dir(&directory).unwrap();
            fs::write(directory.join("file"), b"data").unwrap();
            let alias = temp.path().join("alias");
            symlink(&directory, &alias).unwrap();
            assert!(request(alias.join("file"), 4).is_err());
            let link = directory.join("link");
            symlink(directory.join("file"), &link).unwrap();
            assert!(request(link, 4).is_err());
            let dangling = directory.join("dangling");
            symlink(directory.join("missing"), &dangling).unwrap();
            assert!(request(dangling, 4).is_err());
        }

        #[test]
        fn rejects_fifo_without_waiting_for_a_writer_and_directories() {
            let temp = temp();
            let fifo = temp.path().join("fifo");
            let name = CString::new(fifo.to_str().unwrap()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
            assert!(request(fifo, MAX_BYTES).is_err());
            assert!(request(temp.path(), MAX_BYTES).is_err());
            assert!(request("/dev/null", MAX_BYTES).is_err());
        }

        #[test]
        fn rejects_non_normalized_paths_and_malformed_requests() {
            for path in [
                "",
                "relative",
                "/",
                "//tmp/file",
                "/tmp//file",
                "/tmp/./file",
                "/tmp/../file",
                "/tmp/file/",
                "/tmp/\0file",
            ] {
                assert!(request(path, 1).is_err());
            }
            for args in [
                Value::Null,
                json!({}),
                json!({"path": "/file", "limit": -1}),
                json!({"path": "/file", "limit": 1.5}),
                json!({"path": "/file", "limit": "1"}),
                json!({"path": 5, "limit": 1}),
                json!({"path": "/file", "limit": 1, "extra": true}),
            ] {
                assert!(invoke(args).is_err());
            }
            assert!(request("/file", MAX_BYTES + 1).is_err());
        }

        #[test]
        fn enforces_limit_and_response_bound() {
            let temp = temp();
            let path = temp.path().join("large");
            let file = File::create(&path).unwrap();
            file.set_len(MAX_BYTES).unwrap();
            assert!(request(&path, MAX_BYTES - 1).is_err());
            let response = request(&path, MAX_BYTES).unwrap();
            assert_eq!(response["size"], MAX_BYTES);
            assert!(serde_json::to_vec(&response).unwrap().len() < 32 * 1024 * 1024);
            file.set_len(MAX_BYTES + 1).unwrap();
            assert!(request(&path, MAX_BYTES).is_err());
        }

        #[test]
        fn detects_growth_truncation_and_same_size_replacement() {
            let temp = temp();
            let path = temp.path().join("changing");
            for replacement in [b"longer".as_slice(), b"".as_slice(), b"new!".as_slice()] {
                fs::write(&path, b"old!").unwrap();
                let file = open(path.to_str().unwrap()).unwrap();
                let before = file.metadata().unwrap();
                fs::write(&path, replacement).unwrap();
                // Force a distinct timestamp without timing assumptions, even on coarse filesystems.
                file.set_times(std::fs::FileTimes::new().set_modified(std::time::UNIX_EPOCH))
                    .unwrap();
                assert!(read_snapshot(file, before, MAX_BYTES).is_err());
            }
        }

        #[test]
        fn errors_are_content_free() {
            let temp = temp();
            assert_eq!(
                request(temp.path().join("private missing name"), 1).unwrap_err(),
                json!({"code": "attachment_input_failed"})
            );
        }
    }
}
