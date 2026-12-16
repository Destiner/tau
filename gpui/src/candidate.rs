use std::{
    env, fs,
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    process::Command,
};

use anyhow::{Context, Result, bail, ensure};
use tau_lib::Candidate;

#[cfg(target_os = "macos")]
fn root() -> Result<PathBuf> {
    use std::{
        ffi::{CStr, OsStr},
        os::unix::ffi::OsStrExt,
    };
    // Only --use-existing-pi consults PI_CODING_AGENT_DIR. Inherited paths
    // never select the app’s workspace or change normal launch behavior.
    let mut user = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut storage = vec![0i8; 16 * 1024];
    let mut result = std::ptr::null_mut();
    let status = unsafe {
        libc::getpwuid_r(
            libc::geteuid(),
            user.as_mut_ptr(),
            storage.as_mut_ptr(),
            storage.len(),
            &mut result,
        )
    };
    ensure!(
        status == 0 && !result.is_null(),
        "Cannot locate the home folder."
    );
    let home = unsafe { CStr::from_ptr((*result).pw_dir) };
    let mut path = PathBuf::from(OsStr::from_bytes(home.to_bytes()));
    ensure!(path.is_absolute(), "Invalid home folder.");
    for name in ["Library", "Application Support", "Tau GPUI"] {
        path.push(name);
        if !path.try_exists()? {
            fs::DirBuilder::new().mode(0o700).create(&path)?;
        }
        ensure!(
            path.is_dir() && path.canonicalize()?.as_os_str() == path.as_os_str(),
            "Unsafe application folder."
        );
    }
    Ok(path)
}

#[cfg(not(target_os = "macos"))]
fn root() -> Result<PathBuf> {
    bail!("Only the disposable candidate check is supported on this platform.")
}

pub(crate) fn controller() -> Result<Command> {
    let profile = Candidate::current().context("Missing candidate profile")?;
    let exe = env::current_exe()?;
    let bin = exe.parent().context("Missing application folder")?;
    let resources = bin.parent().context("Missing bundle")?.join("Resources");
    let mut command = Command::new(bin.join("bun"));
    profile
        .environment(&mut command)
        .map_err(anyhow::Error::msg)?;
    if profile.shared_pi() {
        command.env("TAU_GPUI_SHARED_PI", "1");
    }
    command
        .env("TAU_GPUI_TEST_ROOT", profile.root())
        .current_dir(&resources)
        .args(["--no-env-file", "--no-install", "host.js"]);
    Ok(command)
}

pub(crate) fn startup() -> Result<bool> {
    // Pi also creates files itself (including new JSONL histories).
    unsafe {
        libc::umask(0o077);
    }
    let args: Vec<_> = env::args_os().skip(1).collect();
    match args.as_slice() {
        [flag, node, entry, port]
            if matches!(
                flag.to_str(),
                Some(
                    "--self-test"
                        | "--shared-test"
                        | "--window-test"
                        | "--busy-test"
                        | "--crash-test"
                )
            ) =>
        {
            let port = port
                .to_str()
                .and_then(|s| s.parse::<u16>().ok())
                .filter(|p| *p > 1023)
                .context("Invalid test endpoint")?;
            let shared = flag == "--shared-test";
            let temporary = fixture(node.as_ref(), entry.as_ref(), port, shared)?;
            if flag != "--self-test" && !shared {
                // The parent checks the journal after AppKit exits, then removes its private TMPDIR.
                let _ = temporary.keep();
                use crate::candidate_window::Probe;
                crate::candidate_window::enable(match flag.to_str() {
                    Some("--busy-test") => Probe::Busy,
                    Some("--crash-test") => Probe::Crash,
                    _ => Probe::Idle,
                });
                return Ok(true);
            }
            eprintln!("candidate: runtime");
            let before = shared.then(shared_snapshot).transpose()?;
            crate::candidate_check::run(shared)?;
            if let Some(before) = before {
                ensure!(before == shared_snapshot()?, "shared-profile-changed");
                let root = Candidate::current().context("profile")?.root();
                ensure!(
                    fs::read_dir(root.join("agent"))?.next().is_none(),
                    "private-agent"
                );
                ensure!(
                    root.join("workspace/tau/gpui-drafts.json").is_file(),
                    "journal"
                );
                let mut transcripts = 0;
                for project in fs::read_dir(root.join("workspace/sessions"))? {
                    for entry in fs::read_dir(project?.path())? {
                        if entry?.path().extension().is_some_and(|ext| ext == "jsonl") {
                            transcripts += 1;
                        }
                    }
                }
                ensure!(transcripts == 1, "candidate-history");
                eprintln!("candidate: shared-profile-preserved");
            }
            eprintln!("candidate: cleanup");
            temporary.close()?;
            eprintln!("candidate: complete");
        }
        [flag, node, entry] if flag == "--setup" => {
            Candidate::configure(&root()?, node.as_ref(), entry.as_ref())
                .map_err(anyhow::Error::msg)?;
            println!("Tau GPUI configured.");
        }
        [flag] if flag == "--use-existing-pi" => {
            let root = root()?;
            let home = root.ancestors().nth(3).context("Invalid home folder.")?;
            let agent = match env::var_os("PI_CODING_AGENT_DIR").filter(|v| !v.is_empty()) {
                Some(path) => {
                    let path = PathBuf::from(path);
                    match path.strip_prefix("~") {
                        Ok(relative) => home.join(relative),
                        Err(_) => path,
                    }
                }
                None => home.join(".pi/agent"),
            };
            Candidate::select_pi(&root, Some(&agent)).map_err(anyhow::Error::msg)?;
            println!(
                "Using your existing Pi account and global MCP servers. Sessions and drafts stay in Tau GPUI."
            );
        }
        [flag] if flag == "--use-private-pi" => {
            Candidate::select_pi(&root()?, None).map_err(anyhow::Error::msg)?;
            println!("Using Tau GPUI’s private Pi profile. Run --login if needed.");
        }
        [flag] if flag == "--login" => {
            let profile = Candidate::activate(&root()?, false).map_err(anyhow::Error::msg)?;
            ensure!(
                !profile.shared_pi(),
                "Manage sign-in in your usual Pi, not Tau GPUI."
            );
            println!(
                "Tau GPUI only: /login, then /model. Highlight a model and press Ctrl+S to save the default. Exit with Ctrl+D."
            );
            println!("Decline MCP setup. Do not send prompts here.");
            profile.login().map_err(anyhow::Error::msg)?;
        }
        [] => {
            Candidate::activate(&root()?, false).map_err(anyhow::Error::msg)?;
            return Ok(true);
        }
        _ => bail!(
            "Usage: TauGPUI [--setup /path/to/node /path/to/pi | --use-existing-pi | --use-private-pi | --login]"
        ),
    }
    Ok(false)
}

// No installed profile or credentials. Only test invocations can
// supply a loopback model, and it always creates its own disposable profile.
fn fixture(node: &Path, entry: &Path, port: u16, shared: bool) -> Result<tempfile::TempDir> {
    use serde_json::json;
    eprintln!("candidate: setup");
    let temporary = tempfile::Builder::new()
        .prefix("Tau GPUI smoke ")
        .tempdir()?;
    let home = temporary.path().canonicalize()?;
    let root = if shared {
        let root = home.join("Library/Application Support/Tau GPUI");
        fs::create_dir_all(&root)?;
        root
    } else {
        home.clone()
    };
    Candidate::configure(&root, node, entry).map_err(anyhow::Error::msg)?;
    eprintln!("candidate: profile");
    let project = root.join("workspace/tau/projects/Sample");
    fs::DirBuilder::new().mode(0o700).create(&project)?;
    let agent = if shared {
        home.join("Existing Pi/agent")
    } else {
        root.join("agent")
    };
    let mut model = json!({
        "baseUrl": format!("http://127.0.0.1:{port}/v1"), "api": "openai-completions",
        "models": [{ "id":"tau-live", "name":"Tau Live", "reasoning":false,
                     "input":["text"], "contextWindow":64000, "maxTokens":4096 },
                   { "id":"tau-alternate", "name":"Tau Alternate", "reasoning":false,
                     "input":["text"], "contextWindow":64000, "maxTokens":4096 }]
    });
    let mut settings = json!({"defaultProvider":"tau-replay","defaultModel":"tau-live","enabledModels":["tau-replay/tau-live"]});
    if shared {
        fs::create_dir_all(agent.join("extensions"))?;
        fs::create_dir_all(project.join(".pi"))?;
        fs::create_dir(agent.join("sessions"))?;
        settings["sessionDir"] = json!(agent.join("sessions"));
        settings["extensions"] = json!(["./extensions/never.js", "-builtin:tool-search"]);
        settings["steeringMode"] = json!("all");
        settings["defaultTools"] = json!(["read"]);
        fs::write(project.join("sample.txt"), "trial checkout content")?;
        fs::write(
            project.join(".pi/settings.json"),
            br#"{"extensions":["../never.js"]}"#,
        )?;
        fs::write(
            project.join("never.js"),
            "export default () => process.exit(78)",
        )?;
        fs::write(
            project.join("AGENTS.md"),
            "tau-candidate-poison-do-not-load",
        )?;
        fs::write(
            agent.join("auth.json"),
            br#"{"tau-replay":{"type":"api_key","key":"tau-fixture-auth"}}"#,
        )?;
        fs::write(
            agent.join("mcp.json"),
            serde_json::to_vec(&json!({"mcpServers":{
                "trial": {"url":format!("http://127.0.0.1:{port}/mcp"),"exposure":"direct"},
                "disabled": {"url":format!("http://127.0.0.1:{port}/poison"),"enabled":false}
            }}))?,
        )?;
        fs::write(
            agent.join("mcp-auth.json"),
            serde_json::to_vec(&json!({
                format!("mcp__trial|http://127.0.0.1:{port}/mcp"):
                    {"tokens":{"access_token":"tau-fixture-mcp","token_type":"Bearer"}}
            }))?,
        )?;
        fs::write(
            project.join(".pi/mcp.json"),
            serde_json::to_vec(&json!({"mcpServers":{"project":{
                "url":format!("http://127.0.0.1:{port}/poison"),"exposure":"direct"
            }}}))?,
        )?;
        fs::write(
            agent.join("extensions/never.js"),
            "export default () => process.exit(78)",
        )?;
        fs::write(agent.join("SYSTEM.md"), "tau-candidate-poison-do-not-load")?;
        fs::write(
            agent.join("legacy.jsonl"),
            br#"{"type":"session","cwd":"/example","id":"legacy"}"#,
        )?;
    } else {
        model["apiKey"] = json!("offline-fixture");
    }
    fs::write(
        agent.join("models.json"),
        serde_json::to_vec(&json!({"providers": {"tau-replay": model}}))?,
    )?;
    fs::write(agent.join("settings.json"), serde_json::to_vec(&settings)?)?;
    if shared {
        Candidate::select_pi(&root, Some(&agent)).map_err(anyhow::Error::msg)?;
    }
    eprintln!("candidate: activate");
    let profile = Candidate::activate(&root, true).map_err(anyhow::Error::msg)?;
    ensure!(profile.shared_pi() == shared, "mode");
    Ok(temporary)
}

// This is only called inside --shared-test, with the profile created just above.
fn shared_snapshot() -> Result<Vec<Vec<u8>>> {
    let root = Candidate::current().context("profile")?.root();
    let agent = root
        .ancestors()
        .nth(3)
        .context("home")?
        .join("Existing Pi/agent");
    let mut snapshot = Vec::new();
    for directory in ["", "sessions", "extensions"] {
        let mut entries =
            fs::read_dir(agent.join(directory))?.collect::<std::io::Result<Vec<_>>>()?;
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let kind = entry.file_type()?;
            ensure!(kind.is_dir() || kind.is_file(), "shared-entry");
            snapshot.push(entry.file_name().as_encoded_bytes().to_vec());
            if kind.is_file() {
                ensure!(entry.metadata()?.len() <= 1024 * 1024, "shared-size");
                snapshot.push(fs::read(entry.path())?);
            }
        }
    }
    Ok(snapshot)
}
