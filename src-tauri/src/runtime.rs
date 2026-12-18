//! GPUI dispatches the same Pi and storage operations as the Tauri wrappers.
//! Only the fixture build includes the preview's filesystem and SSH policies.
#[cfg(not(tau_isolated))]
mod attachment_input;
#[cfg(not(tau_isolated))]
mod attachment_store;
#[cfg(tau_isolated)]
pub(crate) mod loopback;
#[cfg(not(tau_isolated))]
mod preview;
#[cfg(tau_isolated)]
mod projects;

use crate::{pi, profile, storage};
use serde_json::Value;
#[cfg(tau_isolated)]
use std::env;
use std::{path::PathBuf, sync::Arc};

pub struct Runtime {
    pi: pi::RuntimeHost,
    root: PathBuf,
    #[cfg(tau_isolated)]
    loopback: Option<loopback::Loopback>,
    #[cfg(not(tau_isolated))]
    attachments: attachment_store::Store,
    _lease: std::fs::File,
}

#[cfg(tau_isolated)]
fn directory(name: &str) -> Result<PathBuf, String> {
    let path = env::var_os(name).map(PathBuf::from).unwrap_or_default();
    if !path.is_absolute() || !path.is_dir() {
        return Err(format!("Missing isolated directory: {name}"));
    }
    path.canonicalize()
        .map_err(|_| format!("Cannot resolve {name}"))
}

#[cfg(tau_isolated)]
fn inside(root: &std::path::Path, path: &std::path::Path) -> bool {
    storage::validate_isolated_path(root, path).is_ok() && path.exists()
}

#[cfg(tau_isolated)]
fn local_session_path_is_safe(root: &std::path::Path, command: &str, value: &Value) -> bool {
    match value {
        Value::Null => command == "start_pi",
        Value::String(path) => {
            let path = std::path::Path::new(path);
            // Registration treats relative strings as advisory identities and
            // discovers the real JSONL file in the trusted session directory.
            (command == "register_session" && !path.is_absolute())
                || storage::validate_isolated_session_file(root, path).is_ok()
        }
        _ => false,
    }
}

impl Runtime {
    /// GPUI-specific window preferences, text drafts and attachment checkpoints.
    #[cfg(not(tau_isolated))]
    pub fn desktop_directory() -> Result<PathBuf, String> {
        Ok(profile::current()?.data_dir().join("gpui"))
    }

    #[cfg(not(tau_isolated))]
    pub fn desktop(emit: Arc<dyn Fn(Value) + Send + Sync>) -> Result<Self, String> {
        use std::os::unix::fs::DirBuilderExt;
        let root = Self::desktop_directory()?;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&root)
            .map_err(|_| "Cannot create the GPUI draft folder.")?;
        let lease = std::fs::File::open(&root).map_err(|_| "Cannot open the GPUI draft folder.")?;
        lease
            .try_lock()
            .map_err(|_| "Tau GPUI is already running.")?;
        Ok(Self {
            pi: pi::RuntimeHost::new(emit),
            root,
            attachments: attachment_store::Store::default(),
            _lease: lease,
        })
    }

    #[cfg(tau_isolated)]
    pub fn isolated(emit: Arc<dyn Fn(Value) + Send + Sync>) -> Result<Self, String> {
        let root = directory("TAU_GPUI_TEST_ROOT")?;
        if !root
            .file_name()
            .is_some_and(|name| name.to_string_lossy().starts_with("tau-gpui-real-pi-"))
            || env::var("PI_OFFLINE").as_deref() != Ok("1")
            || env::var_os("PI_CODING_AGENT_SESSION_DIR").is_some()
        {
            return Err("The test profile must be private and offline.".into());
        }
        for key in ["HOME", "TMPDIR", "PI_CODING_AGENT_DIR"] {
            if !inside(&root, &directory(key)?) {
                return Err(format!("{key} is not isolated."));
            }
        }
        if !pi::resolve_pi_binary().is_some_and(|path| inside(&root, &path)) {
            return Err("The test launcher is not isolated.".into());
        }
        // Hold the runner directory exclusively until every backend worker exits.
        let lease = std::fs::File::open(&root).map_err(|_| "Cannot open test profile.")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let meta = lease
                .metadata()
                .map_err(|_| "Cannot verify test profile.")?;
            if meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
                return Err("The test profile is not private.".into());
            }
        }
        lease
            .try_lock()
            .map_err(|_| "The test profile is already in use.")?;
        let loopback = if loopback::enabled() {
            Some(loopback::Loopback::from_env()?)
        } else {
            None
        };
        let root = root.join("workspace");
        profile::initialize_isolated(&root, env::var("TAU_GPUI_RESUME").as_deref() == Ok("1"))?;
        storage::invoke(
            "validate_isolated_workspace",
            serde_json::json!({"root": root}),
        )?;
        // A picker preview can explicitly start without an imported remote.
        if let Some(fixture) = loopback
            .as_ref()
            .filter(|_| env::var("TAU_GPUI_LOOPBACK_SEED").as_deref() != Ok("0"))
        {
            let workspace = storage::invoke("load_workspace", Value::Null)?;
            let present = workspace["projects"].as_array().is_some_and(|projects| {
                projects
                    .iter()
                    .any(|project| project["connectionString"] == "tau-loopback")
            });
            if !present {
                let imported = storage::invoke(
                    "import_remote_project",
                    serde_json::json!({
                        "connectionString": "tau-loopback",
                        "host": "loopback",
                        "workingDirectory": fixture.project(),
                    }),
                )?;
                storage::invoke(
                    "set_active_project",
                    serde_json::json!({"path": imported["project"]["path"]}),
                )?;
            }
        }
        Ok(Self {
            pi: pi::RuntimeHost::new(emit),
            root,
            loopback,
            _lease: lease,
        })
    }

    // In the isolated Linux runner the launching thread owns the child
    // (UI thread for Bun, the corresponding runtime lane for Pi/SSH).
    // Even a frozen child must not retain a profile after a native crash.
    #[cfg(target_os = "linux")]
    pub fn bind_child_lifetime(command: &mut std::process::Command) {
        use std::os::unix::process::CommandExt;
        let parent = std::process::id();
        // Only process-local syscalls between fork and exec. Check the parent
        // again to cover death between fork and installing the signal.
        unsafe {
            command.pre_exec(move || {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::getppid() as u32 != parent {
                    return Err(std::io::Error::from_raw_os_error(libc::ECHILD));
                }
                Ok(())
            });
        }
    }

    /// Abort helper work before the backend waits for its blocking lanes.
    pub fn shutdown(&self) {
        self.pi.shutdown();
    }

    pub fn recovery_directory(&self) -> PathBuf {
        #[cfg(tau_isolated)]
        return self.root.join("tau");
        #[cfg(not(tau_isolated))]
        self.root.clone()
    }

    #[cfg(not(tau_isolated))]
    pub fn invoke(&self, command: &str, args: Value) -> Result<Value, Value> {
        match command {
            "gpui_attachment_input" => attachment_input::invoke(args),
            "gpui_attachment_store" => {
                self.attachments
                    .invoke_leased(&self.root, &self._lease, args)
            }
            "gpui_file_preview" => preview::invoke(args),
            "read_pi_frontend_revision"
            | "claim_pi_frontend"
            | "start_pi"
            | "start_pi_remote"
            | "send_pi"
            | "stop_pi"
            | "agent_settings_request"
            | "agent_settings_close"
            | "agent_settings_cancel"
            | "agent_settings_auth_poll"
            | "agent_settings_auth_reply"
            | "agent_settings_auth_open" => self.pi.invoke(command, args),
            _ => storage::invoke(command, args).map_err(Value::String),
        }
    }

    /// Run off the foreground thread. Like Tauri, return structured errors (in
    /// particular ownership conflicts) to the controller, not just strings.
    #[cfg(tau_isolated)]
    pub fn invoke(&self, command: &str, args: Value) -> Result<Value, Value> {
        // Validate raw registry records before any snapshot or remote read can use them.
        if (self.loopback.is_some()
            && !matches!(
                command,
                "send_pi"
                    | "stop_pi"
                    | "claim_pi_frontend"
                    | "read_pi_frontend_revision"
                    | "cancel_saved_transcript"
            ))
            || matches!(
                command,
                "load_workspace"
                    | "gpui_local_projects"
                    | "import_project"
                    | "remove_project"
                    | "set_active_session"
                    | "set_active_project"
                    | "set_project_collapsed"
                    | "register_session"
                    | "read_saved_transcript"
                    | "archive_session"
                    | "unarchive_session"
                    | "rename_project"
                    | "reorder_projects"
            )
        {
            storage::invoke(
                "validate_isolated_workspace",
                serde_json::json!({"root": self.root}),
            )
            .map_err(|_| {
                Value::String(
                    "The isolated workspace is unsafe or unavailable. Relaunch the preview.".into(),
                )
            })?;
        }
        match command {
            "gpui_local_projects" => {
                return serde_json::to_value(
                    projects::local_projects(&self.recovery_directory()).map_err(Value::String)?,
                )
                .map_err(|_| Value::String("Cannot read isolated projects.".into()));
            }
            "import_project" => {
                let path = args["path"].as_str().unwrap_or_default();
                projects::validate_import(&self.recovery_directory(), path.as_ref())
                    .map_err(Value::String)?;
            }
            "remove_project" => {
                let path = args["path"].as_str().unwrap_or_default();
                if storage::registered_project(path)?.is_none() {
                    return Err("The project is no longer imported in Tau.".into());
                }
            }
            "probe_remote_project"
            | "list_remote_directories"
            | "import_remote_project"
            | "forget_ssh_destination"
                if self.loopback.is_some() =>
            {
                let fixture = self
                    .loopback
                    .as_ref()
                    .ok_or_else(|| Value::String("The loopback fixture is unavailable.".into()))?;
                let active = loopback::Loopback::from_env().map_err(Value::String)?;
                if active.project() != fixture.project() {
                    return Err("The loopback profile changed; relaunch the preview.".into());
                }
                fixture
                    .project_command(command, &args)
                    .map_err(Value::String)?;
                return if matches!(command, "probe_remote_project" | "list_remote_directories") {
                    // Probe the fixture project, never the remote login home. Do not
                    // expose parent/sibling navigation or untrusted host metadata.
                    let listing = storage::invoke(
                        "list_remote_directories",
                        serde_json::json!({
                            "connectionString": "tau-loopback",
                            "workingDirectory": fixture.project(),
                        }),
                    )
                    .map_err(|_| {
                        Value::String("Cannot read the loopback project. Try again.".into())
                    })?;
                    fixture.scoped_listing(&listing).map_err(Value::String)
                } else {
                    storage::invoke(command, args).map_err(|_| {
                        Value::String(
                            if command == "import_remote_project" {
                                "Cannot import the loopback project. Try again."
                            } else {
                                "Cannot forget the loopback connection. Try again."
                            }
                            .into(),
                        )
                    })
                };
            }
            "start_pi_remote" | "read_remote_model_scope" if self.loopback.is_some() => {
                let fixture = self.loopback.as_ref().expect("checked fixture");
                let active = loopback::Loopback::from_env().map_err(Value::String)?;
                if active.project() != fixture.project() {
                    return Err("The loopback profile changed; relaunch the preview.".into());
                }
                if command == "start_pi_remote" {
                    fixture.start(&args).map_err(Value::String)?;
                } else if args["connectionString"] != "tau-loopback" {
                    return Err("The connection is outside the test profile.".into());
                }
                return if command == "start_pi_remote" {
                    self.pi.invoke(command, args)
                } else {
                    storage::invoke(command, args).map_err(Value::String)
                };
            }
            "start_pi" | "register_session" | "read_saved_transcript" => {
                let project = args["projectPath"].as_str().unwrap_or_default();
                let path = std::path::Path::new(project);
                if !inside(&self.root, path) && (command == "start_pi" || self.loopback.is_none()) {
                    return Err("The session is outside the test profile.".into());
                }
                let record = storage::registered_project(project)?;
                let valid_remote = command != "start_pi"
                    && record.as_ref().is_some_and(|record| {
                        self.loopback.as_ref().is_some_and(|fixture| {
                            fixture.record(record)
                                && args["sessionPath"]
                                    .as_str()
                                    .is_some_and(|path| fixture.session(path))
                        })
                    });
                let valid_local = inside(&self.root, path)
                    && path.is_dir()
                    && record.is_some_and(|record| record.remote.is_none())
                    && local_session_path_is_safe(&self.root, command, &args["sessionPath"]);
                if !valid_remote && !valid_local {
                    return Err("The session is outside the test profile.".into());
                }
                if command == "start_pi" {
                    storage::invoke("validate_isolated_workspace", serde_json::json!({"root": self.root}))
                        .map_err(|_| Value::String(
                            "The isolated workspace is unsafe or unavailable. Relaunch the preview.".into()
                        ))?;
                }
            }
            _ => {}
        }
        match command {
            "read_pi_frontend_revision"
            | "claim_pi_frontend"
            | "start_pi"
            | "send_pi"
            | "stop_pi"
            | "agent_settings_request"
            | "agent_settings_close"
            | "agent_settings_cancel" => self.pi.invoke(command, args),
            "load_workspace"
            | "read_model_scope"
            | "set_active_session"
            | "set_active_project"
            | "set_project_collapsed"
            | "register_session"
            | "read_saved_transcript"
            | "cancel_saved_transcript"
            | "archive_session"
            | "unarchive_session"
            | "rename_project"
            | "reorder_projects" => storage::invoke(command, args).map_err(Value::String),
            "import_project" | "remove_project" => storage::invoke(command, args).map_err(|_| {
                Value::String(
                    if command == "import_project" {
                        "Cannot import this project. Check the isolated project and try again."
                    } else {
                        "Cannot remove this project. Try again."
                    }
                    .into(),
                )
            }),
            _ => Err("Command not enabled in the isolated profile.".into()),
        }
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(all(test, not(tau_isolated)))]
#[test]
fn desktop_mutations_use_the_existing_tau_registries() {
    use serde_json::json;
    use std::fs;
    let profile = profile::current().unwrap();
    let base = profile
        .temporary_root()
        .expect("tests must not use real data");
    fs::create_dir(base.join("existing")).unwrap();
    let project = base.join("existing").canonicalize().unwrap();
    let session_dir = profile.session_dir(project.to_str().unwrap(), base);
    fs::create_dir_all(&session_dir).unwrap();
    let path = session_dir.join("saved.jsonl");
    fs::write(&path, b"{\"type\":\"session\",\"id\":\"saved\"}\n").unwrap();
    let registry = session_dir.join(".tau.json");
    fs::write(
        &registry,
        json!({"version":1,"activeSessionId":"saved","sessions":[
            {"id":"saved","path":path,"name":"Earlier","archived":false}
        ]})
        .to_string(),
    )
    .unwrap();
    let open = || Runtime::desktop(Arc::new(|_| panic!("no Pi expected")));
    let runtime = open().unwrap();
    assert!(open().is_err());
    assert!(runtime.invoke("gpui_local_projects", json!({})).is_err());
    let link = base.join("linked");
    std::os::unix::fs::symlink(&project, &link).unwrap();
    let row = runtime
        .invoke("import_project", json!({"path":link}))
        .unwrap();
    assert_eq!(row["path"], json!(project));
    assert_eq!(row["sessions"][0]["id"], "saved");
    assert_eq!(row["sessions"][0]["selected"], true);
    runtime
        .invoke(
            "rename_project",
            json!({"path":project, "name":"Shared name"}),
        )
        .unwrap();
    runtime
        .invoke(
            "archive_session",
            json!({"projectPath":project,"sessionId":"saved"}),
        )
        .unwrap();
    drop(runtime);
    let read = |p| serde_json::from_slice::<Value>(&fs::read(p).unwrap()).unwrap();
    assert_eq!(
        read(profile.data_dir().join("projects.json"))["projects"][0]["name"],
        "Shared name"
    );
    assert_eq!(read(registry)["sessions"][0]["archived"], true);
    assert!(!session_dir.join(".tau-dev.json").exists());
    let workspace = open().unwrap().invoke("load_workspace", json!({})).unwrap();
    assert_eq!(workspace["projects"][0]["sessions"][0]["archived"], true);
}

#[cfg(all(test, tau_isolated))]
mod tests {
    use super::*;

    #[test]
    fn preview_rejects_unavailable_commands_before_dispatch() {
        let root = tempfile::tempdir().unwrap();
        let runtime = Runtime {
            pi: pi::RuntimeHost::new(Arc::new(|_| panic!("unexpected Pi event"))),
            root: root.path().to_owned(),
            loopback: None,
            _lease: std::fs::File::open(root.path()).unwrap(),
        };
        for command in [
            "start_pi_remote",
            "probe_remote_project",
            "read_remote_model_scope",
            "import_remote_project",
            "forget_ssh_destination",
            "list_remote_directories",
            "agent_settings_delete",
            "agent_settings_auth_poll",
            "agent_settings_auth_reply",
            "agent_settings_auth_open",
            "read_admin_mode",
            "unknown_command",
        ] {
            assert_eq!(
                runtime.invoke(command, serde_json::json!({})),
                Err(Value::String(
                    "Command not enabled in the isolated profile.".into()
                )),
                "{command}"
            );
        }
        let outside = root.path().parent().unwrap();
        assert_eq!(
            runtime.invoke("start_pi", serde_json::json!({"projectPath": outside})),
            Err(Value::String(
                "The session is outside the test profile.".into()
            ))
        );
    }

    #[test]
    fn explicit_local_launch_validates_existing_files_but_allows_new_sessions() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().canonicalize().unwrap();
        let path = root.join("saved.jsonl");
        let value = serde_json::json!(path);
        assert!(local_session_path_is_safe(&root, "start_pi", &Value::Null));
        assert!(local_session_path_is_safe(&root, "start_pi", &value));
        assert!(local_session_path_is_safe(
            &root,
            "register_session",
            &value
        ));
        assert!(local_session_path_is_safe(
            &root,
            "register_session",
            &serde_json::json!("saved")
        ));
        assert!(!local_session_path_is_safe(
            &root,
            "start_pi",
            &serde_json::json!("saved")
        ));
        assert!(!local_session_path_is_safe(
            &root,
            "start_pi",
            &serde_json::json!(root)
        ));
        std::fs::write(&path, b"synthetic").unwrap();
        assert!(local_session_path_is_safe(&root, "start_pi", &value));
        #[cfg(unix)]
        {
            let alias = root.join("alias.jsonl");
            std::fs::hard_link(&path, &alias).unwrap();
            assert!(!local_session_path_is_safe(&root, "start_pi", &value));
            assert!(!local_session_path_is_safe(
                &root,
                "register_session",
                &value
            ));
            std::fs::remove_file(&alias).unwrap();
            std::os::unix::fs::symlink(&path, &alias).unwrap();
            assert!(!local_session_path_is_safe(
                &root,
                "start_pi",
                &serde_json::json!(alias)
            ));
        }
    }

    #[test]
    fn rejects_siblings_and_symlink_escapes() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let inner = root.join("workspace");
        std::fs::create_dir(&inner).unwrap();
        assert!(inside(&root, &inner));
        assert!(!inside(&inner, &root));
        assert!(!inside(&inner, &inner));
        assert!(!inside(&root, &inner.join("missing")));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&root, inner.join("escape")).unwrap();
            assert!(!inside(&inner, &inner.join("escape")));
        }
    }
}
