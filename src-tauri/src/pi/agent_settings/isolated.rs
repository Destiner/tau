//! Isolated preview and dedicated candidate settings adapters. Never resolve a
//! login shell, execute a launcher shim, or accept caller-selected installations.
use super::*;
use serde_json::{json, Value};
use std::{
    env, fs,
    path::{Path, PathBuf},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Args {
    owner_id: String,
    settings_id: String,
    request: Option<SettingsRequest>,
    operation_id: Option<String>,
    #[serde(rename = "telemetryContext")]
    _context: Option<serde::de::IgnoredAny>,
}

fn unsupported() -> SettingsError {
    SettingsError {
        code: ErrorCode::Unsupported,
    }
}

impl AgentSettingsState {
    pub(in crate::pi) fn invoke(
        &self,
        pi: &PiState,
        command: &str,
        args: Value,
    ) -> Result<Value, Value> {
        let result = serde_json::from_value(args)
            .map_err(|_| unsupported())
            .and_then(|args| self.dispatch(pi, command, args));
        match result {
            Err(error) if command == "agent_settings_request" => {
                Ok(json!(SettingsReply::Error { error }))
            }
            other => other.map_err(|error| json!(error)),
        }
    }

    fn dispatch(&self, pi: &PiState, command: &str, args: Args) -> SettingsResult<Value> {
        let owner = &args.owner_id;
        let settings = &args.settings_id;
        match (command, args.request, args.operation_id) {
            ("agent_settings_request", Some(request), None) => {
                if !matches!(
                    request,
                    SettingsRequest::Read {} | SettingsRequest::SetModels { .. }
                ) {
                    return Err(unsupported());
                }
                #[cfg(unix)]
                if crate::Candidate::current().is_some_and(crate::Candidate::shared_pi)
                    && !matches!(request, SettingsRequest::Read {})
                {
                    return Err(unsupported());
                }
                let op = begin_request(self, pi, owner, settings, &request)?;
                let _cancel = CancelOnDrop(op.clone());
                op.wait();
                Ok(json!(terminal_reply(self, pi, owner, settings, &op)))
            }
            ("agent_settings_cancel", None, Some(id)) => {
                let op = owned_operation(self, pi, owner, settings, &id)?;
                op.cancel();
                op.wait();
                cancellation_result(&op)?;
                Ok(Value::Null)
            }
            ("agent_settings_close", None, None) => {
                if let Some(op) = closing_operation(self, pi, owner, settings)? {
                    op.cancel();
                    op.wait();
                    remove_finished(self, settings, &op)?;
                }
                Ok(Value::Null)
            }
            _ => Err(unsupported()),
        }
    }

    pub(in crate::pi) fn retire_stale(&self, pi: &PiState) {
        let stale = {
            let Ok(manager) = self.inner.lock() else {
                return;
            };
            manager
                .operations
                .iter()
                .filter_map(|(id, op)| {
                    if active(&pi.inner, &op.owner_id, op.ownership_revision) {
                        return None;
                    }
                    op.cancel();
                    Some((id.clone(), op.clone()))
                })
                .collect::<Vec<_>>()
        };
        for (id, op) in stale {
            op.wait();
            let _ = remove_finished(self, &id, &op);
        }
    }
}

fn absolute(key: &str) -> SettingsResult<PathBuf> {
    env::var_os(key)
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .ok_or_else(unsupported)
}

fn physical(path: &Path) -> bool {
    path.canonicalize().as_deref().ok() == Some(path)
}

fn regular(path: &Path) -> SettingsResult<fs::Metadata> {
    let meta = fs::symlink_metadata(path).map_err(|_| unsupported())?;
    if !meta.is_file() || meta.len() > OUTPUT_LIMIT as u64 {
        return Err(unsupported());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(unsupported());
        }
    }
    Ok(meta)
}

fn absent(path: &Path) -> bool {
    matches!(fs::symlink_metadata(path), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
}

fn check_agent(agent: &Path) -> SettingsResult<()> {
    if !agent.is_dir() || !physical(agent) {
        return Err(unsupported());
    }
    // Even a read asks Pi to resolve configured resources. The fixture has no
    // installed packages or user resource trees; don't traverse outside it.
    for name in ["extensions", "skills", "prompts", "themes"] {
        let path = agent.join(name);
        if absent(&path) {
            continue;
        }
        if !physical(&path) || !fs::read_dir(path).is_ok_and(|mut dir| dir.next().is_none()) {
            return Err(unsupported());
        }
    }
    for name in ["mcp.json", "mcp-auth.json", "auth.json"] {
        let path = agent.join(name);
        // Pi can initialize an empty store when starting RPC.
        if !absent(&path)
            && (regular(&path)?.len() > 3
                || !fs::read_to_string(path).is_ok_and(|v| v.trim() == "{}"))
        {
            return Err(unsupported());
        }
    }
    regular(&agent.join("models.json"))?;
    let settings = agent.join("settings.json");
    regular(&settings)?;
    let data = fs::read(settings).map_err(|_| unsupported())?;
    let config: serde_json::Map<String, Value> =
        serde_json::from_slice(&data).map_err(|_| SettingsError {
            code: ErrorCode::InvalidConfig,
        })?;
    for key in ["packages", "extensions", "skills", "prompts", "themes"] {
        if config
            .get(key)
            .is_some_and(|value| !value.as_array().is_some_and(Vec::is_empty))
        {
            return Err(unsupported());
        }
    }
    Ok(())
}

// Match only the runner's literal, quoted exec line. Never parse the shell
// script for executable paths or forward its arguments to the helper.
fn verify_launcher(launcher: &Path, node: &Path, entry: &Path) -> SettingsResult<()> {
    let quote = |path: &Path| -> SettingsResult<String> {
        let value = path.to_str().ok_or_else(unsupported)?;
        if !identity(value) {
            return Err(unsupported());
        }
        Ok(format!("'{}'", value.replace('\'', "'\\''")))
    };
    let prefix = format!("exec {} {} \"$@\" --offline ", quote(node)?, quote(entry)?);
    regular(launcher)?;
    let script = fs::read_to_string(launcher).map_err(|_| unsupported())?;
    if !script
        .lines()
        .last()
        .is_some_and(|line| line.starts_with(&prefix))
    {
        return Err(unsupported());
    }
    Ok(())
}

pub(super) fn prepare_command() -> SettingsResult<(Command, tempfile::TempDir)> {
    #[cfg(unix)]
    if let Some(candidate) = crate::runtime::candidate::current() {
        candidate.check().map_err(|_| unsupported())?;
        let (mut command, cwd) = prepare_candidate_command(
            candidate.root(),
            candidate.node(),
            candidate.entry(),
            &candidate.agent(),
        )?;
        if candidate.shared_pi() {
            command.arg("--shared-read");
        }
        candidate
            .inherit_lease(&mut command)
            .map_err(|_| unsupported())?;
        return Ok((command, cwd));
    }
    let root = absolute("TAU_GPUI_TEST_ROOT")?;
    let agent = root.join("agent");
    let tmp = root.join("tmp");
    let launcher = root.join("pi");
    if env::var("TAU_GPUI_RUNTIME").as_deref() != Ok("isolated")
        || env::var("PI_OFFLINE").as_deref() != Ok("1")
        || !physical(&root)
        || crate::profile::current()
            .map_err(|_| unsupported())?
            .data_dir()
            != root.join("workspace/tau")
        || absolute("PI_CODING_AGENT_DIR")? != agent
        || absolute("TMPDIR")? != tmp
        || !physical(&tmp)
        || absolute("TAU_PI_PATH")? != launcher
        || !physical(&launcher)
    {
        return Err(unsupported());
    }
    check_agent(&agent)?;
    let node = absolute("TAU_NODE_PATH")?;
    let entry = absolute("TAU_GPUI_PI_ENTRY")?;
    // installationFor in the embedded helper checks the package manifest,
    // bin, SDK, exact version and installation fingerprint before SDK import.
    if !entry.ends_with("dist/bundle/cli.js")
        || !entry.is_file()
        || !environment::is_executable_file(&node)
        || [&entry, &node]
            .iter()
            .any(|path| path.canonicalize().map_or(true, |p| p.starts_with(&root)))
    {
        return Err(unsupported());
    }
    verify_launcher(&launcher, &node, &entry)?;
    let cwd = tempfile::Builder::new()
        .prefix("tau-agent-settings-")
        .tempdir_in(tmp)
        .map_err(|_| SettingsError::failed())?;
    let mut command = helper_command(cwd.path(), &node, &entry, &agent)?;
    command
        .env("TAU_AGENT_SETTINGS_FIXTURE_ROOT", &root)
        .env("HOME", cwd.path())
        .env("USERPROFILE", cwd.path())
        .env("TMPDIR", cwd.path())
        .env("PI_OFFLINE", "1")
        .env("PI_TELEMETRY", "0");
    #[cfg(target_os = "linux")]
    crate::Runtime::bind_child_lifetime(&mut command);
    Ok((command, cwd))
}

// Candidate settings use the real SDK, never the preview fixture adapter.
#[cfg(unix)]
fn prepare_candidate_command(
    root: &Path,
    node: &Path,
    entry: &Path,
    agent: &Path,
) -> SettingsResult<(Command, tempfile::TempDir)> {
    let tmp = root.join("tmp");
    let home = root.join("home");
    if !root.is_absolute()
        || !physical(root)
        || crate::profile::current()
            .map_err(|_| unsupported())?
            .data_dir()
            != root.join("workspace/tau")
        || [agent, &tmp, &home]
            .iter()
            .any(|path| !path.is_dir() || !physical(path))
        || !node.is_absolute()
        || !entry.is_absolute()
        || !physical(node)
        || !physical(entry)
        || node.starts_with(root)
        || entry.starts_with(root)
        || !environment::is_executable_file(node)
        || !entry.is_file()
        || !entry.ends_with("dist/bundle/cli.js")
    {
        return Err(unsupported());
    }
    let cwd = tempfile::Builder::new()
        .prefix("tau-agent-settings-")
        .tempdir_in(&tmp)
        .map_err(|_| SettingsError::failed())?;
    // env_clear also drops helper_command's profile variable: restore it explicitly.
    // Arguments, working directory, pipes and process-group setup remain intact.
    let mut command = helper_command(cwd.path(), node, entry, agent)?;
    command
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("TMPDIR", &tmp)
        .env("PI_CODING_AGENT_DIR", agent)
        .env("PI_OFFLINE", "1")
        .env("PI_TELEMETRY", "0")
        .env("TAU_GPUI_RUNTIME", "candidate")
        .env("TAU_GPUI_TEST_ROOT", root);
    Ok((command, cwd))
}

#[cfg(any(unix, test))]
fn executable_config(value: &Value) -> bool {
    match value {
        Value::String(value) => value.trim_start().starts_with('!'),
        Value::Array(values) => values.iter().any(executable_config),
        Value::Object(values) => values.values().any(executable_config),
        _ => false,
    }
}

#[cfg(any(unix, test))]
pub(super) fn check_candidate_agent(agent: &Path) -> SettingsResult<()> {
    // The candidate has no resource/package or MCP management surface. Reject
    // discovery inputs rather than letting a settings read resolve them.
    for name in ["extensions", "skills", "prompts", "themes"] {
        let path = agent.join(name);
        if !absent(&path)
            && (!physical(&path) || !fs::read_dir(path).is_ok_and(|mut dir| dir.next().is_none()))
        {
            return Err(unsupported());
        }
    }
    for name in [
        "settings.json",
        "models.json",
        "auth.json",
        "mcp.json",
        "mcp-auth.json",
    ] {
        let path = agent.join(name);
        if absent(&path) {
            continue;
        }
        regular(&path)?;
        let config: Value = serde_json::from_slice(&fs::read(&path).map_err(|_| unsupported())?)
            .map_err(|_| SettingsError {
                code: ErrorCode::InvalidConfig,
            })?;
        if !config.is_object() || executable_config(&config) {
            return Err(unsupported());
        }
        if matches!(name, "mcp.json" | "mcp-auth.json")
            && !config.as_object().is_some_and(serde_json::Map::is_empty)
        {
            return Err(unsupported());
        }
        if name == "settings.json" {
            for key in ["packages", "extensions", "skills", "prompts", "themes"] {
                if config
                    .get(key)
                    .is_some_and(|value| !value.as_array().is_some_and(Vec::is_empty))
                {
                    return Err(unsupported());
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_overtaking_a_queued_request_prevents_read_and_mutation_start() {
        let state = AgentSettingsState::default();
        let pi = PiState::default();
        let owner = uuid::Uuid::new_v4().to_string();
        let settings = uuid::Uuid::new_v4().to_string();
        crate::pi::claim_pi_frontend_inner(&pi.inner, owner.clone(), 0).unwrap();
        assert_eq!(
            state.invoke(
                &pi,
                "agent_settings_close",
                json!({
                    "ownerId": owner, "settingsId": settings
                })
            ),
            Ok(Value::Null)
        );
        for request in [
            SettingsRequest::Read {},
            SettingsRequest::SetModels {
                target_id: "fixture-target".into(),
                revision: "fixture-revision".into(),
                models: vec![],
            },
        ] {
            let result = state.start(owner.clone(), settings.clone(), 1, &request);
            assert!(matches!(
                result,
                Err(SettingsError {
                    code: ErrorCode::Cancelled
                })
            ));
        }
        assert!(state.inner.lock().unwrap().operations.is_empty());
        // The same id in a different claim is not closed by an old claim.
        let (op, _) = state
            .start(owner, settings, 2, &SettingsRequest::Read {})
            .unwrap_or_else(|_| panic!("new claim"));
        op.finish(Err(SettingsError::cancelled()));
    }

    #[test]
    fn tombstone_budget_is_bounded_and_exhaustion_never_reopens_old_ids() {
        let state = AgentSettingsState::default();
        let pi = PiState::default();
        let owner = uuid::Uuid::new_v4().to_string();
        let first = uuid::Uuid::new_v4().to_string();
        crate::pi::claim_pi_frontend_inner(&pi.inner, owner.clone(), 0).unwrap();
        for index in 0..=CLOSED_SETTINGS_LIMIT {
            let settings = if index == 0 {
                first.clone()
            } else {
                uuid::Uuid::new_v4().to_string()
            };
            assert_eq!(
                state.invoke(
                    &pi,
                    "agent_settings_close",
                    json!({
                        "ownerId": owner, "settingsId": settings
                    })
                ),
                Ok(Value::Null)
            );
        }
        {
            let manager = state.inner.lock().unwrap();
            assert_eq!(manager.closed_settings.len(), CLOSED_SETTINGS_LIMIT);
        }
        for settings in [first, uuid::Uuid::new_v4().to_string()] {
            assert!(matches!(
                state.start(owner.clone(), settings, 1, &SettingsRequest::Read {}),
                Err(SettingsError {
                    code: ErrorCode::Cancelled
                })
            ));
        }
    }

    #[test]
    fn shutdown_rejects_queued_starts_and_cancels_existing_helpers() {
        let state = AgentSettingsState::default();
        let owner = uuid::Uuid::new_v4().to_string();
        let settings = uuid::Uuid::new_v4().to_string();
        let (op, _) = state
            .start(
                owner.clone(),
                settings.clone(),
                1,
                &SettingsRequest::Read {},
            )
            .unwrap_or_else(|_| panic!("start"));
        let worker = op.clone();
        let helper = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(1);
            while !worker.cancel.load(Ordering::Acquire) && Instant::now() < deadline {
                thread::sleep(POLL);
            }
            let cancelled = worker.cancel.load(Ordering::Acquire);
            worker.finish(Err(SettingsError::cancelled()));
            cancelled
        });
        state.shutdown();
        assert!(helper.join().unwrap());
        assert!(op.cancel.load(Ordering::Acquire));
        assert!(matches!(
            state.start(owner, settings, 1, &SettingsRequest::Read {}),
            Err(SettingsError {
                code: ErrorCode::Cancelled
            })
        ));
    }

    #[test]
    fn completed_results_are_private_to_one_claim_and_cancel_does_not_promise_rollback() {
        let state = AgentSettingsState::default();
        let pi = PiState::default();
        let owner = uuid::Uuid::new_v4().to_string();
        let settings = uuid::Uuid::new_v4().to_string();
        crate::pi::claim_pi_frontend_inner(&pi.inner, owner.clone(), 0).unwrap();
        let request = SettingsRequest::SetModels {
            target_id: "target".into(),
            revision: "revision".into(),
            models: vec![],
        };
        let (op, _) = state
            .start(owner.clone(), settings.clone(), 1, &request)
            .unwrap_or_else(|_| panic!("start"));
        let snapshot = json!({
            "targetId":"target", "revision":"next", "version":"1.10.0",
            "providers":[], "models":[], "enabledModels":[], "servers":[],
            "packages":[], "errors":{}
        });
        op.finish(Ok(serde_json::from_value(snapshot.clone()).unwrap()));
        state.retire_stale(&pi);
        assert_eq!(
            json!(terminal_reply(&state, &pi, &owner, &settings, &op)),
            json!({"kind":"snapshot","snapshot":snapshot})
        );
        assert_eq!(
            state.invoke(
                &pi,
                "agent_settings_cancel",
                json!({
                    "ownerId":owner, "settingsId":settings, "operationId":op.id
                })
            ),
            Err(json!({"code":"unconfirmed"}))
        );
        crate::pi::claim_pi_frontend_inner(&pi.inner, uuid::Uuid::new_v4().to_string(), 1).unwrap();
        state.retire_stale(&pi);
        assert!(state.inner.lock().unwrap().operations.is_empty());
        assert_eq!(
            json!(terminal_reply(&state, &pi, &owner, &settings, &op)),
            json!({"kind":"error","error":{"code":"cancelled"}})
        );
    }

    #[test]
    fn fixture_files_are_regular_and_cannot_redirect_resource_discovery() {
        let temp = tempfile::tempdir().unwrap();
        let agent = temp.path().canonicalize().unwrap();
        let settings = agent.join("settings.json");
        let models = agent.join("models.json");
        fs::write(&settings, r#"{"enabledModels":["p/m"]}"#).unwrap();
        fs::write(&models, "{}").unwrap();
        assert!(check_agent(&agent).is_ok());
        fs::write(&settings, r#"{"packages":["../project"]}"#).unwrap();
        assert!(check_agent(&agent).is_err());
        fs::write(&settings, r#"{"enabledModels":[]}"#).unwrap();
        assert!(check_agent(&agent).is_ok());
        #[cfg(unix)]
        {
            fs::hard_link(&settings, agent.join("link")).unwrap();
            assert!(check_agent(&agent).is_err());
            fs::remove_file(agent.join("link")).unwrap();
            std::os::unix::fs::symlink("missing", agent.join("auth.json")).unwrap();
            assert!(check_agent(&agent).is_err());
        }
    }

    #[test]
    fn candidate_profile_allows_dedicated_auth_but_not_executable_configuration() {
        let temp = tempfile::tempdir().unwrap();
        let agent = temp.path().canonicalize().unwrap();
        fs::write(agent.join("settings.json"), r#"{"enabledModels":["p/m"]}"#).unwrap();
        fs::write(agent.join("models.json"), "{}").unwrap();
        fs::write(
            agent.join("auth.json"),
            r#"{"p":{"type":"api_key","key":"test-only-not-a-credential"}}"#,
        )
        .unwrap();
        assert!(check_candidate_agent(&agent).is_ok());
        for name in ["settings.json", "models.json", "auth.json"] {
            let path = agent.join(name);
            let original = fs::read(&path).unwrap();
            fs::write(&path, r#"{"nested":[{"key":"  !command"}]}"#).unwrap();
            assert!(check_candidate_agent(&agent).is_err());
            fs::write(path, original).unwrap();
        }
        fs::write(agent.join("settings.json"), r#"{"packages":["package"]}"#).unwrap();
        assert!(check_candidate_agent(&agent).is_err());
        fs::write(agent.join("settings.json"), "{}").unwrap();
        fs::write(agent.join("mcp.json"), r#"{"servers":{}}"#).unwrap();
        assert!(check_candidate_agent(&agent).is_err());
        fs::remove_file(agent.join("mcp.json")).unwrap();
        fs::create_dir(agent.join("extensions")).unwrap();
        assert!(check_candidate_agent(&agent).is_ok());
        fs::write(agent.join("extensions/resource"), "").unwrap();
        assert!(check_candidate_agent(&agent).is_err());
    }

    #[test]
    fn candidate_profile_rejects_redirected_and_non_json_configuration() {
        let temp = tempfile::tempdir().unwrap();
        let agent = temp.path().canonicalize().unwrap();
        let settings = agent.join("settings.json");
        fs::write(
            &settings,
            "// JSON comments are not accepted at this boundary",
        )
        .unwrap();
        assert!(check_candidate_agent(&agent).is_err());
        fs::write(&settings, "{}").unwrap();
        assert!(check_candidate_agent(&agent).is_ok());
        #[cfg(unix)]
        {
            fs::hard_link(&settings, agent.join("models.json")).unwrap();
            assert!(check_candidate_agent(&agent).is_err());
            fs::remove_file(agent.join("models.json")).unwrap();
            std::os::unix::fs::symlink(&settings, agent.join("models.json")).unwrap();
            assert!(check_candidate_agent(&agent).is_err());
        }
    }

    #[test]
    fn helper_entry_is_bound_to_the_runner_without_interpreting_shell_commands() {
        let temp = tempfile::tempdir().unwrap();
        let launcher = temp.path().join("pi");
        let node = Path::new("/runtime/node");
        let cli = Path::new("/pi root/dist/bundle/cli.js");
        fs::write(
            &launcher,
            r#"exec '/runtime/node' '/pi root/dist/bundle/cli.js' "$@" --offline --no-tools"#,
        )
        .unwrap();
        assert!(verify_launcher(&launcher, node, cli).is_ok());
        assert!(verify_launcher(&launcher, node, &launcher).is_err());
        assert!(verify_launcher(&launcher, Path::new("/other/node"), cli).is_err());
        fs::write(&launcher, r#"exec "$NODE" "$PI" "$@" --offline --no-tools"#).unwrap();
        assert!(verify_launcher(&launcher, node, cli).is_err());
    }
}
