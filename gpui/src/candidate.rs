use std::{
    env, fs,
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    process::Command,
};

#[cfg(target_os = "macos")]
use anyhow::ensure;
use anyhow::{Context, Result, bail};
use tau_lib::Candidate;

#[cfg(target_os = "macos")]
fn root() -> Result<PathBuf> {
    use std::{
        ffi::{CStr, OsStr},
        os::unix::ffi::OsStrExt,
    };
    // Inherited HOME, PI_* and TAU_* variables never select a profile, even
    // when the app is launched from a shell running the regular Tau or Pi.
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
                Some("--self-test" | "--window-test" | "--busy-test" | "--crash-test")
            ) =>
        {
            let port = port
                .to_str()
                .and_then(|s| s.parse::<u16>().ok())
                .filter(|p| *p > 1023)
                .context("Invalid test endpoint")?;
            let temporary = fixture(node.as_ref(), entry.as_ref(), port)?;
            if flag != "--self-test" {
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
            crate::candidate_check::run()?;
            eprintln!("candidate: cleanup");
            temporary.close()?;
            eprintln!("candidate: complete");
        }
        [flag, node, entry] if flag == "--setup" => {
            Candidate::configure(&root()?, node.as_ref(), entry.as_ref())
                .map_err(anyhow::Error::msg)?;
            println!("Tau GPUI configured. Run --login to sign in with Pi.");
        }
        [flag] if flag == "--login" => {
            let profile = Candidate::activate(&root()?, false).map_err(anyhow::Error::msg)?;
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
        _ => bail!("Usage: TauGPUI [--setup /path/to/node /path/to/pi | --login]"),
    }
    Ok(false)
}

// No installed profile or credentials. Only test invocations can
// supply a loopback model, and it always creates its own disposable profile.
fn fixture(node: &Path, entry: &Path, port: u16) -> Result<tempfile::TempDir> {
    use serde_json::json;
    eprintln!("candidate: setup");
    let temporary = tempfile::Builder::new()
        .prefix("Tau GPUI smoke ")
        .tempdir()?;
    let root = temporary.path().canonicalize()?;
    Candidate::configure(&root, node, entry).map_err(anyhow::Error::msg)?;
    eprintln!("candidate: profile");
    fs::DirBuilder::new()
        .mode(0o700)
        .create(root.join("workspace/tau/projects/Sample"))?;
    fs::write(
        root.join("agent/models.json"),
        serde_json::to_vec(&json!({
            "providers": { "tau-replay": {
                "baseUrl": format!("http://127.0.0.1:{port}/v1"),
                "api": "openai-completions", "apiKey": "offline-fixture",
                "models": [{ "id":"tau-live", "name":"Tau Live", "reasoning":false,
                             "input":["text"], "contextWindow":64000, "maxTokens":4096 },
                           { "id":"tau-alternate", "name":"Tau Alternate", "reasoning":false,
                             "input":["text"], "contextWindow":64000, "maxTokens":4096 }]
            }}
        }))?,
    )?;
    fs::write(
        root.join("agent/settings.json"),
        br#"{"defaultProvider":"tau-replay","defaultModel":"tau-live","enabledModels":["tau-replay/tau-live"]}"#,
    )?;
    eprintln!("candidate: activate");
    Candidate::activate(&root, true).map_err(anyhow::Error::msg)?;
    Ok(temporary)
}
