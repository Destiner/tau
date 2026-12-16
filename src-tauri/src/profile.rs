use std::path::{Path, PathBuf};
#[cfg(not(tau_isolated))]
use std::sync::LazyLock;

#[cfg(not(any(all(desktop, dev), test)))]
pub const APP_DIRECTORY_NAME: &str = "tau";

#[cfg(all(desktop, dev))]
pub const SESSION_REGISTRY_FILENAME: &str = ".tau-dev.json";
#[cfg(not(all(desktop, dev)))]
pub const SESSION_REGISTRY_FILENAME: &str = ".tau.json";

#[cfg(all(dev, feature = "tauri-app"))]
pub const ENVIRONMENT_NAME: &str = "development";
#[cfg(all(not(dev), feature = "tauri-app"))]
pub const ENVIRONMENT_NAME: &str = "production";

pub struct StorageProfile {
    data_dir: PathBuf,
    session_root: Option<PathBuf>,
    #[cfg(any(all(desktop, dev, feature = "tauri-app"), test))]
    temporary: Option<tempfile::TempDir>,
}

impl StorageProfile {
    #[cfg(any(not(all(desktop, dev)), test))]
    fn persistent(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            session_root: None,
            #[cfg(any(all(desktop, dev), test))]
            temporary: None,
        }
    }

    #[cfg(any(all(desktop, dev, feature = "tauri-app"), test))]
    pub(crate) fn ephemeral() -> Result<Self, String> {
        let temporary = tempfile::Builder::new()
            .prefix("tau-dev-")
            .tempdir()
            .map_err(|error| format!("Could not create temporary development storage: {error}"))?;
        // macOS /var is a symlink; Pi and Tau must agree on project identities.
        let root = temporary
            .path()
            .canonicalize()
            .map_err(|error| format!("Could not resolve temporary development storage: {error}"))?;
        Ok(Self {
            data_dir: root.join("tau"),
            session_root: Some(root.join("sessions")),
            temporary: Some(temporary),
        })
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn session_dir(&self, project_path: &str, pi_agent_dir: &Path) -> PathBuf {
        let root = self
            .session_root
            .clone()
            .unwrap_or_else(|| pi_agent_dir.join("sessions"));
        let safe_path = project_path
            .trim_start_matches(['/', '\\'])
            .replace(['/', '\\', ':'], "-");
        root.join(format!("--{safe_path}--"))
    }

    #[cfg(any(all(desktop, dev, feature = "tauri-app"), test))]
    pub fn temporary_root(&self) -> Option<&Path> {
        self.temporary.as_ref().map(tempfile::TempDir::path)
    }
}

#[cfg(not(tau_isolated))]
static PROFILE: LazyLock<Result<StorageProfile, String>> = LazyLock::new(|| {
    #[cfg(any(all(desktop, dev), test))]
    {
        StorageProfile::ephemeral()
    }
    #[cfg(not(any(all(desktop, dev), test)))]
    {
        dirs::data_dir()
            .map(|path| StorageProfile::persistent(path.join(APP_DIRECTORY_NAME)))
            .ok_or_else(|| "Could not locate the application data folder.".into())
    }
});

#[cfg(not(tau_isolated))]
pub fn current() -> Result<&'static StorageProfile, String> {
    PROFILE.as_ref().map_err(Clone::clone)
}

#[cfg(tau_isolated)]
static ISOLATED: std::sync::OnceLock<StorageProfile> = std::sync::OnceLock::new();

#[cfg(tau_isolated)]
pub fn current() -> Result<&'static StorageProfile, String> {
    if let Some(profile) = ISOLATED.get() {
        return Ok(profile);
    }
    #[cfg(test)]
    {
        static UNIT_TEST: std::sync::LazyLock<Result<StorageProfile, String>> =
            std::sync::LazyLock::new(StorageProfile::ephemeral);
        UNIT_TEST.as_ref().map_err(Clone::clone)
    }
    #[cfg(not(test))]
    Err("No isolated workspace has been installed.".into())
}

/// The runner owns this directory across application restarts. No fallback
/// to system paths, and no reseeding over an existing workspace.
#[cfg(tau_isolated)]
pub(crate) fn initialize_isolated(root: &Path, resume: bool) -> Result<(), String> {
    let profile = StorageProfile {
        data_dir: root.join("tau"),
        session_root: Some(root.join("sessions")),
        #[cfg(test)]
        temporary: None,
    };
    let installed = ISOLATED.get();
    if installed.is_some_and(|active| active.data_dir != profile.data_dir) {
        return Err("Cannot switch isolated workspaces.".into());
    }
    if resume || installed.is_some() {
        for path in [
            root.join("sessions"),
            root.join("tau"),
            root.join("tau/projects.json"),
        ] {
            if path.canonicalize().as_ref().ok() != Some(&path) {
                return Err("The isolated workspace is missing or unsafe.".into());
            }
        }
    } else {
        let mut workspace = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            workspace.mode(0o700);
        }
        workspace
            .create(root)
            .map_err(|_| "Expected a fresh test workspace.")?;
        std::fs::create_dir(&profile.data_dir).map_err(|_| "Cannot create workspace data.")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&profile.data_dir, std::fs::Permissions::from_mode(0o700))
                .map_err(|_| "Cannot secure workspace data.")?;
        }
        crate::dev_workspace::seed(&profile)?;
    }
    if installed.is_some() {
        return Ok(());
    }
    ISOLATED
        .set(profile)
        .map_err(|_| "Workspace already installed.".into())
}

#[cfg(feature = "tauri-app")]
pub fn app_data_dir() -> PathBuf {
    current()
        .expect("storage profile must be initialized")
        .data_dir
        .clone()
}

#[cfg(feature = "tauri-app")]
pub fn initialize() -> Result<(), String> {
    let _profile = current()?;
    // Prepare the app-container folder before cloud or telemetry use it.
    #[cfg(target_os = "ios")]
    std::fs::create_dir_all(_profile.data_dir())
        .map_err(|error| format!("Could not create the application data folder: {error}"))?;
    #[cfg(all(desktop, dev))]
    {
        crate::dev_workspace::seed(_profile)?;
        eprintln!(
            "Disposable development storage: {}",
            _profile.data_dir().display()
        );
    }
    Ok(())
}

#[cfg(feature = "tauri-app")]
pub fn cleanup() {
    #[cfg(all(desktop, dev))]
    if let Ok(profile) = current() {
        if let Some(root) = profile.temporary_root() {
            // Tauri exits without dropping statics. All Pi writers and telemetry
            // must be stopped before removing this run's disposable files.
            if let Err(error) = std::fs::remove_dir_all(root) {
                eprintln!("Could not remove temporary development storage: {error}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_keeps_existing_paths_and_pi_sessions() {
        let profile = StorageProfile::persistent(PathBuf::from("/app-data/tau"));
        assert_eq!(profile.data_dir(), Path::new("/app-data/tau"));
        assert_eq!(
            profile.session_dir("/Users/timur/code/tau", Path::new("/custom/pi")),
            PathBuf::from("/custom/pi/sessions/--Users-timur-code-tau--")
        );
        assert!(profile.temporary_root().is_none());
    }
}
