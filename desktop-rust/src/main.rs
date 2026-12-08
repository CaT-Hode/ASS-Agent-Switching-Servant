#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
mod glass;
mod host;

use std::sync::Arc;

use serde_json::Value;
use tauri::{Manager, State, WebviewWindow};

use backend::Backend;

#[tauri::command]
async fn ass_call(
    window: WebviewWindow,
    backend: State<'_, Arc<Backend>>,
    method: String,
    args: Vec<Value>,
) -> Result<Value, String> {
    let sender = window.label();
    let allowed = match sender {
        "main" => method.starts_with("ass:"),
        "widget" => method.starts_with("ass-widget:"),
        _ => return Err("ASS 窗口不可用".into()),
    };
    if !allowed && method != "frontend:ready" {
        return Err("不支持的 ASS 窗口操作".into());
    }
    backend.call(sender, method, args).await
}

fn main() {
    let mut builder = tauri::Builder::default();
    if !host::is_isolated() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            backend::event(app, "desktop:second-instance", Value::Null);
        }));
    }

    builder
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![ass_call])
        .setup(|app| {
            if host::legacy_profile_active() {
                host::fatal(
                    app.handle(),
                    "旧版 ASS 正在使用同一个数据目录。请退出旧版 ASS 后，再打开新版。".into(),
                );
                return Ok(());
            }
            host::setup_tray(app.handle())?;
            match Backend::start(app.handle()) {
                Ok(backend) => {
                    app.manage(backend);
                }
                Err(error) => host::fatal(app.handle(), format!("无法启动 ASS 后台服务：{error}")),
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("could not initialize the ASS desktop application")
        .run(|app, event| match event {
            tauri::RunEvent::ExitRequested {
                api, code: None, ..
            } => api.prevent_exit(),
            tauri::RunEvent::Exit => {
                let _ = glass::request(app, "glass-stop", &Value::Null);
                if let Some(backend) = app.try_state::<Arc<Backend>>() {
                    backend.stop();
                }
            }
            _ => {}
        });
}
