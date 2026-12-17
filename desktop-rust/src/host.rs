use std::{env, path::Path, str::FromStr};

use serde_json::{json, Value};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    window::Color,
    AppHandle, LogicalPosition, LogicalSize, Manager, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{
    DialogExt, FilePath, MessageDialogButtons, MessageDialogKind, MessageDialogResult,
};
use tauri_plugin_opener::OpenerExt;

use crate::{backend, glass};

type Reply = Result<Value, String>;

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

fn flag(value: &Value, key: &str, fallback: bool) -> bool {
    value[key].as_bool().unwrap_or(fallback)
}

fn number(value: &Value, key: &str, fallback: f64) -> f64 {
    value[key].as_f64().unwrap_or(fallback)
}

fn label(input: &Value) -> &str {
    input["label"].as_str().unwrap_or("main")
}

fn as_text(error: impl ToString) -> String {
    error.to_string()
}

pub fn fatal(app: &AppHandle, message: String) {
    eprintln!("{message}");
    if env::args().any(|arg| arg == "--qa") {
        app.exit(1);
    } else {
        let handle = app.clone();
        app.dialog()
            .message(message)
            .title("ASS 启动失败")
            .kind(MessageDialogKind::Error)
            .show(move |_| handle.exit(1));
    }
}

pub fn is_isolated() -> bool {
    profile_override().is_some()
}

fn profile_override() -> Option<std::ffi::OsString> {
    env::var_os("ASS_TEST_DATA")
        .filter(|path| !path.is_empty() && env::args().any(|arg| arg == "--qa"))
        .or_else(|| env::var_os("ASS_DATA_DIR").filter(|path| !path.is_empty()))
}

pub fn legacy_profile_active() -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowExW, HWND_MESSAGE};
        let profile = match profile_override() {
            Some(path) => path.into(),
            None => {
                let root = env::var_os("APPDATA")
                    .filter(|path| !path.is_empty())
                    .or_else(|| env::var_os("USERPROFILE"));
                let Some(root) = root else {
                    return false;
                };
                Path::new(&root).join("AI Switch Servant")
            }
        };
        let profile = std::path::absolute(&profile).unwrap_or(profile);
        let title = profile
            .as_os_str()
            .encode_wide()
            .chain([0])
            .collect::<Vec<_>>();
        // Electron's Chromium singleton names its message-only window with its user-data path.
        let class = "Chrome_MessageWindow\0".encode_utf16().collect::<Vec<_>>();
        return !unsafe {
            FindWindowExW(
                HWND_MESSAGE,
                std::ptr::null_mut(),
                class.as_ptr(),
                title.as_ptr(),
            )
        }
        .is_null();
    }
    #[cfg(not(windows))]
    false
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "打开 ASS", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "exit", "退出…", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&open, &separator, &exit])?;
    let mut tray = TrayIconBuilder::with_id("ass")
        .tooltip("ASS · 模型随你切")
        .show_menu_on_left_click(false)
        .menu(&menu)
        .on_menu_event(|app, event| {
            if matches!(event.id().as_ref(), "open" | "exit") {
                backend::event(
                    app,
                    "desktop:tray",
                    json!({ "action": event.id().as_ref() }),
                );
            }
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                }
            ) {
                backend::event(
                    tray.app_handle(),
                    "desktop:tray",
                    json!({ "action": "open" }),
                );
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

pub fn monitors(app: &AppHandle) -> Value {
    let primary = app.primary_monitor().ok().flatten();
    let monitors = app.available_monitors().unwrap_or_default().into_iter().enumerate().map(|(id, monitor)| {
        let factor = monitor.scale_factor();
        let bounds = monitor.work_area();
        let position = bounds.position.to_logical::<i32>(factor);
        let size = bounds.size.to_logical::<u32>(factor);
        json!({
            "id": id + 1,
            "primary": primary.as_ref().is_some_and(|main| main.position() == monitor.position()),
            "scaleFactor": factor,
            "workArea": { "x": position.x, "y": position.y, "width": size.width, "height": size.height },
        })
    }).collect::<Vec<_>>();
    Value::Array(monitors)
}

pub fn system_dark() -> bool {
    #[cfg(windows)]
    {
        use winreg::{enums::HKEY_CURRENT_USER, RegKey};
        return RegKey::predef(HKEY_CURRENT_USER)
            .open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
            .and_then(|key| key.get_value::<u32, _>("AppsUseLightTheme"))
            .is_ok_and(|value| value == 0);
    }
    #[cfg(not(windows))]
    false
}

pub fn reduced_motion() -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SystemParametersInfoW, SPI_GETCLIENTAREAANIMATION,
        };
        let mut animation = 1i32;
        let ok = unsafe {
            SystemParametersInfoW(
                SPI_GETCLIENTAREAANIMATION,
                0,
                (&mut animation as *mut i32).cast(),
                0,
            )
        };
        return ok != 0 && animation == 0;
    }
    #[cfg(not(windows))]
    false
}

pub fn system_proxy_direct() -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::{
            Foundation::GlobalFree,
            Networking::WinHttp::{
                WinHttpGetIEProxyConfigForCurrentUser, WINHTTP_CURRENT_USER_IE_PROXY_CONFIG,
            },
        };
        let mut config = WINHTTP_CURRENT_USER_IE_PROXY_CONFIG::default();
        unsafe {
            let available = WinHttpGetIEProxyConfigForCurrentUser(&mut config) != 0;
            let direct = available
                && config.fAutoDetect == 0
                && config.lpszAutoConfigUrl.is_null()
                && config.lpszProxy.is_null();
            for value in [
                config.lpszAutoConfigUrl,
                config.lpszProxy,
                config.lpszProxyBypass,
            ] {
                if !value.is_null() {
                    GlobalFree(value.cast());
                }
            }
            return direct;
        }
    }
    #[cfg(not(windows))]
    false
}

fn window_state(window: &WebviewWindow) -> Value {
    let factor = window.scale_factor().unwrap_or(1.0);
    let position = window
        .outer_position()
        .ok()
        .map(|position| position.to_logical::<i32>(factor));
    let size = window
        .inner_size()
        .ok()
        .map(|size| size.to_logical::<u32>(factor));
    let active = window.is_focused().unwrap_or(false);
    #[cfg(windows)]
    let hwnd = window
        .hwnd()
        .ok()
        .map(|hwnd| format!("{:x}", hwnd.0 as usize));
    #[cfg(not(windows))]
    let hwnd: Option<String> = None;
    json!({
        "label": window.label(),
        "x": position.map_or(0, |position| position.x), "y": position.map_or(0, |position| position.y),
        "width": size.map_or(0, |size| size.width), "height": size.map_or(0, |size| size.height),
        "active": active, "focused": active,
        "maximized": window.is_maximized().unwrap_or(false),
        "minimized": window.is_minimized().unwrap_or(false),
        "visible": window.is_visible().unwrap_or(false),
        "hwndHex": hwnd,
    })
}

fn send_window_event(window: &WebviewWindow, name: &str) {
    let mut payload = if name == "closed" {
        json!({ "label": window.label() })
    } else {
        window_state(window)
    };
    payload["event"] = name.into();
    backend::event(window.app_handle(), "desktop:window", payload);
}

fn create_window(app: &AppHandle, input: &Value) -> Reply {
    let label = label(input);
    if !matches!(label, "main" | "widget") {
        return Err("ASS 窗口标签无效".into());
    }
    if let Some(window) = app.get_webview_window(label) {
        return Ok(window_state(&window));
    }
    let options = input.get("options").unwrap_or(input);
    let widget = label == "widget";
    let page = if widget {
        "request-widget.html"
    } else {
        "index.html"
    };
    let title = options["title"].as_str().unwrap_or(if widget {
        "ASS · 实时请求"
    } else {
        "ASS · 模型随你切"
    });
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App(page.into()))
        .title(title)
        .inner_size(
            number(options, "width", 1380.0),
            number(options, "height", 930.0),
        )
        .visible(flag(options, "show", !widget))
        .focused(!widget)
        .decorations(false)
        .transparent(widget)
        .shadow(!widget)
        .resizable(flag(options, "resizable", true))
        .maximizable(flag(options, "maximizable", !widget))
        .maximized(flag(options, "maximized", false))
        .minimizable(flag(options, "minimizable", !widget))
        .always_on_top(flag(options, "alwaysOnTop", widget))
        .skip_taskbar(flag(options, "skipTaskbar", widget))
        .disable_drag_drop_handler()
        .on_navigation(|url| {
            matches!(url.host_str(), Some("tauri.localhost")) || url.scheme() == "tauri"
        })
        .on_new_window(|_, _| NewWindowResponse::Deny);
    if let Some(path) = profile_override() {
        builder = builder.data_directory(Path::new(&path).join("webview"));
    }
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone()).map_err(as_text)?;
    }
    if let (Some(x), Some(y)) = (options["x"].as_f64(), options["y"].as_f64()) {
        builder = builder.position(x, y);
    }
    if let (Some(width), Some(height)) =
        (options["minWidth"].as_f64(), options["minHeight"].as_f64())
    {
        builder = builder.min_inner_size(width, height);
    }
    if let Ok(color) = Color::from_str(text(options, "backgroundColor")) {
        builder = builder.background_color(color);
    }
    let window = builder.build().map_err(as_text)?;
    if widget {
        let owner = window.clone();
        window
            .run_on_main_thread(move || register_widget_session(&owner))
            .map_err(as_text)?;
    }
    let owner = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            send_window_event(&owner, "close");
        }
        WindowEvent::Destroyed => send_window_event(&owner, "closed"),
        WindowEvent::Focused(true) => send_window_event(&owner, "focus"),
        WindowEvent::Focused(false) => send_window_event(&owner, "blur"),
        WindowEvent::Moved(_) => send_window_event(&owner, "move"),
        WindowEvent::Resized(_) => send_window_event(&owner, "resize"),
        WindowEvent::ScaleFactorChanged { .. } => {
            backend::event(
                owner.app_handle(),
                "desktop:monitors",
                monitors(owner.app_handle()),
            );
            send_window_event(&owner, "resize");
        }
        WindowEvent::ThemeChanged(_) => backend::event(
            owner.app_handle(),
            "desktop:theme",
            json!({
                "systemDark": system_dark(), "reducedMotion": reduced_motion(),
            }),
        ),
        _ => {}
    });
    Ok(window_state(&window))
}

#[cfg(windows)]
fn register_widget_session(window: &WebviewWindow) {
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        System::RemoteDesktop::{
            WTSRegisterSessionNotification, WTSUnRegisterSessionNotification,
            NOTIFY_FOR_THIS_SESSION,
        },
        UI::{
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                WM_DISPLAYCHANGE, WM_NCDESTROY, WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK,
                WTS_SESSION_UNLOCK,
            },
        },
    };
    unsafe extern "system" fn session_event(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        id: usize,
        state: usize,
    ) -> LRESULT {
        if message == WM_NCDESTROY {
            WTSUnRegisterSessionNotification(hwnd);
            RemoveWindowSubclass(hwnd, Some(session_event), id);
            drop(Box::from_raw(state as *mut AppHandle));
        } else {
            let app = &*(state as *const AppHandle);
            if message == WM_WTSSESSION_CHANGE {
                let event = match wparam as u32 {
                    WTS_SESSION_LOCK => Some("lock-screen"),
                    WTS_SESSION_UNLOCK => Some("unlock-screen"),
                    _ => None,
                };
                if let Some(event) = event {
                    backend::event(app, "desktop:power", json!({ "event": event }));
                }
            } else if message == WM_DISPLAYCHANGE {
                backend::event(app, "desktop:monitors", monitors(app));
            }
        }
        DefSubclassProc(hwnd, message, wparam, lparam)
    }

    if let Ok(hwnd) = window.hwnd() {
        let state = Box::into_raw(Box::new(window.app_handle().clone()));
        let hwnd = hwnd.0.cast();
        unsafe {
            if SetWindowSubclass(hwnd, Some(session_event), 1, state as usize) == 0 {
                drop(Box::from_raw(state));
            } else {
                WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION);
            }
        }
    }
}

#[cfg(not(windows))]
fn register_widget_session(_window: &WebviewWindow) {}

fn window_request(app: &AppHandle, method: &str, input: &Value) -> Reply {
    if method == "window-create" {
        return create_window(app, input);
    }
    let window = app
        .get_webview_window(label(input))
        .ok_or_else(|| "ASS 窗口不可用".to_string())?;
    let event = match method {
        "window-state" => None,
        "window-show" => {
            if window.is_minimized().map_err(as_text)? {
                window.unminimize().map_err(as_text)?;
                send_window_event(&window, "restore");
            }
            if window.label() == "widget" {
                window.set_always_on_top(true).map_err(as_text)?;
            }
            window.show().map_err(as_text)?;
            if flag(input, "focus", window.label() == "main") {
                window.set_focus().map_err(as_text)?;
            }
            Some("show")
        }
        "window-focus" => {
            window.set_focus().map_err(as_text)?;
            None
        }
        "window-hide" => {
            window.hide().map_err(as_text)?;
            Some("hide")
        }
        "window-close" => {
            window.close().map_err(as_text)?;
            None
        }
        "window-destroy" => {
            if window.label() == "widget" {
                let _ = glass::request(app, "glass-stop", input);
            }
            window.destroy().map_err(as_text)?;
            return Ok(Value::Null);
        }
        "window-background" => {
            let color = Color::from_str(
                input["color"]
                    .as_str()
                    .unwrap_or_else(|| text(input, "value")),
            )
            .map_err(as_text)?;
            window.set_background_color(Some(color)).map_err(as_text)?;
            None
        }
        "window-resize" => {
            window
                .set_size(LogicalSize::new(
                    number(input, "width", 360.0),
                    number(input, "height", 60.0),
                ))
                .map_err(as_text)?;
            if let (Some(x), Some(y)) = (input["x"].as_f64(), input["y"].as_f64()) {
                window
                    .set_position(LogicalPosition::new(x, y))
                    .map_err(as_text)?;
            }
            None
        }
        "window-drag" => {
            window.start_dragging().map_err(as_text)?;
            None
        }
        "window-minimize" => {
            window.minimize().map_err(as_text)?;
            Some("minimize")
        }
        "window-maximize" => {
            window.maximize().map_err(as_text)?;
            Some("maximize")
        }
        "window-restore" => {
            let event = if window.is_minimized().map_err(as_text)? {
                window.unminimize().map_err(as_text)?;
                "restore"
            } else {
                window.unmaximize().map_err(as_text)?;
                "unmaximize"
            };
            Some(event)
        }
        "window-menu" => None,
        "window-system-menu" => {
            system_menu(&window, input)?;
            None
        }
        _ => return Err(format!("不支持的 ASS 窗口操作 {method}")),
    };
    if let Some(event) = event {
        send_window_event(&window, event);
    }
    Ok(window_state(&window))
}

fn system_menu(window: &WebviewWindow, input: &Value) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::{
            Foundation::POINT,
            UI::WindowsAndMessaging::{
                GetCursorPos, GetSystemMenu, PostMessageW, SetForegroundWindow, TrackPopupMenuEx,
                TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_SYSCOMMAND,
            },
        };
        let hwnd = window.hwnd().map_err(as_text)?.0.cast();
        let mut point = POINT { x: 0, y: 0 };
        unsafe {
            let menu = GetSystemMenu(hwnd, 0);
            if menu.is_null() || GetCursorPos(&mut point) == 0 {
                return Ok(());
            }
            let _ = input;
            SetForegroundWindow(hwnd);
            let command = TrackPopupMenuEx(
                menu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON,
                point.x,
                point.y,
                hwnd,
                std::ptr::null(),
            );
            if command != 0 {
                PostMessageW(hwnd, WM_SYSCOMMAND, command as usize, 0);
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (window, input);
    Ok(())
}

fn dialog_paths(paths: Vec<FilePath>) -> Vec<String> {
    paths
        .into_iter()
        .filter_map(|path| path.into_path().ok())
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}

fn file_dialog(
    app: &AppHandle,
    input: &Value,
    save: bool,
    reply: impl FnOnce(Reply) + Send + 'static,
) {
    let mut dialog = app.dialog().file();
    if let Some(window) = app.get_webview_window(label(input)) {
        dialog = dialog.set_parent(&window);
    }
    if let Some(title) = input["title"].as_str() {
        dialog = dialog.set_title(title);
    }
    if let Some(path) = input["defaultPath"].as_str().map(Path::new) {
        if path.is_dir() {
            dialog = dialog.set_directory(path);
        } else {
            if let Some(parent) = path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
            {
                dialog = dialog.set_directory(parent);
            }
            if let Some(name) = path.file_name().and_then(|name| name.to_str()) {
                dialog = dialog.set_file_name(name);
            }
        }
    }
    if let Some(filters) = input["filters"].as_array() {
        for filter in filters {
            if let Some(extensions) = filter["extensions"].as_array() {
                let extensions = extensions
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>();
                dialog = dialog.add_filter(text(filter, "name"), &extensions);
            }
        }
    }
    let paths = move |result: Option<Vec<FilePath>>| {
        let paths = dialog_paths(result.unwrap_or_default());
        reply(Ok(if save {
            json!({ "canceled": paths.is_empty(), "filePath": paths.first() })
        } else {
            json!({ "canceled": paths.is_empty(), "filePaths": paths })
        }));
    };
    let property = |name: &str| {
        input["properties"]
            .as_array()
            .is_some_and(|flags| flags.iter().any(|flag| flag.as_str() == Some(name)))
    };
    match (save, property("openDirectory"), property("multiSelections")) {
        (true, _, _) => dialog.save_file(|path| paths(path.map(|path| vec![path]))),
        (false, true, true) => dialog.pick_folders(paths),
        (false, true, false) => dialog.pick_folder(|path| paths(path.map(|path| vec![path]))),
        (false, false, true) => dialog.pick_files(paths),
        (false, false, false) => dialog.pick_file(|path| paths(path.map(|path| vec![path]))),
    }
}

fn message_dialog(
    app: &AppHandle,
    input: &Value,
    error: bool,
    reply: impl FnOnce(Reply) + Send + 'static,
) {
    let message = text(input, "message");
    let detail = text(input, "detail");
    let title = input["title"].as_str().unwrap_or("ASS");
    let kind = match text(input, "type") {
        _ if error => MessageDialogKind::Error,
        "error" => MessageDialogKind::Error,
        "warning" => MessageDialogKind::Warning,
        _ => MessageDialogKind::Info,
    };
    let mut dialog = app
        .dialog()
        .message(if detail.is_empty() {
            message.into()
        } else {
            format!("{message}\n\n{detail}")
        })
        .title(title)
        .kind(kind);
    if let Some(window) = app.get_webview_window(label(input)) {
        dialog = dialog.parent(&window);
    }
    let labels = input["buttons"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let cancel = input["cancelId"].as_u64().unwrap_or(0) as usize;
    let buttons = match labels.as_slice() {
        [one] => MessageDialogButtons::OkCustom(one.clone()),
        [first, second] => MessageDialogButtons::OkCancelCustom(first.clone(), second.clone()),
        [first, second, third] => {
            MessageDialogButtons::YesNoCancelCustom(first.clone(), second.clone(), third.clone())
        }
        _ => MessageDialogButtons::Ok,
    };
    dialog.buttons(buttons).show_with_result(move |result| {
        let response = match result {
            MessageDialogResult::Custom(label) => labels
                .iter()
                .position(|candidate| candidate == &label)
                .unwrap_or(cancel),
            MessageDialogResult::Ok | MessageDialogResult::Yes => 0,
            MessageDialogResult::No => 1,
            MessageDialogResult::Cancel => cancel,
        };
        reply(Ok(
            json!({ "response": response, "checkboxChecked": false }),
        ));
    });
}

pub fn request(
    app: &AppHandle,
    method: &str,
    input: &Value,
    reply: impl FnOnce(Reply) + Send + 'static,
) {
    let operation: Reply = match method {
        "dialog-open" | "dialog-save" => {
            return file_dialog(app, input, method == "dialog-save", reply)
        }
        "dialog-message" | "dialog-error" => {
            return message_dialog(app, input, method == "dialog-error", reply)
        }
        "app-quit" => {
            reply(Ok(Value::Null));
            app.exit(number(input, "code", 0.0) as i32);
            return;
        }
        "network-proxy" => Ok(if system_proxy_direct() {
            Value::String(String::new())
        } else {
            Value::Null
        }),
        "clipboard-write" => app
            .clipboard()
            .write_text(text(input, "text"))
            .map(|_| Value::Null)
            .map_err(as_text),
        "clipboard-read" => app
            .clipboard()
            .read_text()
            .map(Value::String)
            .map_err(as_text),
        "clipboard-clear" => app
            .clipboard()
            .clear()
            .map(|_| Value::Null)
            .map_err(as_text),
        "shell-open-external" => app
            .opener()
            .open_url(text(input, "value"), None::<&str>)
            .map(|_| Value::Null)
            .map_err(as_text),
        "shell-open-path" => Ok(Value::String(
            app.opener()
                .open_path(text(input, "value"), None::<&str>)
                .err()
                .map_or_else(String::new, as_text),
        )),
        "shell-reveal" => app
            .opener()
            .reveal_item_in_dir(text(input, "value"))
            .map(|_| Value::Null)
            .map_err(as_text),
        _ if method.starts_with("window-") => window_request(app, method, input),
        _ if method.starts_with("glass-") => glass::request(app, method, input),
        _ => Err(format!("不支持的 ASS 本机操作 {method}")),
    };
    reply(operation);
}
