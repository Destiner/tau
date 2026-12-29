#[cfg(dev)]
mod dev_workspace;

mod models;
mod pi;
mod pi_helper;
mod profile;

mod saved_transcript;
mod settings;
mod ssh;
mod storage;

mod runtime;

pub use runtime::Runtime;

#[cfg(test)]
fn test_tempdir() -> std::io::Result<tempfile::TempDir> {
    // Isolated storage rejects symlink components, including macOS's /var alias.
    tempfile::tempdir_in(std::env::temp_dir().canonicalize()?)
}
