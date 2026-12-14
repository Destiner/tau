mod admin;
mod cloud;
#[cfg(all(desktop, any(dev, test)))]
mod dev_workspace;
mod feedback;
mod file_preview;
mod host_process;
mod models;
mod pi;
mod pi_helper;
mod profile;
#[cfg(desktop)]
mod quit;
mod saved_transcript;
mod settings;
mod ssh;
mod storage;
mod telemetry;
#[cfg(desktop)]
mod update;

use tauri::Manager;
#[cfg(all(desktop, not(dev)))]
use tauri_plugin_window_state::StateFlags;
#[cfg(desktop)]
use {
    std::time::Duration,
    tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tauri::window::Color,
    tauri::{AppHandle, Emitter, Runtime, Theme, WebviewWindow, WindowEvent},
};

#[cfg(desktop)]
pub fn update_swap_helper_exit_code() -> Option<i32> {
    update::swap_helper_exit_code()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Err(error) = profile::initialize() {
        eprintln!("{error}");
        profile::cleanup();
        return;
    }
    let telemetry = telemetry::Telemetry::init();
    let cloud = cloud::CloudState::init(telemetry.pipeline.clone());
    telemetry.install_panic_hook();
    telemetry.record_app_started();

    let builder = tauri::Builder::default()
        .manage(pi::PiState::default())
        .manage(pi::project_trust::ProjectTrustState::default())
        .manage(file_preview::FilePreviewState::default())
        .manage(telemetry)
        .manage(cloud)
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init());
    #[cfg(desktop)]
    let builder = builder
        .manage(pi::agent_settings::AgentSettingsState::default())
        .manage(quit::QuitState::default())
        .manage(update::UpdateState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(update::plugin());
    // Development windows start fresh; the plugin otherwise writes geometry
    // to one shared app-config file, independently of Tau's workspace store.
    #[cfg(all(desktop, not(dev)))]
    let builder = builder.plugin(
        tauri_plugin_window_state::Builder::default()
            .with_state_flags(
                StateFlags::SIZE
                    | StateFlags::POSITION
                    | StateFlags::MAXIMIZED
                    | StateFlags::FULLSCREEN,
            )
            .build(),
    );
    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    #[cfg(all(desktop, dev))]
    for window in &mut context.config_mut().app.windows {
        window.incognito = true;
    }
    #[cfg(desktop)]
    let builder = builder
        .menu(build_menu)
        .on_menu_event(|app, event| {
            if event.id() == NEW_SESSION_MENU_ID {
                let _ = app.emit(NEW_SESSION_EVENT, ());
            } else if event.id() == SETTINGS_MENU_ID {
                let _ = app.emit(SETTINGS_EVENT, ());
            } else if event.id() == update::CHECK_FOR_UPDATES_MENU_ID {
                let _ = app.emit(update::CHECK_FOR_UPDATES_EVENT, ());
            } else if event.id() == quit::QUIT_MENU_ID {
                quit::request_quit(app.clone());
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::ThemeChanged(theme) = event {
                if let Some(webview) = window.get_webview_window(window.label()) {
                    let _ = webview.set_background_color(Some(canvas_color(*theme)));
                }
            }
        })
        .setup(|app| {
            // Match both native surfaces to the system theme before revealing
            // the window; the config can only provide a single fallback colour.
            if let Some(window) = app.get_webview_window("main") {
                let theme = window.theme().unwrap_or(Theme::Light);
                let _ = window.set_background_color(Some(canvas_color(theme)));
                reveal_window_eventually(window);
            }
            Ok(())
        });
    let app = builder
        .invoke_handler(tauri::generate_handler![
            admin::read_admin_mode,
            admin::set_admin_mode,
            #[cfg(desktop)]
            admin::get_dismissed_update_version,
            #[cfg(desktop)]
            admin::set_dismissed_update_version,
            feedback::submit_issue_report,
            cloud::read_cloud_connections,
            cloud::validate_linear_connection,
            cloud::save_linear_connection,
            cloud::save_grafana_connection,
            cloud::disconnect_cloud_connection,
            file_preview::prepare_file_preview,
            file_preview::release_file_preview,
            pi::claim_pi_frontend,
            #[cfg(desktop)]
            pi::agent_settings::agent_settings_request,
            #[cfg(desktop)]
            pi::agent_settings::agent_settings_auth_poll,
            #[cfg(desktop)]
            pi::agent_settings::agent_settings_auth_reply,
            #[cfg(desktop)]
            pi::agent_settings::agent_settings_cancel,
            #[cfg(desktop)]
            pi::agent_settings::agent_settings_close,
            pi::project_trust::inspect_project_trust,
            pi::project_trust::grant_project_trust,
            pi::read_pi_frontend_revision,
            pi::send_pi,
            pi::start_pi,
            pi::start_pi_remote,
            pi::stop_pi,
            #[cfg(desktop)]
            quit::request_quit,
            #[cfg(desktop)]
            quit::pending_quit_request,
            #[cfg(desktop)]
            quit::resolve_quit_request,
            saved_transcript::read_saved_transcript,
            saved_transcript::cancel_saved_transcript,
            settings::read_model_scope,
            settings::read_remote_model_scope,
            ssh::list_remote_directories,
            ssh::probe_remote_project,
            #[cfg(target_os = "ios")]
            ssh::ios_ssh_host,
            #[cfg(target_os = "ios")]
            ssh::ios_ssh_public_key,
            #[cfg(target_os = "ios")]
            ssh::ios_ssh_setup,
            storage::archive_session,
            storage::forget_ssh_destination,
            storage::import_project,
            storage::import_remote_project,
            storage::load_workspace,
            storage::register_session,
            storage::rename_project,
            storage::remove_project,
            storage::reorder_projects,
            storage::set_active_project,
            storage::set_active_session,
            storage::set_project_collapsed,
            storage::unarchive_session,
            telemetry::ingest::ingest_telemetry,
            #[cfg(desktop)]
            update::update_snapshot,
            #[cfg(desktop)]
            update::set_check_for_updates_menu_enabled,
            #[cfg(desktop)]
            update::check_for_update,
            #[cfg(desktop)]
            update::download_update,
            #[cfg(desktop)]
            update::request_update_restart,
            #[cfg(desktop)]
            update::install_update,
            #[cfg(desktop)]
            update::restart_after_update,
        ])
        .build(context)
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        // `App::run` calls `std::process::exit` once this closure returns
        // control after `RunEvent::Exit`, which skips `Drop`. The clean-exit
        // marker must therefore be recorded and flushed here, not relied on
        // to happen implicitly when the managed `Telemetry` goes out of scope.
        if let tauri::RunEvent::Exit = event {
            file_preview::cleanup(app_handle);
            #[cfg(desktop)]
            app_handle
                .state::<pi::agent_settings::AgentSettingsState>()
                .shutdown();
            app_handle.state::<pi::PiState>().shutdown();
            let telemetry = app_handle.state::<telemetry::Telemetry>();
            telemetry.record_app_exited();
            telemetry.shutdown();
            profile::cleanup();
        }
    });
}

#[cfg(desktop)]
const NEW_SESSION_MENU_ID: &str = "tau-new-session";
#[cfg(desktop)]
const NEW_SESSION_EVENT: &str = "tau://new-session";
#[cfg(desktop)]
const SETTINGS_MENU_ID: &str = "tau-settings";
#[cfg(desktop)]
const SETTINGS_EVENT: &str = "tau://settings";

/// The frontend shows the window once it has something to draw. One that never
/// gets that far would otherwise leave Tau running with no window at all, so the
/// wait is given an end.
#[cfg(desktop)]
fn reveal_window_eventually<R: Runtime>(window: WebviewWindow<R>) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(3));
        if matches!(window.is_visible(), Ok(false)) {
            let _ = window.show();
        }
    });
}

#[cfg(desktop)]
fn canvas_color(theme: Theme) -> Color {
    match theme {
        Theme::Dark => Color(16, 20, 28, 255),
        _ => Color(252, 252, 252, 255),
    }
}

/// Mirrors the menu Tauri builds by default, which is what carries the standard
/// window and text editing shortcuts, and adds Tau's own actions to it. A
/// shortcut that lives only in a key handler works but cannot be discovered.
#[cfg(desktop)]
fn build_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let package_info = app.package_info();
    let config = app.config();
    let about_metadata = AboutMetadata {
        name: Some(package_info.name.clone()),
        version: Some(package_info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config
            .bundle
            .publisher
            .clone()
            .map(|publisher| vec![publisher]),
        ..Default::default()
    };

    Menu::with_items(
        app,
        &[
            #[cfg(target_os = "macos")]
            &Submenu::with_items(
                app,
                package_info.name.clone(),
                true,
                &[
                    &PredefinedMenuItem::about(app, None, Some(about_metadata))?,
                    &PredefinedMenuItem::separator(app)?,
                    &MenuItem::with_id(
                        app,
                        SETTINGS_MENU_ID,
                        "Settings…",
                        true,
                        Some("CmdOrCtrl+,"),
                    )?,
                    &PredefinedMenuItem::separator(app)?,
                    &MenuItem::with_id(
                        app,
                        update::CHECK_FOR_UPDATES_MENU_ID,
                        "Check for Updates…",
                        false,
                        None::<&str>,
                    )?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::services(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::hide(app, None)?,
                    &PredefinedMenuItem::hide_others(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &MenuItem::with_id(
                        app,
                        quit::QUIT_MENU_ID,
                        format!("Quit {}", package_info.name),
                        true,
                        Some("CmdOrCtrl+Q"),
                    )?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "File",
                true,
                &[
                    &MenuItem::with_id(
                        app,
                        NEW_SESSION_MENU_ID,
                        "New Session",
                        true,
                        Some("CmdOrCtrl+N"),
                    )?,
                    &PredefinedMenuItem::separator(app)?,
                    #[cfg(not(target_os = "macos"))]
                    &MenuItem::with_id(
                        app,
                        SETTINGS_MENU_ID,
                        "Settings…",
                        true,
                        Some("CmdOrCtrl+,"),
                    )?,
                    &PredefinedMenuItem::close_window(app, None)?,
                    #[cfg(not(target_os = "macos"))]
                    &PredefinedMenuItem::quit(app, None)?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "Edit",
                true,
                &[
                    &PredefinedMenuItem::undo(app, None)?,
                    &PredefinedMenuItem::redo(app, None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::cut(app, None)?,
                    &PredefinedMenuItem::copy(app, None)?,
                    &PredefinedMenuItem::paste(app, None)?,
                    &PredefinedMenuItem::select_all(app, None)?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "View",
                true,
                &[&PredefinedMenuItem::fullscreen(app, None)?],
            )?,
            &Submenu::with_items(
                app,
                "Window",
                true,
                &[
                    &PredefinedMenuItem::minimize(app, None)?,
                    &PredefinedMenuItem::maximize(app, None)?,
                    #[cfg(target_os = "macos")]
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::close_window(app, None)?,
                ],
            )?,
            #[cfg(not(target_os = "macos"))]
            &Submenu::with_items(
                app,
                "Help",
                true,
                &[&PredefinedMenuItem::about(app, None, Some(about_metadata))?],
            )?,
        ],
    )
}
