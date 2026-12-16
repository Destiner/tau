#[cfg(feature = "tauri-app")]
mod admin;
#[cfg(feature = "tauri-app")]
mod app;
#[cfg(feature = "tauri-app")]
mod cloud;
#[cfg(all(desktop, any(dev, test)))]
mod dev_workspace;
#[cfg(feature = "tauri-app")]
mod feedback;
#[cfg(feature = "tauri-app")]
mod file_preview;
mod host_process;
mod models;
mod pi;
mod pi_helper;
mod profile;
#[cfg(all(desktop, feature = "tauri-app"))]
mod quit;
mod saved_transcript;
mod settings;
mod ssh;
mod storage;
#[cfg(feature = "tauri-app")]
mod telemetry;
#[cfg(all(desktop, feature = "tauri-app"))]
mod update;

#[cfg(feature = "tauri-app")]
pub use app::run;
#[cfg(all(desktop, feature = "tauri-app"))]
pub use app::update_swap_helper_exit_code;

#[cfg(not(feature = "tauri-app"))]
mod runtime;
#[cfg(all(unix, not(feature = "tauri-app")))]
pub use runtime::candidate::Candidate;
#[cfg(not(feature = "tauri-app"))]
pub use runtime::Runtime;
