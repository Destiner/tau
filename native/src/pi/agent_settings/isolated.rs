//! Fixture-only settings preparation. Never resolve a login shell or execute a launcher shim.
use super::dispatch::unsupported;
use super::*;
use serde_json::Value;
use std::{
    env, fs,
    path::{Path, PathBuf},
};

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

#[cfg(test)]
mod tests {
    use super::*;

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
