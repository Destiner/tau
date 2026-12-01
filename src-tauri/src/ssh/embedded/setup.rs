#[cfg(target_os = "ios")]
use super::identity;
use super::{
    discover_host, parse_pin, run_command, Destination, Endpoint, Fingerprint, PrivateKey,
    HOST_KEY_ERROR,
};
#[cfg(target_os = "ios")]
use crate::profile;
use crate::ssh::{remote_directory_command, remote_home_directory_command};
use crate::{
    models::RemoteDirectoryListing,
    ssh::{parse_directory_listing_with_limits, DirectoryListingError, DirectoryListingLimits},
};
use serde::{Deserialize, Serialize};
#[cfg(target_os = "ios")]
use std::path::PathBuf;
use std::{collections::BTreeMap, fs::File, future::Future, io::Read, path::Path, sync::Arc};

const DIRECTORY_ERROR: &str = "ios_ssh_directory";
const DIRECTORY_SIZE_ERROR: &str = "ios_ssh_directory_size";
const SETUP_ERROR: &str = "ios_ssh_setup";
#[cfg(target_os = "ios")]
const IDENTITY_ERROR: &str = "ios_ssh_identity";
const MAX_SETUP_BYTES: u64 = 64 * 1024;
const MAX_DESTINATION_BYTES: usize = 1024;
const LISTING_LIMITS: DirectoryListingLimits = DirectoryListingLimits {
    entries: 512,
    expanded_bytes: 512 * 1024,
};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Setup {
    connection_string: String,
    host_fingerprint: String,
    working_directory: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSetup {
    #[serde(flatten)]
    latest: Setup,
    #[serde(default)]
    host_pins: BTreeMap<String, String>,
}

#[derive(Serialize)]
pub(crate) struct HostTrust {
    fingerprint: String,
    trusted: bool,
}

fn parse_destination(input: &str) -> Result<Destination, &'static str> {
    let input = input.trim();
    if input.len() > MAX_DESTINATION_BYTES {
        return Err("ios_ssh_destination");
    }
    let destination = Destination::parse(input)?;
    if destination.canonical_destination().len() > MAX_DESTINATION_BYTES {
        return Err("ios_ssh_destination");
    }
    Ok(destination)
}

#[cfg(target_os = "ios")]
pub(in crate::ssh) async fn host(connection_string: &str) -> Result<HostTrust, &'static str> {
    host_at(&setup_path()?, connection_string).await
}

async fn host_at(path: &Path, connection_string: &str) -> Result<HostTrust, &'static str> {
    let destination = parse_destination(connection_string)?;
    if let Some(setup) = read_setup_at(path)? {
        if let Some(pin) = setup.pin_for(&destination)? {
            return Ok(HostTrust {
                fingerprint: pin.to_string(),
                trusted: true,
            });
        }
    }
    Ok(HostTrust {
        fingerprint: discover_host(&destination).await?.to_string(),
        trusted: false,
    })
}

#[cfg(target_os = "ios")]
pub(in crate::ssh) async fn check(
    connection_string: &str,
    host_fingerprint: &str,
) -> Result<RemoteDirectoryListing, &'static str> {
    check_at(&setup_path()?, connection_string, host_fingerprint, async {
        Ok(Arc::new(provision_identity().await?))
    })
    .await
}

async fn check_at(
    path: &Path,
    connection_string: &str,
    host_fingerprint: &str,
    identity: impl Future<Output = Result<Arc<PrivateKey>, &'static str>>,
) -> Result<RemoteDirectoryListing, &'static str> {
    let destination = parse_destination(connection_string)?;
    let pin = parse_pin(host_fingerprint.trim())?;
    let host_id = destination.host_id();
    let host_fingerprint = pin.to_string();

    // Serialize check and save so competing probes cannot replace a newly trusted key.
    static CHECK_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = CHECK_LOCK.lock().await;
    let mut host_pins = read_setup_at(path)?.map_or_else(BTreeMap::new, |setup| setup.host_pins);
    if host_pins
        .get(&host_id)
        .is_some_and(|saved| *saved != host_fingerprint)
    {
        return Err(HOST_KEY_ERROR);
    }
    let endpoint = Endpoint { destination, pin };
    let listing = inspect_directory(&endpoint, identity.await?, None).await?;
    host_pins.insert(host_id, host_fingerprint.clone());
    StoredSetup {
        latest: Setup {
            connection_string: listing.connection_string.clone(),
            host_fingerprint,
            working_directory: listing.working_directory.clone(),
        },
        host_pins,
    }
    .save(path)?;
    Ok(listing)
}

impl StoredSetup {
    fn pin_for(&self, destination: &Destination) -> Result<Option<Fingerprint>, &'static str> {
        self.host_pins
            .get(&destination.host_id())
            .map(|saved| parse_pin(saved).map_err(|_| SETUP_ERROR))
            .transpose()
    }

    fn save(&self, path: &Path) -> Result<(), &'static str> {
        let bytes = serde_json::to_vec(self).map_err(|_| SETUP_ERROR)?;
        if bytes.len() as u64 > MAX_SETUP_BYTES {
            return Err(SETUP_ERROR);
        }
        let directory = path.parent().ok_or(SETUP_ERROR)?;
        let mut staging = tempfile::NamedTempFile::new_in(directory).map_err(|_| SETUP_ERROR)?;
        std::io::Write::write_all(&mut staging, &bytes).map_err(|_| SETUP_ERROR)?;
        staging.persist(path).map_err(|_| SETUP_ERROR)?;
        Ok(())
    }
}

fn validate_working_directory(value: &str) -> Result<(), &'static str> {
    if !value.starts_with('/') || value.contains('\0') || value.len() > 8192 {
        return Err(DIRECTORY_ERROR);
    }
    Ok(())
}

#[cfg(target_os = "ios")]
pub(crate) fn validate_remote_paths(cwd: &str, session: Option<&str>) -> Result<(), &'static str> {
    validate_working_directory(cwd)?;
    if let Some(path) = session {
        validate_working_directory(path)?;
    }
    Ok(())
}

fn listing(destination: &str, output: &[u8]) -> Result<RemoteDirectoryListing, &'static str> {
    let listing = parse_directory_listing_with_limits(destination, output, Some(LISTING_LIMITS))
        .map_err(|error| match error {
            DirectoryListingError::TooLarge => DIRECTORY_SIZE_ERROR,
            _ => DIRECTORY_ERROR,
        })?;
    validate_working_directory(&listing.working_directory)?;
    Ok(listing)
}

async fn inspect_directory(
    endpoint: &Endpoint,
    key: Arc<PrivateKey>,
    working_directory: Option<&str>,
) -> Result<RemoteDirectoryListing, &'static str> {
    let command = if let Some(path) = working_directory {
        validate_working_directory(path)?;
        remote_directory_command(Some(path))
    } else {
        remote_home_directory_command()
    };
    let output = run_command(endpoint, key, &command).await?;
    if output.status != 0 {
        return Err(DIRECTORY_ERROR);
    }
    listing(&endpoint.canonical_destination(), &output.stdout)
}

#[cfg(target_os = "ios")]
pub(crate) fn validate_import(
    connection_string: &str,
    working_directory: &str,
) -> Result<String, &'static str> {
    validate_working_directory(working_directory)?;
    Ok(resolve_endpoint(connection_string)?.canonical_destination())
}

#[cfg(target_os = "ios")]
pub(crate) async fn read_remote_stdout(
    connection_string: &str,
    command: &str,
) -> Result<Vec<u8>, &'static str> {
    let endpoint = resolve_endpoint(connection_string)?;
    let key = Arc::new(load_identity().await?);
    read_stdout(&endpoint, key, command).await
}

async fn read_stdout(
    endpoint: &Endpoint,
    key: Arc<PrivateKey>,
    command: &str,
) -> Result<Vec<u8>, &'static str> {
    let output = run_command(endpoint, key, command).await?;
    if output.status != 0 {
        return Err(super::EXEC_ERROR);
    }
    Ok(output.stdout)
}

#[cfg(target_os = "ios")]
pub(in crate::ssh) async fn list_directories(
    connection_string: &str,
    working_directory: &str,
) -> Result<RemoteDirectoryListing, &'static str> {
    let endpoint = resolve_endpoint(connection_string)?;
    let key = Arc::new(load_identity().await?);
    inspect_directory(&endpoint, key, Some(working_directory)).await
}

#[cfg(target_os = "ios")]
fn setup_path() -> Result<PathBuf, &'static str> {
    Ok(profile::current()
        .map_err(|_| SETUP_ERROR)?
        .data_dir()
        .join("ios-ssh.json"))
}

#[cfg(target_os = "ios")]
pub(in crate::ssh) fn read_setup() -> Result<Option<Setup>, &'static str> {
    Ok(read_setup_at(&setup_path()?)?.map(|setup| setup.latest))
}

#[cfg(target_os = "ios")]
pub(crate) fn resolve_endpoint(connection_string: &str) -> Result<Endpoint, &'static str> {
    resolve_endpoint_at(&setup_path()?, connection_string)
}

fn resolve_endpoint_at(path: &Path, connection_string: &str) -> Result<Endpoint, &'static str> {
    let destination = parse_destination(connection_string)?;
    let setup = read_setup_at(path)?.ok_or(SETUP_ERROR)?;
    let pin = setup.pin_for(&destination)?.ok_or(SETUP_ERROR)?;
    Ok(Endpoint { destination, pin })
}

fn read_setup_at(path: &Path) -> Result<Option<StoredSetup>, &'static str> {
    let file = match File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(SETUP_ERROR),
    };
    let mut bytes = Vec::new();
    file.take(MAX_SETUP_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| SETUP_ERROR)?;
    if bytes.len() as u64 > MAX_SETUP_BYTES {
        return Err(SETUP_ERROR);
    }
    let mut setup: StoredSetup = serde_json::from_slice(&bytes).map_err(|_| SETUP_ERROR)?;
    let destination =
        parse_destination(&setup.latest.connection_string).map_err(|_| SETUP_ERROR)?;
    validate_working_directory(&setup.latest.working_directory).map_err(|_| SETUP_ERROR)?;
    parse_pin(&setup.latest.host_fingerprint).map_err(|_| SETUP_ERROR)?;
    setup.latest.connection_string = destination.canonical_destination();

    // A legacy file has only the latest connection and its pin.
    let saved = setup
        .host_pins
        .entry(destination.host_id())
        .or_insert_with(|| setup.latest.host_fingerprint.clone());
    if *saved != setup.latest.host_fingerprint {
        return Err(SETUP_ERROR);
    }
    Ok(Some(setup))
}

#[cfg(target_os = "ios")]
pub(crate) async fn load_identity() -> Result<PrivateKey, &'static str> {
    tauri::async_runtime::spawn_blocking(identity::load_identity)
        .await
        .map_err(|_| IDENTITY_ERROR)?
}

#[cfg(target_os = "ios")]
async fn provision_identity() -> Result<PrivateKey, &'static str> {
    tauri::async_runtime::spawn_blocking(identity::provision_identity)
        .await
        .map_err(|_| IDENTITY_ERROR)?
}

#[cfg(target_os = "ios")]
pub(in crate::ssh) async fn public_key() -> Result<String, &'static str> {
    provision_identity()
        .await?
        .public_key()
        .to_openssh()
        .map_err(|_| IDENTITY_ERROR)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh::SSH_OUTPUT_LIMIT_BYTES;

    fn setup(destination: &str) -> Setup {
        Setup {
            connection_string: destination.into(),
            host_fingerprint: format!("SHA256:{}", "A".repeat(43)),
            working_directory: "/fixture".into(),
        }
    }

    fn save_legacy(path: &Path, setup: &Setup) {
        std::fs::write(path, serde_json::to_vec(setup).unwrap()).unwrap();
    }

    #[test]
    fn reads_legacy_setup_and_canonicalizes_the_latest_connection() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ios-ssh.json");
        for (input, canonical) in [
            ("dev@vm # setup note", "dev@vm"),
            ("ssh -p22 'dev@vm' # setup note", "dev@vm"),
            (
                "ssh -p02222 dev@2001:db8::1 # setup note",
                "dev@2001:db8::1 -p 2222",
            ),
        ] {
            let legacy = setup(input);
            save_legacy(&path, &legacy);
            let stored = read_setup_at(&path).unwrap().unwrap();
            assert_eq!(stored.latest.connection_string, canonical);
            assert_eq!(stored.latest.host_fingerprint, legacy.host_fingerprint);
            assert_eq!(stored.latest.working_directory, legacy.working_directory);
            assert_eq!(stored.host_pins.len(), 1);
            assert_eq!(
                stored.host_pins.values().next(),
                Some(&legacy.host_fingerprint)
            );
        }
    }

    #[test]
    fn resolves_only_saved_hosts_and_effective_ports() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ios-ssh.json");
        assert_eq!(
            resolve_endpoint_at(&path, "dev@vm").err(),
            Some(SETUP_ERROR)
        );
        save_legacy(&path, &setup("ssh -p22 'dev@VM'"));
        for input in ["dev@vm", "ssh dev@vm -p 22", "ssh -p0022 dev@vm"] {
            let endpoint = resolve_endpoint_at(&path, input).unwrap();
            assert_eq!(endpoint.canonical_destination(), "dev@vm");
        }
        let endpoint = resolve_endpoint_at(&path, "other@vm").unwrap();
        assert_eq!(endpoint.canonical_destination(), "other@vm");
        for input in ["dev@other", "dev@vm -p 2222"] {
            assert_eq!(resolve_endpoint_at(&path, input).err(), Some(SETUP_ERROR));
        }
        for input in ["vm", "ssh -J jump dev@vm", "dev@vm uptime"] {
            assert_eq!(
                resolve_endpoint_at(&path, input).err(),
                Some("ios_ssh_destination")
            );
        }

        save_legacy(&path, &setup("dev@2001:DB8::1 -p 2222"));
        assert!(resolve_endpoint_at(&path, "ssh -p02222 dev@2001:0db8::1").is_ok());
        assert!(resolve_endpoint_at(&path, "dev@2001:db8::1").is_err());
        std::fs::write(&path, "{}").unwrap();
        assert_eq!(
            resolve_endpoint_at(&path, "dev@other -p 2222").err(),
            Some(SETUP_ERROR)
        );
    }

    #[test]
    fn accepts_only_bounded_absolute_directories() {
        for path in [
            "",
            "relative/path",
            "/dir\0suffix",
            &format!("/{}", "x".repeat(8192)),
        ] {
            assert_eq!(validate_working_directory(path), Err(DIRECTORY_ERROR));
        }
        for path in ["/", "/project with 'quotes' and $(parentheses)"] {
            assert_eq!(validate_working_directory(path), Ok(()));
        }
    }

    #[tokio::test]
    async fn discovers_unknown_hosts_without_auth_or_saving_trust() {
        use super::super::tests::{Fixture, Script, Seen, USER};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ios-ssh.json");
        let mut peer = Fixture::start(Script::Command).await;
        let host = host_at(&path, &peer.destination(USER)).await.unwrap();
        assert_eq!(host.fingerprint, peer.pin);
        assert!(!host.trusted);
        assert_eq!(peer.ended().await, [Seen::Connected]);
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn uses_legacy_pin_offline_and_refuses_a_changed_key_before_auth() {
        use super::super::tests::{Fixture, Script, Seen, USER};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ios-ssh.json");
        let mut peer = Fixture::start(Script::Command).await;
        let destination = peer.destination(USER);
        let legacy = setup(&destination);
        save_legacy(&path, &legacy);
        let previous = std::fs::read(&path).unwrap();

        let host = host_at(&path, &peer.destination("another-user"))
            .await
            .unwrap();
        assert!(host.trusted);
        assert_eq!(host.fingerprint, legacy.host_fingerprint);
        assert_eq!(
            check_at(&path, &destination, &peer.pin, async {
                panic!("must not provision")
            })
            .await
            .err(),
            Some(HOST_KEY_ERROR)
        );
        assert_eq!(
            check_at(&path, &destination, &host.fingerprint, async {
                Ok(peer.key.clone())
            })
            .await
            .err(),
            Some(HOST_KEY_ERROR)
        );
        assert_eq!(peer.ended().await, [Seen::Connected]);
        assert_eq!(std::fs::read(&path).unwrap(), previous);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probes_remote_home_and_retains_pins_when_switching_ports() {
        use super::super::tests::{Fixture, Script, EXEC_EVENTS, USER};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ios-ssh.json");
        let project = dir.path().join("home 'with spaces' $(not-a-command)");
        std::fs::create_dir_all(project.join("child")).unwrap();
        let script = Script::Directory {
            command: remote_home_directory_command(),
            home: Some(project.clone()),
        };
        let mut legacy_peer = Fixture::start(script.clone()).await;
        let legacy_destination = legacy_peer.destination(USER);
        let mut legacy = setup(&legacy_destination);
        legacy.host_fingerprint.clone_from(&legacy_peer.pin);
        save_legacy(&path, &legacy);
        let previous = std::fs::read(&path).unwrap();
        let mut peer = Fixture::start(script).await;
        let destination = peer.destination(USER);

        for index in 0..LISTING_LIMITS.entries {
            std::fs::create_dir(project.join(index.to_string())).unwrap();
        }
        assert_eq!(
            check_at(&path, &destination, &peer.pin, async {
                Ok(peer.key.clone())
            })
            .await
            .err(),
            Some(DIRECTORY_SIZE_ERROR)
        );
        assert_eq!(peer.ended().await, EXEC_EVENTS);
        assert_eq!(std::fs::read(&path).unwrap(), previous);
        std::fs::remove_dir(project.join("0")).unwrap();

        let listing = check_at(&path, &destination, &peer.pin, async {
            Ok(peer.key.clone())
        })
        .await
        .unwrap();
        assert_eq!(peer.ended().await, EXEC_EVENTS);
        assert_eq!(
            listing.working_directory,
            project.canonicalize().unwrap().to_str().unwrap()
        );
        assert_eq!(listing.directories.last().unwrap().name, "child");
        let stored = read_setup_at(&path).unwrap().unwrap();
        assert_eq!(stored.latest.connection_string, listing.connection_string);
        assert_eq!(stored.latest.working_directory, listing.working_directory);
        assert_eq!(stored.host_pins.len(), 2);

        let prior = host_at(&path, &legacy_destination).await.unwrap();
        assert!(prior.trusted);
        assert_eq!(prior.fingerprint, legacy_peer.pin);
        let prior_endpoint = resolve_endpoint_at(&path, &legacy_destination).unwrap();
        inspect_directory(&prior_endpoint, legacy_peer.key.clone(), None)
            .await
            .unwrap();
        assert_eq!(legacy_peer.ended().await, EXEC_EVENTS);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rejects_a_missing_remote_directory() {
        use super::super::tests::{Fixture, Script, EXEC_EVENTS};

        let root = tempfile::tempdir().unwrap();
        let missing = root.path().join("Missing directory");
        let path = missing.to_str().unwrap();
        let mut peer = Fixture::start(Script::Directory {
            command: remote_directory_command(Some(path)),
            home: None,
        })
        .await;
        assert_eq!(
            inspect_directory(&peer.endpoint(), peer.key.clone(), Some(path))
                .await
                .err(),
            Some(DIRECTORY_ERROR)
        );
        assert_eq!(peer.ended().await, EXEC_EVENTS);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reads_pi_model_scope_over_the_authenticated_saved_endpoint() {
        use super::super::tests::{Fixture, Script, EXEC_EVENTS, USER};
        use crate::settings::{parse_remote_model_scope, remote_settings_command};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ios-ssh.json");
        std::fs::write(
            dir.path().join("settings.json"),
            r#"{"enabledModels":[" openai/* ",""]}"#,
        )
        .unwrap();
        let command = remote_settings_command();
        let mut peer = Fixture::start(Script::Settings {
            command: command.clone(),
            agent_dir: dir.path().to_owned(),
        })
        .await;
        let destination = peer.destination(USER);
        let mut setup = setup(&destination);
        setup.host_fingerprint.clone_from(&peer.pin);
        save_legacy(&path, &setup);
        let endpoint = resolve_endpoint_at(&path, &destination).unwrap();
        let stdout = read_stdout(&endpoint, peer.key.clone(), &command)
            .await
            .unwrap();
        assert_eq!(parse_remote_model_scope(&stdout), ["openai/*"]);
        assert_eq!(peer.ended().await, EXEC_EVENTS);
    }

    fn listing_bytes(cwd: &str, children: usize) -> Vec<u8> {
        let mut bytes = format!("banner\nTAU_REMOTE_DIRECTORY\0host\0{cwd}\0").into_bytes();
        for index in 0..children {
            bytes.extend_from_slice(format!("./{index}\0").as_bytes());
        }
        bytes.extend_from_slice(b"TAU_REMOTE_END_DIRECTORY\0");
        assert!(bytes.len() < SSH_OUTPUT_LIMIT_BYTES);
        bytes
    }

    #[test]
    fn rejects_directory_entry_count_over_limit() {
        let at_limit = listing("dev@vm", &listing_bytes("/", LISTING_LIMITS.entries)).unwrap();
        assert_eq!(at_limit.directories.len(), LISTING_LIMITS.entries);
        assert_eq!(at_limit.directories[0].path, "/0");
        assert_eq!(
            listing("dev@vm", &listing_bytes("/", LISTING_LIMITS.entries + 1)).err(),
            Some(DIRECTORY_SIZE_ERROR),
        );
    }

    #[test]
    fn rejects_expanded_paths_over_limit_even_below_wire_and_entry_limits() {
        let cwd = format!("/{}", "deep/".repeat(800));
        assert!(listing("dev@vm", &listing_bytes(&cwd, 128)).is_ok());
        assert_eq!(
            listing("dev@vm", &listing_bytes(&cwd, 132)).err(),
            Some(DIRECTORY_SIZE_ERROR)
        );
    }
}
