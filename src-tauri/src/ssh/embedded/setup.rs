use super::{identity, run_command, Endpoint, PrivateKey};
use crate::{
    models::RemoteDirectoryListing,
    profile,
    ssh::{parse_directory_listing, remote_directory_command},
};
use serde::{Deserialize, Serialize};
use std::{fs::File, io::Read, path::PathBuf, sync::Arc};

const DIRECTORY_ERROR: &str = "ios_ssh_directory";
const SETUP_ERROR: &str = "ios_ssh_setup";
const IDENTITY_ERROR: &str = "ios_ssh_identity";
const MAX_SETUP_BYTES: u64 = 64 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Setup {
    connection_string: String,
    host_fingerprint: String,
    working_directory: String,
}

impl Setup {
    fn endpoint(&self) -> Result<Endpoint, &'static str> {
        if self.connection_string.len() > 1024 {
            return Err("ios_ssh_destination");
        }
        if !absolute_path(&self.working_directory) || self.working_directory.len() > 8192 {
            return Err(DIRECTORY_ERROR);
        }
        Endpoint::parse(&self.connection_string, &self.host_fingerprint)
    }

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
        let endpoint = setup.endpoint()?;
        let key = Arc::new(load_identity().await?);
        let command = remote_directory_command(Some(&setup.working_directory));
        let output = run_command(&endpoint, key.clone(), &command).await?;
        if output.status != 0 {
            return Err(DIRECTORY_ERROR);
        }
        let listing = parse_directory_listing(&setup.connection_string, &output.stdout)
            .map_err(|_| DIRECTORY_ERROR)?;
        if !absolute_path(&listing.working_directory) {
            return Err(DIRECTORY_ERROR);
        }
        #[cfg(feature = "ios-ssh-smoke")]
        super::proof::check_pi(&endpoint, key, &listing.working_directory).await?;
        setup.save()?;
        Ok(listing)
    }

    fn save(&self) -> Result<(), &'static str> {
        let directory = profile::current().map_err(|_| SETUP_ERROR)?.data_dir();
        let mut staging = tempfile::NamedTempFile::new_in(directory).map_err(|_| SETUP_ERROR)?;
        serde_json::to_writer(&mut staging, self).map_err(|_| SETUP_ERROR)?;
        staging.persist(setup_path()?).map_err(|_| SETUP_ERROR)?;
        Ok(())
    }
}

fn absolute_path(value: &str) -> bool {
    value.starts_with('/') && !value.contains('\0')
}

fn setup_path() -> Result<PathBuf, &'static str> {
    Ok(profile::current()
        .map_err(|_| SETUP_ERROR)?
        .data_dir()
        .join("ios-ssh.json"))
}

pub(in crate::ssh) fn read_setup() -> Result<Option<Setup>, &'static str> {
    let file = match File::open(setup_path()?) {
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
    setup.endpoint().map_err(|_| SETUP_ERROR)?;
    Ok(Some(setup))
}

async fn load_identity() -> Result<PrivateKey, &'static str> {
    tauri::async_runtime::spawn_blocking(identity::load_identity)
        .await
        .map_err(|_| IDENTITY_ERROR)?
}

pub(in crate::ssh) async fn public_key() -> Result<String, &'static str> {
    load_identity()
        .await?
        .public_key()
        .to_openssh()
        .map_err(|_| IDENTITY_ERROR)
}
