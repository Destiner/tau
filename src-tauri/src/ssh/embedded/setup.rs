use super::Endpoint;
#[cfg(target_os = "ios")]
use super::{identity, run_command, PrivateKey};
use crate::{
    models::RemoteDirectoryListing,
    ssh::{parse_directory_listing_with_limits, DirectoryListingError, DirectoryListingLimits},
};
#[cfg(target_os = "ios")]
use crate::{profile, ssh::remote_directory_command};
use serde::{Deserialize, Serialize};
use std::{fs::File, io::Read, path::Path};
#[cfg(target_os = "ios")]
use std::{path::PathBuf, sync::Arc};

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
        if !absolute_path(&self.working_directory) || self.working_directory.len() > 8192 {
            return Err(DIRECTORY_ERROR);
        }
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
        let command = remote_directory_command(Some(&setup.working_directory));
        let output = run_command(&endpoint, key.clone(), &command).await?;
        if output.status != 0 {
            return Err(DIRECTORY_ERROR);
        }
        let listing = setup.listing(&output.stdout)?;
        #[cfg(feature = "ios-ssh-smoke")]
        super::proof::check_pi(&endpoint, key, &listing.working_directory).await?;
        setup.save(&setup_path()?)?;
        Ok(listing)
    }

    fn listing(&self, output: &[u8]) -> Result<RemoteDirectoryListing, &'static str> {
        let listing = parse_directory_listing_with_limits(
            &self.connection_string,
            output,
            Some(LISTING_LIMITS),
        )
        .map_err(|error| match error {
            DirectoryListingError::TooLarge => DIRECTORY_SIZE_ERROR,
            _ => DIRECTORY_ERROR,
        })?;
        if !absolute_path(&listing.working_directory) {
            return Err(DIRECTORY_ERROR);
        }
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

fn absolute_path(value: &str) -> bool {
    value.starts_with('/') && !value.contains('\0')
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
    read_setup_at(&setup_path()?)
}

fn read_setup_at(path: &Path) -> Result<Option<Setup>, &'static str> {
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
    let (setup, _) = setup.validate().map_err(|_| SETUP_ERROR)?;
    Ok(Some(setup))
}

#[cfg(target_os = "ios")]
async fn load_identity() -> Result<PrivateKey, &'static str> {
    tauri::async_runtime::spawn_blocking(identity::load_identity)
        .await
        .map_err(|_| IDENTITY_ERROR)?
}

#[cfg(target_os = "ios")]
pub(in crate::ssh) async fn public_key() -> Result<String, &'static str> {
    load_identity()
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
                read_setup_at(&path).unwrap().unwrap().connection_string,
                canonical
            );

            let (setup, _) = legacy.validate().unwrap();
            setup.save(&path).unwrap();
            let stored: Setup = serde_json::from_reader(File::open(&path).unwrap()).unwrap();
            assert_eq!(stored.connection_string, canonical);
            let restored = read_setup_at(&path).unwrap().unwrap();
            assert_eq!(restored.connection_string, canonical);
            assert_eq!(restored.host_fingerprint, setup.host_fingerprint);
            assert_eq!(restored.working_directory, setup.working_directory);
        }
    }

    fn listing(cwd: &str, children: usize) -> Vec<u8> {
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
        let setup = setup("dev@vm");
        let at_limit = setup
            .listing(&listing("/", LISTING_LIMITS.entries))
            .unwrap();
        assert_eq!(at_limit.directories.len(), LISTING_LIMITS.entries);
        assert_eq!(at_limit.directories[0].path, "/0");
        assert_eq!(
            setup
                .listing(&listing("/", LISTING_LIMITS.entries + 1))
                .err(),
            Some(DIRECTORY_SIZE_ERROR),
        );
    }

    #[test]
    fn rejects_expanded_paths_over_limit_even_below_wire_and_entry_limits() {
        let setup = setup("dev@vm");
        let cwd = format!("/{}", "deep/".repeat(800));
        assert!(setup.listing(&listing(&cwd, 128)).is_ok());
        assert_eq!(
            setup.listing(&listing(&cwd, 132)).err(),
            Some(DIRECTORY_SIZE_ERROR)
        );
    }
}
