use serde::{Deserialize, Serialize};
use tauri::Manager;
use std::process::Command;

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn taskos_notifications_init() -> bool;
    fn taskos_request_notification_permission() -> bool;
    fn taskos_send_notification(identifier: *const std::os::raw::c_char, title: *const std::os::raw::c_char, body: *const std::os::raw::c_char, sound: *const std::os::raw::c_char) -> bool;
}

#[derive(Debug, Serialize, Deserialize)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub headers: Option<std::collections::HashMap<String, String>>,
    pub body: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: std::collections::HashMap<String, String>,
    pub body: serde_json::Value,
}

#[derive(Debug, Deserialize)]
pub struct DesktopNotificationRequest {
    pub title: String,
    pub body: String,
    pub sound: Option<String>,
}

#[tauri::command]
pub fn request_notification_permission() -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        let granted = unsafe { taskos_request_notification_permission() };
        return Ok(if granted { "granted".to_string() } else { "denied".to_string() });
    }

    #[cfg(not(target_os = "macos"))]
    {
        Ok("unsupported".to_string())
    }
}

#[tauri::command]
pub fn open_notification_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg("x-apple.systempreferences:com.apple.Notifications-Settings.extension?com.taskos.desktop2")
            .status()
            .map_err(|e| e.to_string())
            .and_then(|status| {
                if status.success() {
                    Ok(())
                } else {
                    Err(format!("open exited with status {}", status))
                }
            })?;
        return Ok(());
    }

    #[cfg(not(target_os = "macos"))]
    {
        Err("open_notification_settings is only implemented on macOS".to_string())
    }
}

#[tauri::command]
pub fn show_window(app: tauri::AppHandle) {
    let _ = show_application(&app);
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn hide_application(app: &tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        app.hide().map_err(|e| e.to_string())
    }

    #[cfg(not(target_os = "macos"))]
    {
        Ok(())
    }
}

pub fn show_application(app: &tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        app.show().map_err(|e| e.to_string())
    }

    #[cfg(not(target_os = "macos"))]
    {
        Ok(())
    }
}

#[tauri::command]
pub fn desktop_notification(request: DesktopNotificationRequest) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use std::ffi::CString;
        use std::sync::OnceLock;

        static NOTIFICATION_APP_INIT: OnceLock<bool> = OnceLock::new();
        let inited = *NOTIFICATION_APP_INIT.get_or_init(|| unsafe { taskos_notifications_init() });
        if !inited {
            return Err("failed to initialize macOS notifications".to_string());
        }

        let identifier = CString::new(format!(
            "taskos-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        ))
        .map_err(|e| e.to_string())?;
        let title = CString::new(request.title).map_err(|e| e.to_string())?;
        let body = CString::new(request.body).map_err(|e| e.to_string())?;
        let sound = match request.sound.as_ref().filter(|s| !s.trim().is_empty()) {
            Some(value) => Some(CString::new(value.as_str()).map_err(|e| e.to_string())?),
            None => None
        };

        let sent = unsafe {
            taskos_send_notification(
                identifier.as_ptr(),
                title.as_ptr(),
                body.as_ptr(),
                sound.as_ref().map(|v| v.as_ptr()).unwrap_or(std::ptr::null()),
            )
        };
        if !sent {
            return Err("failed to schedule macOS notification".to_string());
        }
        return Ok(());
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = request;
        Err("desktop_notification is only implemented on macOS".to_string())
    }
}

#[tauri::command]
pub async fn http_request(request: HttpRequest) -> Result<HttpResponse, String> {
    let client = build_http_client()?;

    let mut req_builder = match request.method.to_uppercase().as_str() {
        "GET" => client.get(&request.url),
        "POST" => client.post(&request.url),
        "PUT" => client.put(&request.url),
        "DELETE" => client.delete(&request.url),
        "PATCH" => client.patch(&request.url),
        _ => return Err(format!("Unsupported method: {}", request.method)),
    };

    if let Some(headers) = request.headers {
        for (key, value) in headers {
            req_builder = req_builder.header(&key, &value);
        }
    }

    if let Some(body) = request.body {
        req_builder = req_builder.json(&body);
    }

    let response = req_builder.send().await.map_err(|e| e.to_string())?;
    let status = response.status().as_u16();

    let mut headers = std::collections::HashMap::new();
    for (key, value) in response.headers() {
        if let Ok(v) = value.to_str() {
            headers.insert(key.to_string(), v.to_string());
        }
    }

    let body = response.json().await.unwrap_or(serde_json::Value::Null);

    Ok(HttpResponse { status, headers, body })
}

fn build_http_client() -> Result<reqwest::Client, String> {
    let use_system_proxy = std::env::var("TASK_OS_USE_SYSTEM_PROXY")
        .map(|v| matches!(v.as_str(), "1" | "true" | "TRUE" | "yes" | "YES" | "on" | "ON"))
        .unwrap_or(false);

    let client_builder = if use_system_proxy {
        reqwest::Client::builder()
    } else {
        reqwest::Client::builder().no_proxy()
    };

    client_builder.build().map_err(|e| e.to_string())
}
