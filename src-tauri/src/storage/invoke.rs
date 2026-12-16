//! Synchronous framework adapter. Call on a background worker, never the UI thread.
use super::{projects::*, registry::*, sessions::*};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;

/// Uses the Vue command names and camelCase arguments without a second storage model.
/// Unknown commands fail closed. Remote inspection commands require the host's
/// explicit opt-in before dispatch because they launch the system SSH client.
pub(crate) fn invoke(command: &str, mut args: Value) -> Result<Value, String> {
    if !args.is_null() && !args.is_object() {
        return Err("Command arguments must be an object.".into());
    }
    if matches!(
        command,
        "load_workspace"
            | "import_project"
            | "import_remote_project"
            | "forget_ssh_destination"
            | "rename_project"
            | "remove_project"
            | "set_active_project"
            | "set_project_collapsed"
            | "reorder_projects"
            | "set_active_session"
            | "archive_session"
            | "unarchive_session"
            | "register_session"
            | "read_saved_transcript"
    ) {
        let profile = crate::profile::current()?;
        let root = profile.data_dir().parent().ok_or("Invalid test profile.")?;
        validate_local_storage(root)?;
        if command == "import_project" {
            let path: String = arg(&args, "path")?;
            validate_isolated_path(root, std::path::Path::new(&path))?;
            let normalized = std::path::Path::new(&path)
                .canonicalize()
                .map_err(|_| "Cannot resolve the isolated project.")?;
            let path = normalized
                .to_str()
                .ok_or("Invalid isolated project path.")?;
            // Use the mutation's canonical identity for preexisting session storage.
            validate_isolated_session_storage(root, &default_session_dir(path)?)?;
            args["path"] = Value::String(path.to_owned());
        }
        if matches!(command, "register_session" | "read_saved_transcript") {
            let project_path: String = arg(&args, "projectPath")?;
            if registered_project(&project_path)?.is_some_and(|project| project.remote.is_none()) {
                let path: String = arg(&args, "sessionPath")?;
                let path = std::path::Path::new(&path);
                if command != "register_session" || path.is_absolute() {
                    validate_isolated_session_file(root, path)?;
                }
            }
        }
    }
    match command {
        "validate_isolated_workspace" => {
            let root: std::path::PathBuf = arg(&args, "root")?;
            validate_local_storage(&root)?;
            let loopback = if crate::runtime::loopback::enabled() {
                Some(crate::runtime::loopback::Loopback::from_env()?)
            } else {
                None
            };
            let registry = load_project_registry()?;
            if registry.recent_ssh_destinations.iter().any(|destination| {
                loopback.is_none()
                    || destination.host != "tau-loopback"
                    || destination.user.is_some()
                    || destination.port.is_some()
            }) {
                return Err("The workspace is outside the test profile.".into());
            }
            for project in registry.projects {
                #[cfg(unix)]
                if crate::Candidate::current().is_some() && project.remote.is_none() {
                    crate::runtime::candidate_scope::registration(
                        &root.join("tau"),
                        project.path.as_ref(),
                    )?;
                    continue;
                }
                let valid = if project.remote.is_some() {
                    loopback
                        .as_ref()
                        .is_some_and(|fixture| fixture.record(&project))
                } else {
                    let path = std::path::Path::new(&project.path);
                    path.is_absolute()
                        && path.starts_with(&root)
                        && path != root.as_path()
                        && !path.components().any(|part| {
                            matches!(
                                part,
                                std::path::Component::ParentDir | std::path::Component::CurDir
                            )
                        })
                        && path.canonicalize().is_ok_and(|resolved| resolved == path)
                };
                if !valid {
                    return Err("The workspace is outside the test profile.".into());
                }
            }
            Ok(Value::Null)
        }
        "load_workspace" => encode(snapshot(&load_project_registry()?)?),
        "import_project" => encode(import_project_inner(arg(&args, "path")?)?),
        "import_remote_project" => encode(import_remote_project_inner(
            arg(&args, "connectionString")?,
            arg(&args, "workingDirectory")?,
            arg(&args, "host")?,
        )?),
        "forget_ssh_destination" => {
            encode(forget_ssh_destination_inner(arg(&args, "destination")?)?)
        }
        "rename_project" => encode(rename_project_inner(
            arg(&args, "path")?,
            arg(&args, "name")?,
        )?),
        "remove_project" => encode(remove_project_inner(arg(&args, "path")?)?),
        "set_active_project" => encode(set_active_project_inner(arg(&args, "path")?)?),
        "set_project_collapsed" => encode(set_project_collapsed_inner(
            arg(&args, "path")?,
            arg(&args, "collapsed")?,
        )?),
        "reorder_projects" => encode(reorder_projects_inner(arg(&args, "projectPaths")?)?),
        "set_active_session" => encode(set_active_session_inner(
            arg(&args, "projectPath")?,
            arg(&args, "sessionId")?,
        )?),
        "archive_session" | "unarchive_session" => {
            let project_path: String = arg(&args, "projectPath")?;
            let session_id: String = arg(&args, "sessionId")?;
            mark_archive_intent(&project_path, &session_id)?;
            encode(mutate_session_archive(
                &project_path,
                &session_id,
                command == "archive_session",
            )?)
        }
        "register_session" => {
            let project_path: String = arg(&args, "projectPath")?;
            let session_id: String = arg(&args, "sessionId")?;
            let session_path = arg(&args, "sessionPath")?;
            let name: Option<String> = arg(&args, "sessionName")?;
            let last_user_message_at = arg(&args, "lastUserMessageAt")?;
            let adopted: Option<bool> = arg(&args, "adopted")?;
            let revision = archive_revision(&project_path, &session_id)?;
            encode(register_session_inner(
                project_path,
                session_id,
                session_path,
                name.unwrap_or_default(),
                last_user_message_at,
                adopted.unwrap_or(false),
                revision,
            )?)
        }
        "read_model_scope" => encode(crate::settings::read_model_scope_inner()?),
        "read_remote_model_scope" => {
            encode(crate::settings::read_remote_model_scope_inner(&arg::<
                String,
            >(
                &args,
                "connectionString",
            )?)?)
        }
        "probe_remote_project" => encode(crate::ssh::inspect_remote_directory(
            &arg::<String>(&args, "connectionString")?,
            None,
        )?),
        "list_remote_directories" => encode(crate::ssh::inspect_remote_directory(
            &arg::<String>(&args, "connectionString")?,
            Some(&arg::<String>(&args, "workingDirectory")?),
        )?),
        "read_saved_transcript" => {
            let project_path: String = arg(&args, "projectPath")?;
            if let Some(project) = registered_project(&project_path)?.filter(|p| p.remote.is_some())
            {
                let fixture = crate::runtime::loopback::Loopback::from_env()?;
                let session_path: String = arg(&args, "sessionPath")?;
                if !fixture.record(&project) || !fixture.session(&session_path) {
                    return Err("Remote saved transcripts are outside the test profile.".into());
                }
            }
            encode(crate::saved_transcript::read_saved_transcript(
                project_path,
                arg(&args, "sessionId")?,
                arg(&args, "sessionPath")?,
            ))
        }
        "cancel_saved_transcript" => {
            crate::saved_transcript::cancel_saved_transcript();
            Ok(Value::Null)
        }
        _ => Err(format!("Unsupported storage command: {command}")),
    }
}

fn validate_local_storage(root: &std::path::Path) -> Result<(), String> {
    let projects = project_registry_path()?;
    validate_isolated_session_file(root, &projects)?;
    validate_isolated_session_file(root, &projects.with_extension("tmp"))?;
    for project in load_project_registry()?.projects {
        if project.remote.is_none() {
            let directory = default_session_dir(&project.path)?;
            validate_isolated_session_storage(root, &directory)?;
        }
    }
    Ok(())
}

fn arg<T: DeserializeOwned>(args: &Value, name: &str) -> Result<T, String> {
    serde_json::from_value(args.get(name).cloned().unwrap_or(Value::Null))
        .map_err(|_| format!("Missing or invalid command argument: {name}"))
}

fn encode(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|_| "Could not encode the storage response.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rejects_unsupported_commands_and_invalid_arguments_without_storage_access() {
        assert!(invoke("unknown", json!({}))
            .unwrap_err()
            .contains("Unsupported"));
        assert!(invoke("probe_remote_project", json!({})).is_err());
        assert!(invoke("read_remote_model_scope", json!({})).is_err());
        assert!(invoke("load_workspace", json!([])).is_err());
        assert!(invoke("register_session", json!({"projectPath": 3})).is_err());
        assert!(invoke("set_project_collapsed", json!({"path": "unused"})).is_err());
    }

    #[test]
    fn preexisting_import_registry_cannot_redirect_session_reads() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().canonicalize().unwrap();
        let directory = root.join("sessions/new-project");
        std::fs::create_dir_all(&directory).unwrap();
        let registry = directory.join(crate::profile::SESSION_REGISTRY_FILENAME);
        let contents = json!({"sessions":[{"id":"synthetic", "path":"/outside/session.jsonl"}]});
        std::fs::write(&registry, serde_json::to_vec(&contents).unwrap()).unwrap();
        assert!(validate_isolated_session_storage(&root, &directory).is_err());
        let session = directory.join("synthetic.jsonl");
        std::fs::write(&session, "").unwrap();
        let contents = json!({"sessions":[{"id":"synthetic", "path":session}]});
        std::fs::write(&registry, serde_json::to_vec(&contents).unwrap()).unwrap();
        assert!(validate_isolated_session_storage(&root, &directory).is_ok());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&registry, registry.with_extension("tmp")).unwrap();
            assert!(validate_isolated_session_storage(&root, &directory).is_err());
        }
    }

    #[test]
    fn decodes_vue_camel_case_and_optional_defaults() {
        let args = json!({"sessionId": "session", "adopted": true});
        assert_eq!(arg::<String>(&args, "sessionId").unwrap(), "session");
        assert_eq!(arg::<Option<bool>>(&args, "adopted").unwrap(), Some(true));
        assert_eq!(arg::<Option<String>>(&args, "sessionName").unwrap(), None);
        assert_eq!(
            arg::<Option<u64>>(&args, "lastUserMessageAt").unwrap(),
            None
        );
        assert_eq!(encode(()).unwrap(), Value::Null);
    }
}
