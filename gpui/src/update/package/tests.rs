use super::*;

struct Chunks<'a> {
    bytes: &'a [u8],
    chunk: usize,
}

impl Read for Chunks<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let count = buffer.len().min(self.chunk).min(self.bytes.len());
        buffer[..count].copy_from_slice(&self.bytes[..count]);
        self.bytes = &self.bytes[count..];
        Ok(count)
    }
}

#[test]
fn download_progress_tracks_chunks_without_duplicate_percentages() {
    let bytes = vec![7; 1000];
    let mut events = Vec::new();
    let data = read_download(
        Chunks {
            bytes: &bytes,
            chunk: 1,
        },
        Some(1000),
        1000,
        |event| events.push(event),
    )
    .unwrap();
    assert_eq!(data, bytes);
    assert_eq!(
        events,
        (0..=100)
            .map(|p| Progress::Downloading(Some(p)))
            .collect::<Vec<_>>()
    );

    let mut events = Vec::new();
    read_download(
        Chunks {
            bytes: &bytes,
            chunk: 300,
        },
        Some(500),
        1000,
        |event| events.push(event),
    )
    .unwrap();
    assert_eq!(events, [0, 60, 100].map(|p| Progress::Downloading(Some(p))));
}

#[test]
fn unknown_or_zero_download_size_stays_indeterminate() {
    for size in [None, Some(0)] {
        let mut events = Vec::new();
        assert_eq!(
            read_download(
                Chunks {
                    bytes: b"abc",
                    chunk: 1
                },
                size,
                3,
                |event| events.push(event),
            )
            .unwrap(),
            b"abc"
        );
        assert_eq!(events, [Progress::Downloading(None)]);
    }
}

#[test]
fn download_limits_reject_empty_declared_and_streamed_oversize_bodies() {
    let mut events = Vec::new();
    let mut reader = std::io::Cursor::new(b"abcdef");
    assert!(read_download(&mut reader, Some(6), 3, |event| events.push(event)).is_err());
    assert_eq!(reader.position(), 0);
    assert!(events.is_empty());

    for size in [None, Some(0), Some(3)] {
        let mut reader = std::io::Cursor::new(b"abcdef");
        assert!(read_download(&mut reader, size, 3, |_| {}).is_err());
        assert_eq!(reader.position(), 4);
        assert!(read_download(std::io::empty(), size, 3, |_| {}).is_err());
    }
    for chunk in [1, 2, 4] {
        assert!(
            read_download(
                Chunks {
                    bytes: b"abcd",
                    chunk
                },
                None,
                3,
                |_| {}
            )
            .is_err()
        );
        assert_eq!(
            read_download(
                Chunks {
                    bytes: b"abc",
                    chunk
                },
                Some(3),
                3,
                |_| {}
            )
            .unwrap(),
            b"abc"
        );
    }
}

fn manifest(version: &str) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "version":version,
        "platforms":{"darwin-aarch64":{
            "url": format!("https://github.com/Destiner/tau/releases/download/v{version}/tau-{version}-darwin-aarch64.tar.gz"),
            "signature":"unused"
        }}
    })).unwrap()
}

#[test]
fn only_newer_stable_versions_from_the_immutable_release_are_eligible() {
    assert!(newer(&manifest("0.10.0"), "0.9.0").unwrap().is_some());
    for old in ["0.9.0", "0.8.9"] {
        assert!(newer(&manifest(old), "0.9.0").unwrap().is_none());
    }
    for bad in ["1.0.0-rc.1", "1.0.0+abc", "../1.0.0"] {
        assert!(newer(&manifest(bad), "0.9.0").is_err());
    }
    let valid = String::from_utf8(manifest("0.10.0")).unwrap();
    for bad in [
        valid.replace("Destiner/tau", "other/tau"),
        valid.replace("v0.10.0/", "v0.9.0/"),
        valid.replace("darwin-aarch64", "darwin-x86_64"),
    ] {
        assert!(newer(bad.as_bytes(), "0.9.0").is_err());
    }
}

#[test]
fn archive_rejects_links_extra_roots_and_duplicate_paths_before_install() {
    for (path, kind) in [
        ("Tau.app/link", tar::EntryType::Symlink),
        ("Other.app/data", tar::EntryType::Regular),
        ("Tau.app/data", tar::EntryType::Regular),
    ] {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        for file in [
            "MacOS/tau",
            "MacOS/bun",
            "Resources/host.js",
            "Resources/render-worker.js",
            "Resources/updater.pub",
            "Info.plist",
        ] {
            let mut header = tar::Header::new_gnu();
            header.set_size(1);
            header.set_mode(0o644);
            builder
                .append_data(&mut header, format!("Tau.app/Contents/{file}"), &b"x"[..])
                .unwrap();
        }
        for (name, ty) in [("Tau.app/data", tar::EntryType::Regular), (path, kind)] {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(ty);
            header.set_size(0);
            header.set_mode(0o644);
            if ty.is_symlink() {
                header.set_link_name("data").unwrap();
            }
            builder
                .append_data(&mut header, name, std::io::empty())
                .unwrap();
        }
        let data = builder.into_inner().unwrap().finish().unwrap();
        let stage = tempfile::tempdir().unwrap();
        assert!(unpack(&data, stage.path()).is_err());
    }
}

#[test]
fn only_installed_apps_without_a_pending_update_can_check() {
    use crate::update::{Status, Updates};
    let mut updates = Updates::default();
    assert!(!updates.can_check());
    updates.app = Some("/Applications/Tau.app".into());
    assert!(updates.can_check());
    updates.status = Status::Checking;
    assert!(!updates.can_check());
    for progress in [
        Progress::Downloading(None),
        Progress::Downloading(Some(42)),
        Progress::Verifying,
    ] {
        updates.status = Status::Progress(progress);
        assert!(!updates.can_check());
        assert!(!updates.menu().unwrap().1);
    }
    updates.status = Status::Current;
    assert!(updates.can_check());
    updates.status = Status::Failed;
    assert!(updates.can_check());
}

#[test]
fn cancelled_restart_and_host_disconnect_never_consume_a_pending_update() {
    use crate::update::{Status, Updates};
    let mut record = [0u8; 42];
    record[..2].copy_from_slice(b"Ed");
    let mut updates = Updates {
        app: Some("/Applications/Tau.app".into()),
        status: Status::Ready(Box::new(Ready {
            version: "1.2.3".into(),
            app: PathBuf::new(),
            archive: tempfile::tempfile().unwrap(),
            signature: String::new(),
            key: PublicKey::from_base64(&STANDARD.encode(record)).unwrap(),
        })),
        ..Updates::default()
    };
    assert!(!updates.can_check());
    assert!(updates.take_restart(true).is_none());
    updates.restart = true;
    assert!(updates.take_restart(false).is_none());
    assert_eq!(updates.menu(), Some(("Restart to Update…", true)));
    assert!(updates.take_restart(true).is_none());
    updates.restart = true;
    assert_eq!(updates.take_restart(true).unwrap().version, "1.2.3");
    assert!(updates.take_restart(true).is_none());
}

// Apple Silicon CI supplies the production-layout rehearsal app signed with a disposable key.
#[test]
fn rehearsal_upgrades_both_the_legacy_and_native_layouts() -> Result<()> {
    let Some(directory) = std::env::var_os("TAU_UPDATE_FIXTURE").map(PathBuf::from) else {
        return Ok(());
    };
    let key = fs::read_to_string(directory.join("test.pub"))?;
    let pin = format!("{:x}", Sha256::digest(STANDARD.decode(key.trim())?));
    assert!(public_key(&key, PIN).is_err());
    let public = public_key(&key, &pin)?;
    let manifest = fs::read(directory.join("latest.json"))?;
    let (version, asset) = newer(&manifest, "0.0.0")?.context("Missing newer candidate")?;
    assert_eq!(version, env!("CARGO_PKG_VERSION"));
    let mut data = fs::read(directory.join(format!("tau-{version}-darwin-aarch64.tar.gz")))?;
    verify(&data, &asset.signature, &public)?;
    let old = tempfile::tempdir()?;
    tar::Archive::new(flate2::read::GzDecoder::new(&data[..])).unpack(old.path())?;
    assert_eq!(fs::read_dir(old.path())?.count(), 1);
    let target = tempfile::tempdir()?;
    let app = unpack(&data, target.path())?;
    for file in [
        "MacOS/tau",
        "MacOS/bun",
        "Resources/updater.pub",
        "Resources/host.js",
        "Resources/render-worker.js",
    ] {
        assert_eq!(
            Sha256::digest(fs::read(app.join("Contents").join(file))?),
            Sha256::digest(fs::read(old.path().join("Tau.app/Contents").join(file))?)
        );
    }
    assert_eq!(
        fs::read_to_string(app.join("Contents/Resources/updater.pub"))?,
        key
    );
    #[cfg(target_os = "macos")]
    {
        let installed = old.path().join("Tau.app");
        fs::write(installed.join("old"), "previous build")?;
        swap(&installed, &app)?;
        assert!(app.join("old").exists());
        assert!(!installed.join("old").exists());
        assert!(
            Command::new("/usr/bin/codesign")
                .args(["--verify", "--deep", "--strict"])
                .arg(&installed)
                .status()?
                .success()
        );
        assert!(swap(&installed, &target.path().join("missing")).is_err());
        assert!(installed.join("Contents/MacOS/tau").is_file());
    }
    data[0] ^= 1;
    assert!(verify(&data, &asset.signature, &public).is_err());
    Ok(())
}
