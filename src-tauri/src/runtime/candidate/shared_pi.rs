//! A reference to an existing Pi account. Only the Pi runtime and its
//! metadata reader get the selected directory, never the Bun controller.
use serde::{Deserialize, Serialize};
use std::{
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

const INVALID: &str = "Cannot use the existing Pi profile. Check its location and permissions, then select it again or run --use-private-pi.";
const FILES: [&str; 5] = [
    "auth.json",
    "models.json",
    "settings.json",
    "mcp.json",
    "mcp-auth.json",
];

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SharedPi {
    pub(super) agent: PathBuf,
    device: u64,
    inode: u64,
}

// The native entry point derives this root from passwd, not inherited HOME.
pub(super) fn home(root: &Path) -> Result<&Path, String> {
    root.ancestors()
        .nth(3)
        .filter(|h| h.is_absolute() && h.join("Library/Application Support/Tau GPUI") == root)
        .ok_or_else(|| INVALID.into())
}

fn owned(meta: &fs::Metadata) -> bool {
    meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0
}

impl SharedPi {
    pub(super) fn select(root: &Path, agent: &Path) -> Result<Self, String> {
        let home = home(root)?;
        if agent == home
            || !agent.starts_with(home)
            || agent.starts_with(root)
            || root.starts_with(agent)
            || agent.starts_with(root.with_file_name("Tau GPUI Tools"))
            || agent.canonicalize().map_err(|_| INVALID)?.as_os_str() != agent.as_os_str()
        {
            return Err(INVALID.into());
        }
        let meta = fs::symlink_metadata(agent).map_err(|_| INVALID)?;
        if !meta.is_dir() || !owned(&meta) {
            return Err(INVALID.into());
        }
        let mut found = false;
        for name in FILES {
            match fs::symlink_metadata(agent.join(name)) {
                Ok(file) => {
                    if !file.is_file()
                        || !owned(&file)
                        || file.nlink() != 1
                        || file.len() > 1024 * 1024
                    {
                        return Err(INVALID.into());
                    }
                    found = true;
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(_) => return Err(INVALID.into()),
            }
        }
        if !found {
            return Err("No Pi configuration found. Select the agent directory used by Pi.".into());
        }
        Ok(Self {
            agent: agent.into(),
            device: meta.dev(),
            inode: meta.ino(),
        })
    }

    pub(super) fn check(&self, root: &Path) -> Result<(), String> {
        let current = Self::select(root, &self.agent)?;
        if (self.device, self.inode) != (current.device, current.inode) {
            return Err(INVALID.into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().canonicalize().unwrap();
        let root = home.join("Library/Application Support/Tau GPUI");
        let agent = home.join("My Pi/agent");
        fs::create_dir_all(&root).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        fs::create_dir_all(&agent).unwrap();
        fs::set_permissions(&agent, fs::Permissions::from_mode(0o700)).unwrap();
        (temp, root, agent)
    }

    fn config(agent: &Path) {
        let path = agent.join("settings.json");
        fs::write(&path, b"{}").unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    }

    #[test]
    fn shared_mode_is_explicit_exclusive_and_reversible_without_working_tools() {
        use super::super::{candidate_workspace, Candidate, Installation};
        let (_temp, root, agent) = fixture();
        config(&agent);
        let package = home(&root).unwrap().join("Tools");
        fs::create_dir_all(package.join("dist/bundle")).unwrap();
        let entry = package.join("dist/bundle/cli.js");
        fs::write(&entry, b"").unwrap();
        fs::write(package.join("dist/index.js"), b"").unwrap();
        fs::write(
            package.join("package.json"),
            br#"{"name":"@earendil-works/pi-coding-agent","version":"1.10.0","bin":{"pi":"dist/bundle/cli.js"}}"#,
        ).unwrap();
        let node = Path::new("/bin/sh").canonicalize().unwrap();
        let path = root.join("runtime.json");
        let original = serde_json::to_vec(&serde_json::json!({"node":node,"entry":entry})).unwrap();
        let lease = candidate_workspace::prepare(&root).unwrap();
        fs::write(&path, &original).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(Installation::load(&root).unwrap().shared.is_none());
        assert!(Candidate::select_pi(&root, Some(&agent)).is_err());
        drop(lease);
        Candidate::select_pi(&root, Some(&agent)).unwrap();
        let selected = Installation::load(&root).unwrap();
        assert_eq!(selected.shared.as_ref().unwrap().agent, agent);
        assert!(Candidate::select_pi(&root, Some(&root.join("agent"))).is_err());
        let lease = candidate_workspace::prepare(&root).unwrap();
        assert!(Candidate::select_pi(&root, None).is_err());
        drop(lease);
        fs::rename(&agent, agent.with_file_name("absent")).unwrap();
        assert!(Installation::load(&root).unwrap().check(&root).is_err());
        fs::remove_file(&entry).unwrap();
        Candidate::select_pi(&root, None).unwrap();
        let restored: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            restored,
            serde_json::from_slice::<serde_json::Value>(&original).unwrap()
        );
        assert!(!agent.exists());
    }

    #[test]
    fn shared_selection_does_not_bootstrap_or_follow_replacements() {
        let (_temp, root, agent) = fixture();
        assert!(SharedPi::select(&root, &agent).is_err());
        assert!(!agent.join("auth.json").exists());
        config(&agent);
        let selected = SharedPi::select(&root, &agent).unwrap();
        selected.check(&root).unwrap();
        let old = agent.with_file_name("old");
        fs::rename(&agent, &old).unwrap();
        assert!(selected.check(&root).is_err());
        symlink(&old, &agent).unwrap();
        assert!(selected.check(&root).is_err());
        fs::remove_file(&agent).unwrap();
        fs::create_dir(&agent).unwrap();
        fs::set_permissions(&agent, fs::Permissions::from_mode(0o700)).unwrap();
        config(&agent);
        assert!(SharedPi::select(&root, &agent).is_ok());
        assert!(selected.check(&root).is_err());
    }

    #[test]
    fn shared_selection_refuses_aliased_files_and_overlapping_profiles() {
        let (_temp, root, agent) = fixture();
        config(&agent);
        let selected = SharedPi::select(&root, &agent).unwrap();
        let file = agent.join("auth.json");
        let outside = root.join("sentinel");
        fs::write(&outside, b"{}").unwrap();
        fs::set_permissions(&outside, fs::Permissions::from_mode(0o600)).unwrap();
        symlink(&outside, &file).unwrap();
        assert!(selected.check(&root).is_err());
        fs::remove_file(&file).unwrap();
        fs::hard_link(&outside, &file).unwrap();
        assert!(selected.check(&root).is_err());
        fs::remove_file(&file).unwrap();
        fs::File::create(&file)
            .unwrap()
            .set_len(1024 * 1024 + 1)
            .unwrap();
        assert!(selected.check(&root).is_err());
        fs::remove_file(&file).unwrap();
        fs::set_permissions(&agent, fs::Permissions::from_mode(0o777)).unwrap();
        assert!(selected.check(&root).is_err());
        for path in [root.join("agent"), root.with_file_name("Tau GPUI Tools")] {
            fs::create_dir(&path).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
            config(&path);
            assert!(SharedPi::select(&root, &path).is_err());
        }
    }
}
