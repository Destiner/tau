//! Local chooser policy. Existing registrations stay visible in the workspace,
//! but new imports are confined to direct, real children of this fixture folder.
use serde::Serialize;
use std::path::Path;

const DENIED: &str = "Choose a project inside the isolated projects folder.";

#[derive(Debug, Serialize)]
pub(super) struct LocalProject {
    name: String,
    path: String,
}

fn real_directory(path: &Path) -> bool {
    path.is_absolute()
        && std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir())
        && path
            .canonicalize()
            .is_ok_and(|resolved| resolved.as_os_str() == path.as_os_str())
}

pub(super) fn validate_import(root: &Path, path: &Path) -> Result<(), String> {
    let projects = root.join("projects");
    if !real_directory(root)
        || !real_directory(&projects)
        || path.parent() != Some(projects.as_path())
        || path.file_name().is_none()
        || !real_directory(path)
        || path.components().any(|part| {
            matches!(
                part,
                std::path::Component::ParentDir | std::path::Component::CurDir
            )
        })
    {
        return Err(DENIED.into());
    }
    Ok(())
}

pub(super) fn local_projects(root: &Path) -> Result<Vec<LocalProject>, String> {
    let projects = root.join("projects");
    if !real_directory(root) {
        return Err(DENIED.into());
    }
    match std::fs::symlink_metadata(&projects) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Ok(_) if real_directory(&projects) => {}
        _ => return Err(DENIED.into()),
    }
    let mut choices = Vec::new();
    for entry in std::fs::read_dir(&projects).map_err(|_| "Cannot read isolated projects.")? {
        let path = entry.map_err(|_| "Cannot read isolated projects.")?.path();
        #[cfg(unix)]
        if crate::Candidate::current().is_some()
            && super::candidate_scope::project(root, &path).is_err()
        {
            continue;
        }
        if validate_import(root, &path).is_err() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let Some(value) = path.to_str() else {
            continue;
        };
        choices.push(LocalProject {
            name: name.to_owned(),
            path: value.to_owned(),
        });
    }
    choices.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(choices)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_existing_real_children_and_rejects_other_imports() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().canonicalize().unwrap();
        let projects = root.join("projects");
        std::fs::create_dir_all(projects.join("Beta/nested")).unwrap();
        std::fs::create_dir(projects.join("Alpha")).unwrap();
        std::fs::write(projects.join("file"), "synthetic").unwrap();
        let choices = local_projects(&root).unwrap();
        assert_eq!(
            choices.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(),
            vec!["Alpha", "Beta"]
        );
        assert!(validate_import(&root, &projects.join("Alpha")).is_ok());
        let trailing = format!("{}/", projects.join("Alpha").display());
        assert!(validate_import(&root, Path::new(&trailing)).is_err());
        for path in [
            &root,
            &projects,
            &projects.join("Beta/nested"),
            &projects.join("missing"),
            &projects.join("Beta/../Alpha"),
        ] {
            assert!(validate_import(&root, path).is_err());
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(projects.join("Alpha"), projects.join("alias")).unwrap();
            assert!(validate_import(&root, &projects.join("alias")).is_err());
            assert_eq!(local_projects(&root).unwrap().len(), 2);
        }
    }

    #[test]
    fn absent_chooser_is_empty_but_redirected_chooser_is_rejected() {
        let temporary = tempfile::tempdir().unwrap();
        let root = temporary.path().canonicalize().unwrap();
        assert!(local_projects(&root).unwrap().is_empty());
        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(outside.path(), root.join("projects")).unwrap();
            assert!(local_projects(&root).is_err());
        }
    }
}
