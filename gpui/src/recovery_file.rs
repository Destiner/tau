use crate::drafts::Draft;
use serde::{Deserialize, Serialize};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const MAX_BYTES: usize = 8 * 1024 * 1024;
const VERSION: u32 = 1;
const FILE_NAME: &str = "gpui-drafts.json";
const TEMP_NAME: &str = "gpui-drafts.json.tmp";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    version: u32,
    records: Vec<Draft>,
}

#[derive(Serialize)]
struct Snapshot<'a> {
    version: u32,
    records: WorkRecords<'a>,
}

struct WorkRecords<'a>(&'a [Draft]);

impl Serialize for WorkRecords<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeSeq;
        let mut sequence = serializer.serialize_seq(None)?;
        for record in self.0 {
            if !record.draft.is_empty() || !record.failed.is_empty() || !record.uncertain.is_empty()
            {
                sequence.serialize_element(record)?;
            }
        }
        sequence.end()
    }
}

pub(crate) struct RecoveryFile {
    directory: PathBuf,
    directory_handle: File,
    access: Mutex<()>,
}

impl RecoveryFile {
    pub(crate) fn open(directory: &Path) -> io::Result<Self> {
        check_directory(directory)?;
        let directory_handle = open_read(directory)?;
        same_file(
            &fs::symlink_metadata(directory)?,
            &directory_handle.metadata()?,
        )?;
        let store = Self {
            directory: directory.to_owned(),
            directory_handle,
            access: Mutex::new(()),
        };
        store.load()?;
        Ok(store)
    }

    pub(crate) fn load(&self) -> io::Result<Vec<Draft>> {
        let _guard = self
            .access
            .lock()
            .map_err(|_| invalid("recovery lock failed"))?;
        self.load_inner()
    }

    pub(crate) fn save(&self, records: &[Draft]) -> io::Result<()> {
        let _guard = self
            .access
            .lock()
            .map_err(|_| invalid("recovery lock failed"))?;
        // Never replace an unreadable, corrupt, or newer-schema checkpoint.
        self.load_inner()?;
        let snapshot = Snapshot {
            version: VERSION,
            records: WorkRecords(records),
        };
        let mut buffer = BoundedBuffer(Vec::new());
        serde_json::to_writer(&mut buffer, &snapshot)
            .map_err(|_| invalid("recovery serialization failed or exceeded limit"))?;

        let temporary = self.directory.join(TEMP_NAME);
        // A temporary file is never a committed checkpoint. Interrupted writes
        // may leave partial JSON here; only a private regular file may be removed.
        if let Some(metadata) = entry(&temporary)? {
            check_file(&temporary, &metadata)?;
            fs::remove_file(&temporary)?;
        }
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        private_creation(&mut options)?;
        let mut file = options.open(&temporary)?;
        let result = (|| {
            file.write_all(&buffer.0)?;
            file.sync_all()?;
            self.check_directory()?;
            // The private directory has one store owner; callers must not run
            // independent store instances against it concurrently.
            fs::rename(&temporary, self.directory.join(FILE_NAME))?;
            self.directory_handle.sync_all()
        })();
        if result.is_err() {
            // After rename this is absent. A sync failure must still be reported:
            // the new checkpoint may be visible without being durable yet.
            let _ = fs::remove_file(&temporary);
        }
        result
    }

    fn check_directory(&self) -> io::Result<()> {
        check_directory(&self.directory)?;
        same_file(
            &fs::symlink_metadata(&self.directory)?,
            &self.directory_handle.metadata()?,
        )
    }

    fn load_inner(&self) -> io::Result<Vec<Draft>> {
        self.check_directory()?;
        let path = self.directory.join(FILE_NAME);
        let Some(metadata) = entry(&path)? else {
            return Ok(Vec::new());
        };
        check_file(&path, &metadata)?;
        let file = open_read(&path)?;
        same_file(&metadata, &file.metadata()?)?;
        let mut bytes = Vec::new();
        file.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes)?;
        if bytes.len() > MAX_BYTES {
            return Err(invalid("recovery file exceeded limit"));
        }
        let stored: Stored =
            serde_json::from_slice(&bytes).map_err(|_| invalid("invalid recovery file"))?;
        if stored.version != VERSION {
            return Err(invalid("unsupported recovery version"));
        }
        Ok(stored.records)
    }
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn entry(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn check_directory(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || fs::canonicalize(path)?.as_os_str() != path.as_os_str() {
        return Err(invalid("recovery directory must be canonical"));
    }
    check_private(&metadata)
}

fn check_file(path: &Path, metadata: &Metadata) -> io::Result<()> {
    if !metadata.is_file()
        || metadata.len() > MAX_BYTES as u64
        || fs::canonicalize(path)?.as_os_str() != path.as_os_str()
    {
        return Err(invalid("unsafe recovery file"));
    }
    check_private(metadata)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return Err(invalid("linked recovery file"));
        }
    }
    Ok(())
}

fn check_private(metadata: &Metadata) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o077 != 0 {
            return Err(invalid("recovery permissions must be private"));
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "private recovery requires Unix",
        ))
    }
}

fn same_file(before: &Metadata, after: &Metadata) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if before.dev() != after.dev() || before.ino() != after.ino() {
            return Err(invalid("recovery entry changed"));
        }
    }
    check_private(after)
}

fn private_creation(options: &mut OpenOptions) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = options;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "private recovery requires Unix",
        ))
    }
}

fn open_read(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    // std has no portable no-follow option. These flags also avoid blocking if
    // a regular file is replaced with a FIFO between metadata and open.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        #[cfg(target_os = "linux")]
        options.custom_flags(0x20000 | 0x800); // O_NOFOLLOW | O_NONBLOCK
        #[cfg(target_os = "macos")]
        options.custom_flags(0x100 | 0x4); // O_NOFOLLOW | O_NONBLOCK
        options.open(path)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = path;
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "unsupported recovery platform",
        ))
    }
}

struct BoundedBuffer(Vec<u8>);

impl Write for BoundedBuffer {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_BYTES - self.0.len() {
            return Err(invalid("recovery file exceeded limit"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use super::*;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt, symlink};
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let parent = fs::canonicalize(std::env::temp_dir()).unwrap();
            loop {
                let path = parent.join(format!(
                    "tau-recovery-test-{}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
                match fs::DirBuilder::new().mode(0o700).create(&path) {
                    Ok(()) => return Self(path),
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(_) => panic!("cannot create synthetic test directory"),
                }
            }
        }

        fn put(&self, name: &str, bytes: &[u8]) {
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            private_creation(&mut options).unwrap();
            options
                .open(self.0.join(name))
                .unwrap()
                .write_all(bytes)
                .unwrap();
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn draft() -> Draft {
        Draft {
            owner: "synthetic-owner".into(),
            project: "synthetic-project".into(),
            session: "synthetic-session".into(),
            path: String::new(),
            phantom: true,
            active: true,
            draft: "synthetic draft\nsecond line".into(),
            failed: vec!["synthetic rejected".into()],
            uncertain: vec!["synthetic unconfirmed".into()],
        }
    }

    #[test]
    fn round_trip_filters_empty_records_and_preserves_work() {
        let directory = TestDirectory::new();
        let store = RecoveryFile::open(&directory.0).unwrap();
        assert!(store.load().unwrap().is_empty());
        let failed = Draft {
            failed: vec!["synthetic".into()],
            ..Draft::default()
        };
        let uncertain = Draft {
            uncertain: vec!["synthetic".into()],
            ..Draft::default()
        };
        let expected = vec![draft(), failed, uncertain];
        let mut records = expected.clone();
        records.push(Draft {
            active: true,
            ..Draft::default()
        });
        store.save(&records).unwrap();
        assert_eq!(store.load().unwrap(), expected);
        assert_eq!(
            RecoveryFile::open(&directory.0).unwrap().load().unwrap(),
            expected
        );
        assert_eq!(
            fs::metadata(directory.0.join(FILE_NAME))
                .unwrap()
                .permissions()
                .mode()
                & 0o077,
            0
        );
        store.save(&[]).unwrap();
        assert!(store.load().unwrap().is_empty());
    }

    #[test]
    fn corrupt_and_unknown_schema_are_never_overwritten() {
        for bytes in [
            b"{".as_slice(),
            br#"{"version":2,"records":[]}"#,
            br#"{"version":1,"records":[],"extra":true}"#,
            br#"{"version":1,"records":[{}]}"#,
        ] {
            let directory = TestDirectory::new();
            let store = RecoveryFile::open(&directory.0).unwrap();
            directory.put(FILE_NAME, bytes);
            assert!(store.load().is_err());
            assert!(store.save(&[draft()]).is_err());
            assert!(RecoveryFile::open(&directory.0).is_err());
            assert_eq!(fs::read(directory.0.join(FILE_NAME)).unwrap(), bytes);
        }
    }

    #[test]
    fn oversized_reads_and_writes_preserve_checkpoint() {
        let directory = TestDirectory::new();
        let store = RecoveryFile::open(&directory.0).unwrap();
        store.save(&[draft()]).unwrap();
        let before = fs::read(directory.0.join(FILE_NAME)).unwrap();
        let huge = Draft {
            draft: "x".repeat(MAX_BYTES),
            ..Draft::default()
        };
        assert!(store.save(&[huge]).is_err());
        assert_eq!(fs::read(directory.0.join(FILE_NAME)).unwrap(), before);
        OpenOptions::new()
            .write(true)
            .open(directory.0.join(FILE_NAME))
            .unwrap()
            .set_len(MAX_BYTES as u64 + 1)
            .unwrap();
        assert!(store.load().is_err());
        assert!(store.save(&[]).is_err());
    }

    #[test]
    fn abandoned_temporary_file_is_not_replayed() {
        let directory = TestDirectory::new();
        directory.put(TEMP_NAME, b"partial synthetic write");
        let store = RecoveryFile::open(&directory.0).unwrap();
        assert!(store.load().unwrap().is_empty());
        store.save(&[draft()]).unwrap();
        directory.put(TEMP_NAME, b"another partial synthetic write");
        assert_eq!(store.load().unwrap(), vec![draft()]);
        store.save(&[]).unwrap();
        assert!(!directory.0.join(TEMP_NAME).exists());
    }

    #[test]
    fn rejects_links_and_noncanonical_directories() {
        let directory = TestDirectory::new();
        let store = RecoveryFile::open(&directory.0).unwrap();
        directory.put("target", br#"{"version":1,"records":[]}"#);
        symlink(directory.0.join("target"), directory.0.join(FILE_NAME)).unwrap();
        assert!(store.load().is_err());
        assert!(store.save(&[]).is_err());
        fs::remove_file(directory.0.join(FILE_NAME)).unwrap();
        fs::hard_link(directory.0.join("target"), directory.0.join(FILE_NAME)).unwrap();
        assert!(store.load().is_err());
        fs::remove_file(directory.0.join(FILE_NAME)).unwrap();
        symlink(directory.0.join("target"), directory.0.join(TEMP_NAME)).unwrap();
        assert!(store.save(&[]).is_err());
        assert_eq!(
            fs::read(directory.0.join("target")).unwrap(),
            br#"{"version":1,"records":[]}"#
        );
        symlink(&directory.0, directory.0.join("alias")).unwrap();
        assert!(RecoveryFile::open(&directory.0.join("alias")).is_err());
        assert!(RecoveryFile::open(&directory.0.join(".")).is_err());
    }

    #[test]
    fn rejects_public_permissions_and_replaced_directory() {
        let directory = TestDirectory::new();
        let store = RecoveryFile::open(&directory.0).unwrap();
        store.save(&[draft()]).unwrap();
        fs::set_permissions(
            directory.0.join(FILE_NAME),
            fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        assert!(store.load().is_err());
        assert!(store.save(&[]).is_err());
        fs::set_permissions(&directory.0, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(RecoveryFile::open(&directory.0).is_err());
        assert!(store.load().is_err());
        fs::set_permissions(&directory.0, fs::Permissions::from_mode(0o700)).unwrap();
        // Swap the pathname while retaining the original directory handle.
        let original = directory.0.with_extension("original");
        fs::rename(&directory.0, &original).unwrap();
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&directory.0)
            .unwrap();
        assert!(store.load().is_err());
        assert!(store.save(&[]).is_err());
        fs::remove_dir_all(&original).unwrap();
    }
}
