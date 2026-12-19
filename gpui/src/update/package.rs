use std::{
    collections::HashSet,
    fs::{self, File},
    io::{Read, Seek, Write},
    path::{Component, Path, PathBuf},
    process::Command,
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use minisign_verify::{PublicKey, Signature};
use reqwest::blocking::Client;
use semver::Version;
use serde::Deserialize;
use sha2::{Digest, Sha256};

#[cfg(test)]
mod tests;

const FEED: &str = "https://github.com/Destiner/tau/releases/latest/download/latest.json";
const PIN: &str = include_str!("../../../scripts/updater-public-key.sha256");
const MAX_DOWNLOAD: u64 = 256 * 1024 * 1024;

#[derive(Deserialize)]
struct Manifest {
    version: String,
    platforms: Platforms,
}

#[derive(Deserialize)]
struct Platforms {
    #[serde(rename = "darwin-aarch64")]
    mac: Asset,
}

#[derive(Deserialize)]
struct Asset {
    url: String,
    signature: String,
}

fn newer(bytes: &[u8], current: &str) -> Result<Option<(String, Asset)>> {
    let manifest: Manifest = serde_json::from_slice(bytes)?;
    let v = Version::parse(&manifest.version)?;
    ensure!(v.pre.is_empty() && v.build.is_empty());
    if v <= Version::parse(current)? {
        return Ok(None);
    }
    let asset = manifest.platforms.mac;
    ensure!(
        asset.url
            == format!(
                "https://github.com/Destiner/tau/releases/download/v{v}/tau-{v}-darwin-aarch64.tar.gz"
            )
    );
    Ok(Some((manifest.version, asset)))
}

fn public_key(encoded: &str, pin: &str) -> Result<PublicKey> {
    let raw = STANDARD.decode(encoded.trim())?;
    ensure!(format!("{:x}", Sha256::digest(&raw)) == pin.trim());
    Ok(PublicKey::decode(std::str::from_utf8(&raw)?)?)
}

fn verify(bytes: &[u8], signature: &str, key: &PublicKey) -> Result<()> {
    let raw = STANDARD.decode(signature)?;
    let signature = Signature::decode(std::str::from_utf8(&raw)?)?;
    Ok(key.verify(bytes, &signature, false)?)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Progress {
    Downloading(Option<u8>),
    Verifying,
}

fn read_download(
    reader: impl Read,
    size: Option<u64>,
    limit: u64,
    mut progress: impl FnMut(Progress),
) -> Result<Vec<u8>> {
    ensure!(size.unwrap_or(0) <= limit);
    let size = size.filter(|&size| size > 0);
    let mut last = size.map(|_| 0);
    progress(Progress::Downloading(last));
    let mut reader = reader.take(limit + 1);
    let mut data = Vec::new();
    let mut chunk = [0; 16 * 1024];
    loop {
        let count = match reader.read(&mut chunk) {
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        if count == 0 {
            break;
        }
        data.extend_from_slice(&chunk[..count]);
        ensure!(data.len() as u64 <= limit);
        if let Some(size) = size {
            let percent = ((data.len() as u128 * 100 / u128::from(size)).min(100)) as u8;
            if last != Some(percent) {
                last = Some(percent);
                progress(Progress::Downloading(last));
            }
        }
    }
    ensure!(!data.is_empty());
    Ok(data)
}

fn fetch(
    client: &Client,
    url: &str,
    limit: u64,
    seconds: u64,
    progress: impl FnMut(Progress),
) -> Result<Vec<u8>> {
    let response = client
        .get(url)
        .timeout(Duration::from_secs(seconds))
        .send()?
        .error_for_status()?;
    let size = response.content_length();
    read_download(response, size, limit, progress)
}

pub(super) fn installed() -> Option<PathBuf> {
    if !cfg!(all(
        target_os = "macos",
        target_arch = "aarch64",
        not(any(feature = "preview", feature = "smoke"))
    )) {
        return None;
    }
    let exe = std::env::current_exe().ok()?.canonicalize().ok()?;
    let app = exe.ancestors().nth(3)?;
    let parent = app.parent()?;
    // Mounted images, translocated copies, CI probes and local builds must not update.
    if parent != Path::new("/Applications")
        && !std::env::var_os("HOME")
            .is_some_and(|home| parent == Path::new(&home).join("Applications"))
    {
        return None;
    }
    (exe == app.join("Contents/MacOS/tau")
        && app.extension()? == "app"
        && app.join("Contents/Resources/updater.pub").is_file())
    .then(|| app.to_owned())
}

pub(crate) struct Ready {
    pub version: String,
    app: PathBuf,
    archive: File,
    signature: String,
    key: PublicKey,
}

pub(super) fn check(app: PathBuf, mut progress: impl FnMut(Progress)) -> Result<Option<Ready>> {
    let key = public_key(
        &fs::read_to_string(app.join("Contents/Resources/updater.pub"))?,
        PIN,
    )?;
    let client = Client::builder()
        .https_only(true)
        .user_agent(concat!("Tau/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            let host = attempt.url().host_str().unwrap_or_default();
            if attempt.previous().len() < 8
                && (host == "github.com" || host.ends_with(".githubusercontent.com"))
            {
                attempt.follow()
            } else {
                attempt.error("Unexpected update redirect")
            }
        }))
        .build()?;
    let Some((version, asset)) = newer(
        &fetch(&client, FEED, 64 * 1024, 20, |_| {})?,
        env!("CARGO_PKG_VERSION"),
    )?
    else {
        return Ok(None);
    };
    let data = fetch(&client, &asset.url, MAX_DOWNLOAD, 600, &mut progress)?;
    progress(Progress::Verifying);
    verify(&data, &asset.signature, &key)?;
    // A valid signature alone does not bind the version advertised by the feed.
    // Reject a replay or damaged bundle before offering to interrupt a session.
    let probe = tempfile::tempdir()?;
    validate_bundle(&unpack(&data, probe.path())?, &version, &app)?;
    // An unnamed file avoids retaining the archive in memory or leaving it on disk after quit.
    let mut archive = tempfile::tempfile()?;
    archive.write_all(&data)?;
    Ok(Some(Ready {
        version,
        app,
        archive,
        signature: asset.signature,
        key,
    }))
}

fn unpack(data: &[u8], dir: &Path) -> Result<PathBuf> {
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(data));
    let mut paths = HashSet::new();
    let mut remaining = 768 * 1024 * 1024u64;
    for entry in archive.entries()? {
        let mut entry = entry?;
        let kind = entry.header().entry_type();
        let path = entry.path()?.into_owned();
        ensure!(kind.is_file() || kind.is_dir());
        ensure!(
            path.starts_with("Tau.app")
                && path.components().all(|p| matches!(p, Component::Normal(_)))
        );
        ensure!(paths.len() < 1024 && paths.insert(path));
        remaining = remaining
            .checked_sub(entry.size())
            .context("Oversized update")?;
        ensure!(entry.unpack_in(dir)?);
    }
    let app = dir.join("Tau.app");
    for file in [
        "MacOS/tau",
        "MacOS/bun",
        "Resources/host.js",
        "Resources/render-worker.js",
        "Resources/updater.pub",
        "Info.plist",
    ] {
        ensure!(app.join("Contents").join(file).is_file());
    }
    Ok(app)
}

fn validate_bundle(app: &Path, version: &str, current: &Path) -> Result<()> {
    public_key(
        &fs::read_to_string(app.join("Contents/Resources/updater.pub"))?,
        PIN,
    )?;
    ensure!(app.join("Contents/CodeResources").is_file());
    let plist = app.join("Contents/Info.plist");
    for (key, expected) in [
        ("CFBundleIdentifier", "com.destiner.tau"),
        ("CFBundleExecutable", "tau"),
        ("CFBundleShortVersionString", version),
        ("CFBundleVersion", version),
    ] {
        let result = Command::new("/usr/bin/plutil")
            .args(["-extract", key, "raw"])
            .arg(&plist)
            .output()?;
        ensure!(result.status.success() && std::str::from_utf8(&result.stdout)?.trim() == expected);
    }
    let signature = Command::new("/usr/bin/codesign")
        .args(["-d", "--verbose=4"])
        .arg(current)
        .output()?;
    ensure!(signature.status.success());
    let details = std::str::from_utf8(&signature.stderr)?;
    let team = details
        .lines()
        .find_map(|line| line.strip_prefix("TeamIdentifier="))
        .context("Missing Developer ID")?;
    ensure!(
        team.len() == 10
            && team
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    );
    let requirement = format!(
        "=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"{team}\" and identifier \"com.destiner.tau\""
    );
    // Bun is a separate vendor-signed executable. Verify it deeply without applying Tau's identity to it.
    ensure!(
        Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict"])
            .arg(app)
            .output()?
            .status
            .success()
    );
    ensure!(
        Command::new("/usr/bin/codesign")
            .args(["--verify", "--strict", "--test-requirement", &requirement])
            .arg(app)
            .output()?
            .status
            .success()
    );
    ensure!(
        Command::new("/usr/sbin/spctl")
            .args(["--assess", "--type", "execute"])
            .arg(app)
            .output()?
            .status
            .success()
    );
    Ok(())
}

#[cfg(target_os = "macos")]
fn swap(installed: &Path, staged: &Path) -> std::io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let from = CString::new(installed.as_os_str().as_bytes())?;
    let to = CString::new(staged.as_os_str().as_bytes())?;
    // Both bundles are on the same volume. A failed exchange never removes the installed app.
    let result = unsafe {
        libc::renameatx_np(
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            libc::RENAME_SWAP,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(target_os = "macos"))]
fn swap(_: &Path, _: &Path) -> std::io::Result<()> {
    Err(std::io::ErrorKind::Unsupported.into())
}

impl Ready {
    pub fn install(mut self) -> Result<()> {
        ensure!(installed().as_ref() == Some(&self.app));
        self.archive.rewind()?;
        let mut data = Vec::new();
        self.archive.take(MAX_DOWNLOAD + 1).read_to_end(&mut data)?;
        verify(&data, &self.signature, &self.key)?;
        let stage = tempfile::Builder::new()
            .prefix(".tau-update-")
            .tempdir_in(self.app.parent().context("Missing parent")?)?;
        let staged = unpack(&data, stage.path())?;
        validate_bundle(&staged, &self.version, &self.app)?;
        let version = Command::new("/usr/bin/plutil")
            .args(["-extract", "CFBundleShortVersionString", "raw"])
            .arg(self.app.join("Contents/Info.plist"))
            .output()?;
        ensure!(
            version.status.success()
                && std::str::from_utf8(&version.stdout)?.trim() == env!("CARGO_PKG_VERSION")
        );
        ensure!(installed().as_ref() == Some(&self.app));
        swap(&self.app, &staged)?;
        // Wait for the old instance to exit so the new app's shared-writer guard doesn't reject it.
        const RELAUNCH: &str = r#"while kill -0 "$1" 2>/dev/null; do /bin/sleep 0.2; done; exec /usr/bin/open -n "$2""#;
        let launch = Command::new("/bin/sh")
            .env_clear()
            .args(["-c", RELAUNCH, "tau-restart"])
            .arg(std::process::id().to_string())
            .arg(&self.app)
            .spawn();
        if let Err(error) = launch {
            swap(&self.app, &staged)?;
            return Err(error.into());
        }
        Ok(())
    }
}
