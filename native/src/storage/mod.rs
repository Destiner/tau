mod discovery;
mod projects;
mod registry;
mod sessions;

mod invoke;

pub(crate) use invoke::invoke;

pub(crate) use registry::default_session_dir;
pub use registry::pi_agent_dir;
pub(crate) use registry::registered_project;

#[cfg(tau_isolated)]
pub(crate) use registry::{validate_isolated_path, validate_isolated_session_file};
#[allow(unused_imports)] // Retained for crate-internal callers of the storage facade.
pub(crate) use sessions::list_sessions_in;
