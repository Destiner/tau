//! Narrow opt-in policy for the disposable SSH fixture, not general SSH support.
use crate::models::ProjectRecord;
use serde_json::Value;
use std::{
    env,
    path::{Path, PathBuf},
};

const DENIED: &str = "The loopback fixture is unavailable or outside the test profile.";

#[derive(Clone)]
pub(crate) struct Loopback {
    root: PathBuf,
}

pub(crate) fn enabled() -> bool {
    #[cfg(unix)]
    if crate::Candidate::current().is_some() {
        return false;
    }
    env::var("TAU_GPUI_LOOPBACK").as_deref() == Ok("1")
}

fn canonical(path: &Path) -> bool {
    path.is_absolute() && path.canonicalize().is_ok_and(|resolved| resolved == path)
}

impl Loopback {
    pub(crate) fn from_env() -> Result<Self, String> {
        if !enabled() {
            return Err(DENIED.into());
        }
        let root = env::var_os("TAU_GPUI_TEST_ROOT")
            .map(PathBuf::from)
            .ok_or(DENIED)?;
        let fixture = Self { root };
        if env::var_os("TAU_SSH_PATH").map(PathBuf::from) != Some(fixture.root.join("ssh/ssh")) {
            return Err(DENIED.into());
        }
        fixture.validate()?;
        Ok(fixture)
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        if !canonical(&self.root) {
            return Err(DENIED.into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let metadata = std::fs::metadata(&self.root).map_err(|_| DENIED)?;
            if metadata.uid() != unsafe { libc::geteuid() } || metadata.mode() & 0o077 != 0 {
                return Err(DENIED.into());
            }
        }
        for suffix in [
            "remote/home",
            "remote/agent",
            "remote/tmp",
            "remote/project",
            "remote/agent/sessions",
        ] {
            let path = self.root.join(suffix);
            if !canonical(&path) || !path.is_dir() {
                return Err(DENIED.into());
            }
        }
        for suffix in ["ssh/ssh", "remote/bin/pi"] {
            let path = self.root.join(suffix);
            let metadata = std::fs::metadata(&path).map_err(|_| DENIED)?;
            if !canonical(&path) || !metadata.is_file() {
                return Err(DENIED.into());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::{MetadataExt, PermissionsExt};
                if metadata.permissions().mode() & 0o111 == 0
                    || metadata.permissions().mode() & 0o022 != 0
                    || (suffix == "ssh/ssh" && metadata.permissions().mode() & 0o077 != 0)
                    || metadata.uid() != unsafe { libc::geteuid() }
                {
                    return Err(DENIED.into());
                }
            }
        }
        Ok(())
    }

    pub(crate) fn executable(&self) -> PathBuf {
        self.root.join("ssh/ssh")
    }

    pub(crate) fn project(&self) -> String {
        self.root
            .join("remote/project")
            .to_string_lossy()
            .into_owned()
    }

    pub(crate) fn session(&self, path: &str) -> bool {
        let path = Path::new(path);
        path.starts_with(self.root.join("remote/agent/sessions"))
            && !path.components().any(|part| {
                matches!(
                    part,
                    std::path::Component::ParentDir | std::path::Component::CurDir
                )
            })
            && path.extension().is_some_and(|ext| ext == "jsonl")
            && canonical(path)
            && path.is_file()
    }

    pub(crate) fn record(&self, record: &ProjectRecord) -> bool {
        record.remote.as_ref().is_some_and(|remote| {
            remote.connection_string == "tau-loopback"
                && remote.host == "loopback"
                && remote.working_directory == self.project()
                && remote
                    .sessions
                    .iter()
                    .all(|session| self.session(&session.path))
        })
    }

    pub(crate) fn start(&self, args: &Value) -> Result<(), String> {
        self.validate()?;
        if args["connectionString"] != "tau-loopback"
            || args["workingDirectory"] != self.project()
            || !self.optional_session(&args["sessionPath"])
        {
            return Err(DENIED.into());
        }
        Ok(())
    }

    pub(crate) fn project_command(&self, command: &str, args: &Value) -> Result<(), String> {
        self.validate()?;
        if !args.is_object() {
            return Err(DENIED.into());
        }
        if command == "forget_ssh_destination" {
            let destination: crate::models::SshDestination =
                serde_json::from_value(args["destination"].clone()).map_err(|_| DENIED)?;
            return if destination.host == "tau-loopback"
                && destination.user.is_none()
                && destination.port.is_none()
            {
                Ok(())
            } else {
                Err(DENIED.into())
            };
        }
        if args["connectionString"] != "tau-loopback" {
            return Err(DENIED.into());
        }
        match command {
            "probe_remote_project" => {
                if !args["workingDirectory"].is_null() && args["workingDirectory"] != self.project()
                {
                    return Err(DENIED.into());
                }
            }
            "list_remote_directories" | "import_remote_project" => {
                if args["workingDirectory"] != self.project() {
                    return Err(DENIED.into());
                }
                if command == "import_remote_project" && args["host"] != "loopback" {
                    return Err(DENIED.into());
                }
            }
            _ => return Err(DENIED.into()),
        }
        Ok(())
    }

    pub(crate) fn scoped_listing(&self, listing: &Value) -> Result<Value, String> {
        self.validate()?;
        if listing["connectionString"] != "tau-loopback"
            || listing["workingDirectory"] != self.project()
        {
            return Err(DENIED.into());
        }
        Ok(serde_json::json!({
            "connectionString": "tau-loopback",
            "workingDirectory": self.project(),
            "host": "loopback",
            "directories": [],
        }))
    }

    fn optional_session(&self, path: &Value) -> bool {
        path.is_null() || path.as_str().is_some_and(|path| self.session(path))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture() -> (tempfile::TempDir, Loopback) {
        let root = tempfile::tempdir().unwrap();
        let fixture = Loopback {
            root: root.path().canonicalize().unwrap(),
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&fixture.root, std::fs::Permissions::from_mode(0o700))
                .unwrap();
        }
        for suffix in [
            "remote/home",
            "remote/agent/sessions",
            "remote/tmp",
            "remote/project",
            "remote/bin",
            "ssh",
        ] {
            std::fs::create_dir_all(fixture.root.join(suffix)).unwrap();
        }
        for suffix in ["ssh/ssh", "remote/bin/pi"] {
            let path = fixture.root.join(suffix);
            std::fs::write(&path, "#!/bin/sh\nexit 1\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
            }
        }
        (root, fixture)
    }

    #[test]
    fn restricts_destination_project_and_resume_without_processes() {
        let (_root, fixture) = fixture();
        let mut args =
            json!({"connectionString":"tau-loopback", "workingDirectory":fixture.project()});
        assert!(fixture.start(&args).is_ok());
        for destination in [
            "localhost",
            "ssh tau-loopback",
            "tau-loopback -p 22",
            "external.invalid",
        ] {
            args["connectionString"] = json!(destination);
            assert!(fixture.start(&args).is_err());
        }
        args["connectionString"] = json!("tau-loopback");
        args["sessionPath"] = json!(fixture.root.join("remote/agent/sessions/missing.jsonl"));
        assert!(fixture.start(&args).is_err());
        let session = fixture.root.join("remote/agent/sessions/test.jsonl");
        std::fs::write(&session, "").unwrap();
        args["sessionPath"] = json!(session);
        assert!(fixture.start(&args).is_ok());
        args["workingDirectory"] = json!(fixture.root.join("remote/home"));
        assert!(fixture.start(&args).is_err());
    }

    #[test]
    fn missing_wrapper_and_symlink_escapes_fail_closed() {
        let (_root, fixture) = fixture();
        std::fs::remove_file(fixture.executable()).unwrap();
        assert!(fixture.validate().is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("/usr/bin/ssh", fixture.executable()).unwrap();
            assert!(fixture.validate().is_err());
            let session = fixture.root.join("remote/agent/sessions/escape.jsonl");
            std::os::unix::fs::symlink("/etc/hosts", &session).unwrap();
            assert!(!fixture.session(session.to_str().unwrap()));
        }
    }

    #[test]
    fn project_picker_is_scoped_and_does_not_trust_listing_metadata() {
        let (_root, fixture) = fixture();
        let mut args = json!({
            "connectionString": "tau-loopback",
            "workingDirectory": fixture.project(),
            "host": "loopback",
        });
        for command in [
            "probe_remote_project",
            "list_remote_directories",
            "import_remote_project",
        ] {
            assert!(fixture.project_command(command, &args).is_ok());
        }
        for path in ["/", "/tmp", "..", "", "/remote/project"] {
            args["workingDirectory"] = json!(path);
            assert!(fixture
                .project_command("list_remote_directories", &args)
                .is_err());
            assert!(fixture
                .project_command("import_remote_project", &args)
                .is_err());
        }
        args["workingDirectory"] = json!(fixture.project());
        args["host"] = json!("external.invalid");
        assert!(fixture
            .project_command("import_remote_project", &args)
            .is_err());
        args["host"] = json!("loopback");
        args["connectionString"] = json!("ssh tau-loopback");
        assert!(fixture
            .project_command("probe_remote_project", &args)
            .is_err());
        let listing = json!({
            "connectionString": "tau-loopback",
            "workingDirectory": fixture.project(),
            "host": "untrusted.invalid",
            "directories": [{"name":"escape", "path":"/external"}],
        });
        let scoped = fixture.scoped_listing(&listing).unwrap();
        assert_eq!(scoped["host"], "loopback");
        assert_eq!(scoped["directories"], json!([]));
        let mut redirected = listing;
        redirected["workingDirectory"] = json!(fixture.root.join("remote/home"));
        assert!(fixture.scoped_listing(&redirected).is_err());
    }

    #[test]
    fn forget_only_accepts_the_explicit_fixture_destination() {
        let (_root, fixture) = fixture();
        assert!(fixture
            .project_command(
                "forget_ssh_destination",
                &json!({
                    "destination": {"host": "tau-loopback"},
                })
            )
            .is_ok());
        for destination in [
            json!({"host":"external.invalid"}),
            json!({"host":"tau-loopback", "user":"root"}),
            json!({"host":"tau-loopback", "port":22}),
            Value::Null,
        ] {
            assert!(fixture
                .project_command(
                    "forget_ssh_destination",
                    &json!({
                        "destination": destination,
                    })
                )
                .is_err());
        }
    }

    #[test]
    fn registry_records_cannot_redirect_connections_or_reads() {
        let (_root, fixture) = fixture();
        let mut record: ProjectRecord = serde_json::from_value(json!({
            "path": "synthetic-remote-id",
            "remote": {
                "connectionString": "tau-loopback",
                "host": "loopback",
                "workingDirectory": fixture.project(),
                "sessions": []
            }
        }))
        .unwrap();
        assert!(fixture.record(&record));
        record.remote.as_mut().unwrap().connection_string = "external.invalid".into();
        assert!(!fixture.record(&record));
        record.remote.as_mut().unwrap().connection_string = "tau-loopback".into();
        record.remote.as_mut().unwrap().working_directory = fixture
            .root
            .join("remote/home")
            .to_string_lossy()
            .into_owned();
        assert!(!fixture.record(&record));
        assert!(!fixture.session("/etc/hosts"));
        assert!(!fixture.session(""));
    }
}
