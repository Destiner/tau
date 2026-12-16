//! Real Pi, but never the production Tau profile. The application selects one
//! fixed installation and holds one lease across controller restarts.
mod shared_pi;

use self::shared_pi::SharedPi;
use super::{candidate_scope, candidate_workspace, Runtime};
use crate::{pi, profile, storage};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    env, fs,
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, OnceLock},
};

const SETUP: &str = "Configure Tau GPUI with Node 24+ and npm Pi 1.10.0 using --setup.";
const INVALID: &str = "Cannot use this Tau GPUI profile. Check its files and permissions.";
const LIMIT: u64 = 64 * 1024;
static ACTIVE: OnceLock<Candidate> = OnceLock::new();

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Installation {
    node: PathBuf,
    entry: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    shared: Option<SharedPi>,
}

pub struct Candidate {
    root: PathBuf,
    tools: Installation,
    lease: fs::File,
    smoke: bool,
}

pub(crate) fn current() -> Option<&'static Candidate> {
    ACTIVE.get()
}

fn regular(path: &Path, private: bool) -> Result<Vec<u8>, String> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| SETUP)?;
    let meta = file.metadata().map_err(|_| SETUP)?;
    if !meta.is_file()
        || meta.len() > LIMIT
        || (private
            && (meta.nlink() != 1
                || meta.mode() & 0o077 != 0
                || meta.uid() != unsafe { libc::geteuid() }))
    {
        return Err(SETUP.into());
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| SETUP)?;
    if bytes.len() as u64 != meta.len() {
        return Err(SETUP.into());
    }
    Ok(bytes)
}

impl Installation {
    fn sdk(&self) -> Result<PathBuf, String> {
        Ok(self
            .entry
            .parent()
            .and_then(Path::parent)
            .ok_or(SETUP)?
            .join("index.js"))
    }

    fn load(root: &Path) -> Result<Self, String> {
        serde_json::from_slice(&regular(&root.join("runtime.json"), true)?)
            .map_err(|_| SETUP.into())
    }

    fn save(&self, root: &Path, lease: &fs::File) -> Result<(), String> {
        let mut pending = tempfile::NamedTempFile::new_in(root).map_err(|_| INVALID)?;
        pending
            .write_all(&serde_json::to_vec(self).map_err(|_| INVALID)?)
            .map_err(|_| INVALID)?;
        pending.as_file().sync_all().map_err(|_| INVALID)?;
        pending
            .persist(root.join("runtime.json"))
            .map_err(|_| INVALID)?;
        lease.sync_all().map_err(|_| INVALID.into())
    }

    fn check(&self, root: &Path) -> Result<(), String> {
        for path in [&self.node, &self.entry] {
            if !path.is_absolute()
                || path.starts_with(root)
                || path.canonicalize().map_err(|_| SETUP)?.as_os_str() != path.as_os_str()
                || !path.is_file()
            {
                return Err(SETUP.into());
            }
        }
        if self.node.metadata().map_err(|_| SETUP)?.mode() & 0o111 == 0
            || !self.entry.ends_with("dist/bundle/cli.js")
        {
            return Err(SETUP.into());
        }
        let package = self.entry.ancestors().nth(3).ok_or(SETUP)?;
        let manifest: Value =
            serde_json::from_slice(&regular(&package.join("package.json"), false)?)
                .map_err(|_| SETUP)?;
        if manifest["name"] != "@earendil-works/pi-coding-agent"
            || manifest["version"] != "1.10.0"
            || manifest["bin"]["pi"] != "dist/bundle/cli.js"
        {
            return Err(SETUP.into());
        }
        if let Some(shared) = &self.shared {
            shared.check(root)?;
            let sdk = self.sdk()?;
            if !sdk.is_file() || sdk.canonicalize().map_err(|_| SETUP)? != sdk {
                return Err(SETUP.into());
            }
        }
        Ok(())
    }
}

impl Candidate {
    pub fn current() -> Option<&'static Self> {
        current()
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
    pub(crate) fn node(&self) -> &Path {
        &self.tools.node
    }
    pub(crate) fn entry(&self) -> &Path {
        &self.tools.entry
    }

    pub fn shared_pi(&self) -> bool {
        self.tools.shared.is_some()
    }

    pub(crate) fn agent(&self) -> PathBuf {
        self.tools
            .shared
            .as_ref()
            .map_or_else(|| self.root.join("agent"), |s| s.agent.clone())
    }

    // Selection is explicit and possible only while the candidate is closed.
    // Switching back never opens (or needs to repair) the shared directory.
    pub fn select_pi(root: &Path, agent: Option<&Path>) -> Result<(), String> {
        let lease = candidate_workspace::prepare(root)?;
        let mut tools = Installation::load(root)?;
        tools.shared = agent.map(|path| SharedPi::select(root, path)).transpose()?;
        if tools.shared.is_some() {
            tools.check(root)?;
        }
        tools.save(root, &lease)
    }

    pub fn configure(root: &Path, node: &Path, entry: &Path) -> Result<(), String> {
        let lease = candidate_workspace::prepare(root)?;
        if !node.is_absolute() || !entry.is_absolute() {
            return Err(SETUP.into());
        }
        let tools = Installation {
            node: node.canonicalize().map_err(|_| SETUP)?,
            entry: entry.canonicalize().map_err(|_| SETUP)?,
            shared: if root
                .join("runtime.json")
                .try_exists()
                .map_err(|_| INVALID)?
            {
                Installation::load(root)?.shared
            } else {
                None
            },
        };
        tools.check(root)?;
        let result = Command::new(&tools.node)
            .env_clear()
            .current_dir(root.join("home"))
            .args([
                "-e",
                "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|_| SETUP)?;
        if !result.success() {
            return Err(SETUP.into());
        }
        tools.save(root, &lease)
    }

    pub fn activate(root: &Path, smoke: bool) -> Result<&'static Self, String> {
        let lease = candidate_workspace::prepare(root)?;
        let tools = Installation::load(root)?;
        let profile = Self {
            root: root.into(),
            tools,
            lease,
            smoke,
        };
        profile.check()?;
        ACTIVE.set(profile).map_err(|_| INVALID)?;
        ACTIVE.get().ok_or_else(|| INVALID.to_owned())
    }

    pub(crate) fn check(&self) -> Result<(), String> {
        let pinned = self.lease.metadata().map_err(|_| INVALID)?;
        let now = fs::symlink_metadata(&self.root).map_err(|_| INVALID)?;
        if (now.dev(), now.ino()) != (pinned.dev(), pinned.ino()) {
            return Err(INVALID.into());
        }
        candidate_workspace::check(&self.root)?;
        self.tools.check(&self.root)?;
        if !self.shared_pi() {
            pi::agent_settings::validate_candidate_config(&self.root.join("agent"))?;
        }
        Ok(())
    }

    // A frozen child can survive an abrupt AppKit exit. Preserve the lock
    // across exec so that a second instance cannot race an orphaned writer.
    pub(crate) fn inherit_lease(&self, command: &mut Command) -> Result<(), String> {
        use std::os::{fd::AsRawFd, unix::process::CommandExt};
        let lease = self.lease.try_clone().map_err(|_| INVALID)?;
        // Only change the descriptor in this child. No process-wide window
        // with CLOEXEC unset, nor any allocation or locking after fork.
        unsafe {
            command.pre_exec(move || {
                if libc::fcntl(lease.as_raw_fd(), libc::F_SETFD, 0) == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        Ok(())
    }

    pub fn environment(&self, command: &mut Command) -> Result<(), String> {
        let home = self.root.join("home");
        let path = env::join_paths([
            self.node().parent().ok_or(SETUP)?,
            Path::new("/opt/homebrew/bin"),
            Path::new("/usr/local/bin"),
            Path::new("/usr/bin"),
            Path::new("/bin"),
            Path::new("/usr/sbin"),
            Path::new("/sbin"),
        ])
        .map_err(|_| SETUP)?;
        command
            .env_clear()
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .env("PATH", path)
            .env("LANG", "en_US.UTF-8")
            .env("SHELL", "/bin/sh")
            .env("TMPDIR", self.root.join("tmp"))
            .env("PI_CODING_AGENT_DIR", self.root.join("agent"))
            .env("PI_OFFLINE", "1")
            .env("PI_TELEMETRY", "0")
            .env("OTEL_SDK_DISABLED", "true")
            .env("TAU_GPUI_RUNTIME", "candidate")
            .env("TAU_GPUI_NATIVE_PARENT", std::process::id().to_string());
        self.inherit_lease(command)
    }

    pub(crate) fn pi_command(&self) -> Result<Command, String> {
        self.check()?;
        let mut command = Command::new(self.node());
        self.environment(&mut command)?;
        if let Some(shared) = &self.tools.shared {
            // Reuse Pi's credential stores without running CLI startup migrations.
            // The controller and metadata reader keep their private HOME.
            let home = shared_pi::home(&self.root)?;
            let script = crate::pi_helper::provision_shared_pi(profile::current()?.data_dir())?;
            command
                .env("PI_CODING_AGENT_DIR", &shared.agent)
                .env("HOME", home)
                .env("USERPROFILE", home)
                .arg(script)
                .arg(self.tools.sdk()?);
            return Ok(command);
        }
        command
            .arg(self.entry())
            .arg("--agent-dir")
            .arg(self.root.join("agent"))
            .args([
                "--offline",
                "--no-mcp",
                "--no-extensions",
                "--no-skills",
                "--no-prompt-templates",
                "--no-themes",
                "--no-context-files",
                "--no-approve",
            ]);
        if self.smoke {
            command.args([
                "--no-tools",
                "--provider",
                "tau-replay",
                "--model",
                "tau-live",
            ]);
        }
        Ok(command)
    }

    pub fn login(&self) -> Result<(), String> {
        if self.shared_pi() {
            return Err("Manage sign-in in your usual Pi, not Tau GPUI.".into());
        }
        let mut command = self.pi_command()?;
        let status = command
            .current_dir(self.root.join("home"))
            .env(
                "TERM",
                env::var_os("TERM").unwrap_or_else(|| "xterm-256color".into()),
            )
            .args(["--no-session", "--no-tools"])
            .status()
            .map_err(|_| SETUP)?;
        if status.success() {
            Ok(())
        } else {
            Err("Pi setup did not finish.".into())
        }
    }

    pub(super) fn authorize(&self, command: &str, args: &Value) -> Result<(), String> {
        match command {
            "send_pi" => {
                if matches!(
                    args["request"]["type"].as_str(),
                    Some("switch_session" | "new_session" | "fork" | "clone")
                ) {
                    return Err("Open sessions through the Tau GPUI sidebar.".into());
                }
            }
            "import_project" => {
                candidate_scope::project(
                    &self.root.join("workspace/tau"),
                    Path::new(args["path"].as_str().ok_or(INVALID)?),
                )?;
            }
            "read_model_scope" => self.check()?,
            "start_pi" | "register_session" | "read_saved_transcript" => {
                let project = args["projectPath"].as_str().ok_or(INVALID)?;
                candidate_scope::project(&self.root.join("workspace/tau"), Path::new(project))?;
                if let Some(path) = args["sessionPath"].as_str() {
                    let directory = storage::default_session_dir(project)?;
                    storage::validate_isolated_session_file(
                        &self.root.join("workspace"),
                        path.as_ref(),
                    )?;
                    candidate_scope::session(
                        project,
                        &directory,
                        Path::new(path),
                        command != "register_session",
                    )?;
                }
            }
            _ => {}
        }
        Ok(())
    }
}

impl Runtime {
    pub fn candidate(emit: Arc<dyn Fn(Value) + Send + Sync>) -> Result<Self, String> {
        let candidate = current().ok_or(INVALID)?;
        candidate.check()?;
        let root = candidate.root.join("workspace");
        profile::initialize_isolated(&root, true)?;
        storage::invoke(
            "validate_isolated_workspace",
            serde_json::json!({"root": root}),
        )?;
        Ok(Self {
            pi: pi::RuntimeHost::new(emit),
            root,
            loopback: None,
            _lease: candidate.lease.try_clone().map_err(|_| INVALID)?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn an_unreaped_worker_keeps_the_profile_exclusive_after_exec() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().canonicalize().unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let candidate = Candidate {
            lease: candidate_workspace::prepare(&root).unwrap(),
            root: root.clone(),
            tools: Installation {
                node: "/bin/sh".into(),
                entry: "/unused".into(),
                shared: None,
            },
            smoke: true,
        };
        let mut command = Command::new("/bin/sh");
        candidate.environment(&mut command).unwrap();
        let mut worker = command
            .args(["-c", "read answer"])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        drop(command);
        drop(candidate);
        let blocked = candidate_workspace::prepare(&root).is_err();
        drop(worker.stdin.take());
        worker.wait().unwrap();
        assert!(blocked);
        assert!(candidate_workspace::prepare(&root).is_ok());
    }
}
