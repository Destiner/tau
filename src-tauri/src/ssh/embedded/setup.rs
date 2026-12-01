#[cfg(target_os = "ios")]
use super::identity;
use super::Endpoint;
use super::{run_command, PrivateKey};
#[cfg(target_os = "ios")]
use crate::profile;
use crate::ssh::remote_directory_command;
use crate::{
    models::RemoteDirectoryListing,
    ssh::{parse_directory_listing_with_limits, DirectoryListingError, DirectoryListingLimits},
};
use serde::{Deserialize, Serialize};
#[cfg(target_os = "ios")]
use std::path::PathBuf;
use std::{fs::File, io::Read, path::Path, sync::Arc};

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

impl Setup {
    fn validate(mut self) -> Result<(Self, Endpoint), &'static str> {
        if self.connection_string.len() > MAX_DESTINATION_BYTES {
            return Err("ios_ssh_destination");
        }
        validate_working_directory(&self.working_directory)?;
        let endpoint = Endpoint::parse(&self.connection_string, &self.host_fingerprint)?;
        self.connection_string = endpoint.canonical_destination();
        if self.connection_string.len() > MAX_DESTINATION_BYTES {
            return Err("ios_ssh_destination");
        }
        Ok((self, endpoint))
    }

    #[cfg(target_os = "ios")]
    pub(in crate::ssh) async fn check(
        connection_string: String,
        host_fingerprint: String,
        working_directory: String,
    ) -> Result<RemoteDirectoryListing, &'static str> {
        let setup = Self {
            connection_string: connection_string.trim().to_owned(),
            host_fingerprint: host_fingerprint.trim().to_owned(),
            working_directory,
        };
        let (setup, endpoint) = setup.validate()?;
        let key = Arc::new(load_identity().await?);
        setup.check_at(&endpoint, key, &setup_path()?).await
    }

    async fn check_at(
        &self,
        endpoint: &Endpoint,
        key: Arc<PrivateKey>,
        path: &Path,
    ) -> Result<RemoteDirectoryListing, &'static str> {
        let listing = inspect_directory(endpoint, key, &self.working_directory).await?;
        self.save(path)?;
        Ok(listing)
    }

    fn save(&self, path: &Path) -> Result<(), &'static str> {
        let directory = path.parent().ok_or(SETUP_ERROR)?;
        let mut staging = tempfile::NamedTempFile::new_in(directory).map_err(|_| SETUP_ERROR)?;
        serde_json::to_writer(&mut staging, self).map_err(|_| SETUP_ERROR)?;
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
    working_directory: &str,
) -> Result<RemoteDirectoryListing, &'static str> {
    validate_working_directory(working_directory)?;
    let command = remote_directory_command(Some(working_directory));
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
    inspect_directory(&endpoint, key, working_directory).await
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
    Ok(read_setup_at(&setup_path()?)?.map(|(setup, _)| setup))
}

#[cfg(target_os = "ios")]
pub(crate) fn resolve_endpoint(connection_string: &str) -> Result<Endpoint, &'static str> {
    resolve_endpoint_at(&setup_path()?, connection_string)
}

fn resolve_endpoint_at(path: &Path, connection_string: &str) -> Result<Endpoint, &'static str> {
    if connection_string.len() > MAX_DESTINATION_BYTES {
        return Err("ios_ssh_destination");
    }
    let (setup, endpoint) = read_setup_at(path)?.ok_or(SETUP_ERROR)?;
    let requested = Endpoint::parse(connection_string, &setup.host_fingerprint)?;
    if requested.canonical_destination() != setup.connection_string {
        return Err(SETUP_ERROR);
    }
    Ok(endpoint)
}

fn read_setup_at(path: &Path) -> Result<Option<(Setup, Endpoint)>, &'static str> {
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
    let setup: Setup = serde_json::from_slice(&bytes).map_err(|_| SETUP_ERROR)?;
    setup.validate().map(Some).map_err(|_| SETUP_ERROR)
}

#[cfg(target_os = "ios")]
pub(crate) async fn load_identity() -> Result<PrivateKey, &'static str> {
    tauri::async_runtime::spawn_blocking(identity::load_identity)
        .await
        .map_err(|_| IDENTITY_ERROR)?
}

#[cfg(target_os = "ios")]
pub(in crate::ssh) async fn public_key() -> Result<String, &'static str> {
    tauri::async_runtime::spawn_blocking(identity::provision_identity)
        .await
        .map_err(|_| IDENTITY_ERROR)??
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

    #[test]
    fn saves_only_the_parsed_endpoint() {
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
            std::fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();
            assert_eq!(
                read_setup_at(&path).unwrap().unwrap().0.connection_string,
                canonical
            );

            let (setup, _) = legacy.validate().unwrap();
            setup.save(&path).unwrap();
            let stored: Setup = serde_json::from_reader(File::open(&path).unwrap()).unwrap();
            assert_eq!(stored.connection_string, canonical);
            let (restored, _) = read_setup_at(&path).unwrap().unwrap();
            assert_eq!(restored.connection_string, canonical);
            assert_eq!(restored.host_fingerprint, setup.host_fingerprint);
            assert_eq!(restored.working_directory, setup.working_directory);
        }
    }

    #[test]
    fn resolves_only_the_saved_user_host_and_effective_port() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ios-ssh.json");
        assert_eq!(
            resolve_endpoint_at(&path, "dev@vm").err(),
            Some(SETUP_ERROR)
        );
        setup("ssh -p22 'dev@vm'")
            .validate()
            .unwrap()
            .0
            .save(&path)
            .unwrap();
        for input in ["dev@vm", "ssh dev@vm -p 22", "ssh -p0022 dev@vm"] {
            let endpoint = resolve_endpoint_at(&path, input).unwrap();
            assert_eq!(endpoint.canonical_destination(), "dev@vm");
        }
        for input in ["other@vm", "dev@other", "dev@vm -p 2222"] {
            assert_eq!(resolve_endpoint_at(&path, input).err(), Some(SETUP_ERROR));
        }
        for input in ["vm", "ssh -J jump dev@vm", "dev@vm uptime"] {
            assert_eq!(
                resolve_endpoint_at(&path, input).err(),
                Some("ios_ssh_destination")
            );
        }

        setup("dev@other -p 2222")
            .validate()
            .unwrap()
            .0
            .save(&path)
            .unwrap();
        for input in ["dev@vm", "dev@other", "dev@other -p 22"] {
            assert_eq!(resolve_endpoint_at(&path, input).err(), Some(SETUP_ERROR));
        }
        assert_eq!(
            resolve_endpoint_at(&path, "ssh -p02222 dev@other")
                .unwrap()
                .canonical_destination(),
            "dev@other -p 2222"
        );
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

    #[cfg(unix)]
    #[tokio::test]
    async fn setup_saves_only_successful_checks_and_allows_quoted_directory_reads() {
        use super::super::tests::{Fixture, Script, Seen, EXEC_EVENTS, USER};

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ios-ssh.json");
        setup("dev@previous").save(&path).unwrap();
        let previous = std::fs::read(&path).unwrap();
        let project = dir.path().join("project 'with spaces' $(not-a-command)");
        std::fs::create_dir_all(project.join("child")).unwrap();
        let project = project.to_str().unwrap();
        let command = remote_directory_command(Some(project));
        let mut peer = Fixture::start(Script::Directory(command)).await;
        let mut proposed = setup(&peer.destination(USER));
        proposed.working_directory = project.into();
        let (mut proposed, wrong_pin) = proposed.validate().unwrap();
        assert_eq!(
            proposed
                .check_at(&wrong_pin, peer.key.clone(), &path)
                .await
                .err(),
            Some("ios_ssh_host_key")
        );
        assert_eq!(peer.ended().await, [Seen::Connected]);
        assert_eq!(std::fs::read(&path).unwrap(), previous);

        proposed.host_fingerprint.clone_from(&peer.pin);
        let (proposed, endpoint) = proposed.validate().unwrap();
        for index in 0..LISTING_LIMITS.entries {
            std::fs::create_dir(Path::new(project).join(index.to_string())).unwrap();
        }
        assert_eq!(
            proposed
                .check_at(&endpoint, peer.key.clone(), &path)
                .await
                .err(),
            Some(DIRECTORY_SIZE_ERROR)
        );
        assert_eq!(peer.ended().await, EXEC_EVENTS);
        assert_eq!(std::fs::read(&path).unwrap(), previous);
        std::fs::remove_dir(Path::new(project).join("0")).unwrap();

        let listing = proposed
            .check_at(&endpoint, peer.key.clone(), &path)
            .await
            .unwrap();
        assert_eq!(peer.ended().await, EXEC_EVENTS);
        assert_eq!(
            listing.working_directory,
            Path::new(project).canonicalize().unwrap().to_str().unwrap()
        );
        assert_eq!(listing.directories.last().unwrap().name, "child");
        let endpoint = resolve_endpoint_at(&path, &peer.destination(USER)).unwrap();
        assert_eq!(endpoint.canonical_destination(), listing.connection_string);
        assert_eq!(
            resolve_endpoint_at(&path, "dev@previous").err(),
            Some(SETUP_ERROR)
        );
        let subsequent = inspect_directory(&endpoint, peer.key.clone(), project)
            .await
            .unwrap();
        assert_eq!(subsequent.working_directory, listing.working_directory);
        assert_eq!(peer.ended().await, EXEC_EVENTS);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn rejects_a_missing_remote_directory() {
        use super::super::tests::{Fixture, Script, EXEC_EVENTS};

        let root = tempfile::tempdir().unwrap();
        let missing = root.path().join("Missing directory");
        let path = missing.to_str().unwrap();
        let mut peer =
            Fixture::start(Script::Directory(remote_directory_command(Some(path)))).await;
        assert_eq!(
            inspect_directory(&peer.endpoint(), peer.key.clone(), path)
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
        setup.save(&path).unwrap();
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
