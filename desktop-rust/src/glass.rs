#[cfg(windows)]
mod windows {
    use std::{env, ffi::c_void, path::Path, sync::OnceLock};

    use libloading::os::windows::{
        Library, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
    };
    use serde::Serialize;
    use serde_json::Value;
    use tauri::{AppHandle, Manager};

    // Mirror the shared native/request-glass.h layouts used by both desktop hosts.
    #[repr(C)]
    struct Options {
        radius: f64,
        bezel_width: f64,
        distortion: f64,
        inset: f64,
        width: f64,
        height: f64,
        rows: f64,
        heat_height: f64,
        summary_height: f64,
        quota_height: f64,
        row_height: f64,
        content_inset: f64,
        section_gap: f64,
        heat_bottom: f64,
        reduced_motion: f64,
    }

    impl Options {
        fn new(input: &Value) -> Self {
            let number = |key: &str| input[key].as_f64().unwrap_or(f64::NAN);
            Self {
                radius: number("radius"),
                bezel_width: number("bezelWidth"),
                distortion: number("distortion"),
                inset: number("inset"),
                width: number("width"),
                height: number("height"),
                rows: number("rows"),
                heat_height: number("heatHeight"),
                summary_height: number("summaryHeight"),
                quota_height: number("quotaHeight"),
                row_height: number("rowHeight"),
                content_inset: number("contentInset"),
                section_gap: number("sectionGap"),
                heat_bottom: number("heatBottom"),
                reduced_motion: number("reducedMotion"),
            }
        }
    }

    #[repr(C)]
    #[derive(Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Stats {
        submitted: u64,
        presented: u64,
        captured: u64,
        readback_bytes: u64,
        creates: u64,
        moves: u64,
        light_history_resets: u64,
        capture_ms: f64,
        gpu_ms: f64,
        render_to_present_ms: f64,
        source_age_ms: f64,
        luminance: f64,
        backend: u32,
        error: u32,
        last_capture_error: u32,
        dragging: u32,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        pacer_ms: i32,
    }

    struct Api {
        _library: Library,
        start: unsafe extern "C" fn(*mut c_void) -> i32,
        stop: unsafe extern "C" fn(),
        options: unsafe extern "C" fn(*const Options),
        drag: unsafe extern "C" fn(),
        end_drag: unsafe extern "C" fn(),
        stats: unsafe extern "C" fn(*mut Stats),
    }

    static GLASS: OnceLock<Api> = OnceLock::new();

    impl Api {
        fn load(path: &Path) -> Result<Self, libloading::Error> {
            // A caller supplies the absolute application resource path. Windows
            // resolves DesktopGlass.dll alongside it, plus system dependencies.
            unsafe {
                let library = Library::load_with_flags(
                    path,
                    LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
                )?;
                Ok(Self {
                    start: *library.get(b"RG_Start\0")?,
                    stop: *library.get(b"RG_Stop\0")?,
                    options: *library.get(b"RG_Options\0")?,
                    drag: *library.get(b"RG_Drag\0")?,
                    end_drag: *library.get(b"RG_EndDrag\0")?,
                    stats: *library.get(b"RG_Stats\0")?,
                    _library: library,
                })
            }
        }
    }

    fn load_glass() -> Result<&'static Api, String> {
        if let Some(glass) = GLASS.get() {
            return Ok(glass);
        }
        let executable = env::current_exe().map_err(|error| error.to_string())?;
        let install_dir = executable
            .parent()
            .ok_or("ASS executable has no parent directory")?;
        let location = if env::var_os("ASS_BACKEND_ENTRY").is_some() {
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../native/bin/desktop-glass")
        } else {
            install_dir.join("resources/desktop-glass")
        };
        let glass =
            Api::load(&location.join("RequestGlassHost.dll")).map_err(|error| error.to_string())?;
        let _ = GLASS.set(glass);
        Ok(GLASS
            .get()
            .expect("the desktop glass library was just initialized"))
    }

    // The host dispatcher invokes this on the owning widget HWND's UI thread.
    pub fn request(app: &AppHandle, method: &str, input: &Value) -> Result<Value, String> {
        match method {
            "glass-options" => {
                let glass = load_glass()?;
                let options = Options::new(input);
                unsafe { (glass.options)(&options) };
            }
            "glass-start" => {
                let widget = app.get_webview_window("widget").ok_or("ASS 悬浮窗不可用")?;
                let hwnd = widget.hwnd().map_err(|error| error.to_string())?;
                let glass = load_glass()?;
                let status = unsafe { (glass.start)(hwnd.0.cast()) };
                let error = match status {
                    0 => return Ok(Value::Null),
                    1 => "Glass must attach on the widget UI thread",
                    2 => "Could not exclude widget from desktop capture",
                    3 => "Glass wake window registration failed",
                    4 => "Glass wake window creation failed",
                    _ => "Glass startup failed",
                };
                return Err(error.into());
            }
            "glass-stop" => {
                if let Some(glass) = GLASS.get() {
                    unsafe { (glass.stop)() };
                }
            }
            "glass-drag" => {
                if let Some(glass) = GLASS.get() {
                    unsafe { (glass.drag)() };
                }
            }
            "glass-end-drag" => {
                if let Some(glass) = GLASS.get() {
                    unsafe { (glass.end_drag)() };
                }
            }
            "glass-stats" => {
                if let Some(glass) = GLASS.get() {
                    let mut stats = Stats::default();
                    unsafe { (glass.stats)(&mut stats) };
                    return serde_json::to_value(stats).map_err(|error| error.to_string());
                }
            }
            _ => return Err(format!("不支持的悬浮窗操作 {method}")),
        }
        Ok(Value::Null)
    }
}

#[cfg(windows)]
pub use windows::request;

#[cfg(not(windows))]
pub fn request(
    _app: &tauri::AppHandle,
    _method: &str,
    _input: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    Err("桌面玻璃需要 Windows".into())
}
