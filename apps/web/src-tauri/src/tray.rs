use crate::commands;
use tauri::{
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    menu::{MenuBuilder, MenuItemBuilder},
    Emitter, Manager, Wry,
};

pub fn setup_tray(app: &tauri::AppHandle<Wry>) -> tauri::Result<()> {
    let show = MenuItemBuilder::with_id("show", "显示窗口").build(app)?;
    let add_task = MenuItemBuilder::with_id("add_task", "快速添加任务").build(app)?;
    let quit = MenuItemBuilder::with_id("quit", "退出 Task OS").build(app)?;

    let menu = MenuBuilder::new(app)
        .item(&add_task)
        .separator()
        .item(&show)
        .separator()
        .item(&quit)
        .build()?;

    let mut tray_builder = TrayIconBuilder::new()
        .tooltip("Task OS")
        .menu(&menu)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "show" => {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = commands::show_application(app);
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
            "add_task" => {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = commands::show_application(app);
                    let _ = win.show();
                    let _ = win.set_focus();
                    let _ = win.emit("tray-add-task", ());
                }
            }
            "quit" => {
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                if let Some(win) = app.get_webview_window("main") {
                    let _ = commands::show_application(&app);
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        tray_builder = tray_builder.icon(icon);
    }

    let _tray = tray_builder.build(app)?;

    Ok(())
}
