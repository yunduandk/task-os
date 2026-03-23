mod commands;
mod tray;

use tauri::{ActivationPolicy, Emitter, Manager};

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .invoke_handler(tauri::generate_handler![
            commands::show_window,
            commands::http_request,
            commands::desktop_notification,
            commands::request_notification_permission,
            commands::open_notification_settings
        ])
        .on_window_event(|window, event| {
            #[allow(clippy::single_match)]
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = window.hide();
                    let _ = commands::hide_application(&window.app_handle());
                }
                _ => {}
            }
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(ActivationPolicy::Regular);
            }

            // Setup system tray
            tray::setup_tray(&app.handle())?;

            // Register global shortcuts
            setup_shortcuts(app)?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Task OS");
}

fn setup_shortcuts(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

    let shortcut_new: Shortcut = "CmdOrCtrl+Shift+N".parse()?;

    app.global_shortcut().on_shortcut(shortcut_new, move |app, _shortcut, event| {
        if event.state == ShortcutState::Pressed {
            if let Some(win) = app.get_webview_window("main") {
                let _ = commands::show_application(app);
                let _ = win.show();
                let _ = win.set_focus();
                let _ = win.emit("global-quick-add", ());
            }
        }
    })?;

    Ok(())
}
