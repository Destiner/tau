use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const DEFAULT: f32 = 260.0;
const MIN: f32 = 200.0;
const MAX: f32 = 480.0;
const MAX_BYTES: u64 = 32;
const FILE_NAME: &str = "gpui-sidebar-width";
const TEMP_NAME: &str = "gpui-sidebar-width.tmp";
static ACCESS: Mutex<()> = Mutex::new(());

pub(super) fn load() -> f32 {
    let Ok(_guard) = ACCESS.lock() else {
        return DEFAULT;
    };
    directory()
        .and_then(|path| read_width(&path).ok().flatten())
        .unwrap_or(DEFAULT)
}

pub(super) fn save(width: f32) {
    let Ok(_guard) = ACCESS.lock() else { return };
    if let Some(path) = directory() {
        let _ = write_width(&path, width);
    }
}

fn normalize(width: f32) -> Option<f32> {
    width.is_finite().then(|| width.clamp(MIN, MAX).round())
}

fn directory() -> Option<PathBuf> {
    // Activation precedes Tau::new and holds the profile lease even before the
    // host's Runtime exists. Inherited test variables must not redirect it.
    #[cfg(feature = "candidate")]
    if let Some(candidate) = tau_lib::Candidate::current() {
        return directory_in_root(candidate.root());
    }
    directory_from_env()
}

fn directory_from_env() -> Option<PathBuf> {
    if std::env::var("TAU_GPUI_RUNTIME").ok().as_deref() != Some("isolated") {
        return None;
    }
    let root = PathBuf::from(std::env::var_os("TAU_GPUI_TEST_ROOT")?);
    if !root.is_absolute()
        || !root
            .file_name()?
            .to_string_lossy()
            .starts_with("tau-gpui-real-pi-")
        || std::env::var("PI_OFFLINE").ok().as_deref() != Some("1")
    {
        return None;
    }
    directory_in_root(&root)
}

fn directory_in_root(root: &Path) -> Option<PathBuf> {
    let root_meta = check_directory(root).ok()?;
    let workspace = root.join("workspace");
    // The workspace itself is created by the runtime; its data directory is private.
    let workspace_meta = fs::symlink_metadata(&workspace).ok()?;
    if !workspace_meta.is_dir()
        || fs::canonicalize(&workspace).ok()?.as_os_str() != workspace.as_os_str()
    {
        return None;
    }
    let directory = workspace.join("tau");
    let data_meta = check_directory(&directory).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if root_meta.uid() != data_meta.uid() || root_meta.uid() != workspace_meta.uid() {
            return None;
        }
    }
    Some(directory)
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "unsafe sidebar storage")
}

fn check_directory(path: &Path) -> io::Result<Metadata> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir()
        || !path.is_absolute()
        || fs::canonicalize(path)?.as_os_str() != path.as_os_str()
    {
        return Err(invalid());
    }
    check_private(&meta)?;
    Ok(meta)
}

fn check_private(meta: &Metadata) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            return Err(invalid());
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        Err(invalid())
    }
}

fn entry(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn check_file(meta: &Metadata) -> io::Result<()> {
    if !meta.is_file() || meta.len() > MAX_BYTES {
        return Err(invalid());
    }
    check_private(meta)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(invalid());
        }
    }
    Ok(())
}

fn same_file(a: &Metadata, b: &Metadata) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if a.dev() != b.dev() || a.ino() != b.ino() {
            return Err(invalid());
        }
    }
    check_private(b)
}

fn open_read(path: &Path) -> io::Result<File> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(target_os = "linux")]
        options.custom_flags(0x20000 | 0x800);
        #[cfg(target_os = "macos")]
        options.custom_flags(0x100 | 0x4);
        options.open(path)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = path;
        Err(invalid())
    }
}

fn read_width(directory: &Path) -> io::Result<Option<f32>> {
    check_directory(directory)?;
    let path = directory.join(FILE_NAME);
    let Some(meta) = entry(&path)? else {
        return Ok(None);
    };
    check_file(&meta)?;
    let file = open_read(&path)?;
    let opened = file.metadata()?;
    same_file(&meta, &opened)?;
    check_file(&opened)?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(invalid());
    }
    let value = std::str::from_utf8(&bytes)
        .map_err(|_| invalid())?
        .trim()
        .parse::<f32>()
        .map_err(|_| invalid())?;
    Ok(Some(normalize(value).ok_or_else(invalid)?))
}

fn write_width(directory: &Path, width: f32) -> io::Result<()> {
    let width = normalize(width).ok_or_else(invalid)?;
    let dir_meta = check_directory(directory)?;
    let dir_handle = open_read(directory)?;
    same_file(&dir_meta, &dir_handle.metadata()?)?;
    let target = directory.join(FILE_NAME);
    if let Some(meta) = entry(&target)? {
        check_file(&meta)?;
    }
    let temporary = directory.join(TEMP_NAME);
    if let Some(meta) = entry(&temporary)? {
        check_file(&meta)?;
        fs::remove_file(&temporary)?;
    }
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    let result = (|| {
        writeln!(file, "{width:.0}")?;
        file.sync_all()?;
        same_file(&dir_meta, &check_directory(directory)?)?;
        if let Some(meta) = entry(&target)? {
            check_file(&meta)?;
        }
        fs::rename(&temporary, &target)?;
        dir_handle.sync_all()
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use super::*;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt, symlink};
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Directory(PathBuf);
    impl Directory {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let parent = fs::canonicalize(std::env::temp_dir()).unwrap();
            loop {
                let path = parent.join(format!(
                    "tau-width-test-{}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
                match fs::DirBuilder::new().mode(0o700).create(&path) {
                    Ok(()) => return Self(path),
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(_) => panic!("test directory creation failed"),
                }
            }
        }
        fn put(&self, name: &str, bytes: &[u8]) {
            use std::os::unix::fs::OpenOptionsExt;
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(self.0.join(name))
                .unwrap()
                .write_all(bytes)
                .unwrap();
        }
    }
    impl Drop for Directory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn dedicated_root_uses_private_workspace_storage() {
        let d = Directory::new();
        let workspace = d.0.join("workspace");
        fs::DirBuilder::new()
            .mode(0o755)
            .create(&workspace)
            .unwrap();
        let data = workspace.join("tau");
        fs::DirBuilder::new().mode(0o700).create(&data).unwrap();
        assert_eq!(directory_in_root(&d.0), Some(data.clone()));
        write_width(&data, 320.0).unwrap();
        assert_eq!(read_width(&data).unwrap(), Some(320.0));
        fs::set_permissions(&data, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(directory_in_root(&d.0), None);
    }

    #[test]
    fn dedicated_root_rejects_redirected_workspace() {
        let d = Directory::new();
        let other = Directory::new();
        symlink(&other.0, d.0.join("workspace")).unwrap();
        assert_eq!(directory_in_root(&d.0), None);
    }

    #[test]
    fn round_trip_and_bounds() {
        let d = Directory::new();
        assert_eq!(read_width(&d.0).unwrap(), None);
        for (input, expected) in [(260.6, 261.0), (-1.0, 200.0), (999.0, 480.0)] {
            write_width(&d.0, input).unwrap();
            assert_eq!(read_width(&d.0).unwrap(), Some(expected));
        }
        assert!(write_width(&d.0, f32::NAN).is_err());
        assert_eq!(read_width(&d.0).unwrap(), Some(480.0));
        assert_eq!(
            fs::metadata(d.0.join(FILE_NAME))
                .unwrap()
                .permissions()
                .mode()
                & 0o077,
            0
        );
    }

    #[test]
    fn invalid_and_oversized_reads_are_rejected() {
        for value in [
            "NaN",
            "inf",
            "not a number",
            "123456789012345678901234567890123",
        ] {
            let d = Directory::new();
            d.put(FILE_NAME, value.as_bytes());
            assert!(read_width(&d.0).is_err());
        }
    }

    #[test]
    fn rejects_links_public_files_and_directories() {
        let d = Directory::new();
        d.put("other", b"300");
        symlink(d.0.join("other"), d.0.join(FILE_NAME)).unwrap();
        assert!(read_width(&d.0).is_err());
        assert!(write_width(&d.0, 300.0).is_err());
        fs::remove_file(d.0.join(FILE_NAME)).unwrap();
        fs::hard_link(d.0.join("other"), d.0.join(FILE_NAME)).unwrap();
        assert!(read_width(&d.0).is_err());
        assert!(write_width(&d.0, 300.0).is_err());
        fs::remove_file(d.0.join(FILE_NAME)).unwrap();
        symlink(d.0.join("other"), d.0.join(TEMP_NAME)).unwrap();
        assert!(write_width(&d.0, 300.0).is_err());
        fs::remove_file(d.0.join(TEMP_NAME)).unwrap();
        d.put(FILE_NAME, b"300");
        fs::set_permissions(d.0.join(FILE_NAME), fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_width(&d.0).is_err());
        assert!(write_width(&d.0, 300.0).is_err());
        fs::set_permissions(&d.0, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(read_width(&d.0).is_err());
    }
}
