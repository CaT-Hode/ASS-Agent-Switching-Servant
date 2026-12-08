use std::{
    collections::HashMap,
    env,
    io::{self, BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, Sender},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;

use crate::host;

type Reply = Result<Value, String>;

pub struct Backend {
    child: Mutex<Child>,
    output: Mutex<Option<Sender<Value>>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Reply>>>,
    sequence: AtomicU64,
    stopping: AtomicBool,
}

impl Backend {
    pub fn start(app: &AppHandle) -> Result<Arc<Self>, Box<dyn std::error::Error>> {
        let executable = env::current_exe()?;
        let install_dir = executable
            .parent()
            .ok_or_else(|| io::Error::other("ASS executable has no parent directory"))?;
        let resources = install_dir.join("resources");
        let backend_entry = env::var_os("ASS_BACKEND_ENTRY");
        let packaged = backend_entry.is_none();
        let entry = backend_entry
            .map(PathBuf::from)
            .unwrap_or_else(|| resources.join("backend.cjs"));
        let node = env::var_os("ASS_NODE_EXECUTABLE")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                if packaged {
                    resources.join("node.exe")
                } else {
                    PathBuf::from("node.exe")
                }
            });
        let mut command = Command::new(node);
        command
            .arg("--use-system-ca")
            .arg(&entry)
            .args(env::args_os().skip(1));
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        let mut child = command.spawn()?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("ASS backend stdin is unavailable"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("ASS backend stdout is unavailable"))?;
        let (output, frames) = mpsc::channel();
        let backend = Arc::new(Self {
            child: Mutex::new(child),
            output: Mutex::new(Some(output)),
            pending: Mutex::default(),
            sequence: AtomicU64::new(0),
            stopping: AtomicBool::new(false),
        });
        let writer = backend.clone();
        thread::spawn(move || {
            if let Err(error) = write_frames(stdin, frames) {
                writer.fail_pending();
                eprintln!("ASS backend pipe write failed: {error}");
            }
        });
        let reader = backend.clone();
        let app_handle = app.clone();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else {
                    break;
                };
                match serde_json::from_str(&line) {
                    Ok(value) => reader.receive(&app_handle, value),
                    Err(error) => eprintln!("ASS backend sent an invalid message: {error}"),
                }
            }
            reader.fail_pending();
            if !reader.stopping.swap(true, Ordering::Relaxed) {
                let status = reader
                    .child
                    .lock()
                    .ok()
                    .and_then(|mut child| child.try_wait().ok().flatten());
                let text = match status {
                    Some(status) => {
                        format!("ASS 后台服务意外退出（{status}）。请检查安装目录是否完整。")
                    }
                    None => "ASS 后台服务已断开。请重新启动 ASS。".to_string(),
                };
                let handle = app_handle.clone();
                if let Err(error) =
                    app_handle.run_on_main_thread(move || host::fatal(&handle, text))
                {
                    eprintln!("could not report backend failure: {error}");
                }
            }
        });
        backend.event(
            "desktop:init",
            json!({
                "executable": executable,
                "resources": resources,
                "version": app.package_info().version.to_string(),
                "argv": env::args().skip(1).collect::<Vec<_>>(),
                "monitors": host::monitors(app),
                "systemDark": host::system_dark(),
                "reducedMotion": host::reduced_motion(),
                "systemProxyDirect": host::system_proxy_direct(),
                "packaged": packaged,
            }),
        );
        Ok(backend)
    }

    fn write(&self, value: Value) -> Result<(), String> {
        self.output
            .lock()
            .map_err(|error| error.to_string())?
            .as_ref()
            .ok_or("ASS 后台服务已退出")?
            .send(value)
            .map_err(|_| "ASS 后台服务已退出".into())
    }

    fn fail_pending(&self) {
        for (_, sender) in self.pending.lock().expect("pending calls poisoned").drain() {
            let _ = sender.send(Err("ASS 后台服务已退出".into()));
        }
    }

    pub fn event(&self, name: &str, payload: Value) {
        if let Err(error) = self.write(json!({ "event": name, "payload": payload })) {
            eprintln!("ASS backend event {name} failed: {error}");
        }
    }

    pub async fn call(&self, sender: &str, method: String, args: Vec<Value>) -> Reply {
        let id = self.sequence.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = oneshot::channel();
        self.pending
            .lock()
            .map_err(|error| error.to_string())?
            .insert(id, tx);
        if let Err(error) =
            self.write(json!({ "id": id, "method": method, "args": args, "sender": sender }))
        {
            self.pending
                .lock()
                .map_err(|error| error.to_string())?
                .remove(&id);
            return Err(error);
        }
        rx.await.map_err(|_| "ASS 后台服务已退出".to_string())?
    }

    fn receive(self: &Arc<Self>, app: &AppHandle, mut value: Value) {
        if let Some(id) = value["id"].as_u64() {
            if let Some(sender) = self
                .pending
                .lock()
                .expect("pending calls poisoned")
                .remove(&id)
            {
                let reply = match value["error"].as_str() {
                    Some(error) => Err(error.into()),
                    None => Ok(value["result"].take()),
                };
                let _ = sender.send(reply);
            }
        } else if !value["hostRequest"].is_null() {
            let id = value["hostRequest"].take();
            if value["method"] == "app-quit" {
                self.stopping.store(true, Ordering::Relaxed);
            }
            let background = matches!(
                value["method"].as_str(),
                Some("window-create" | "network-proxy")
            );
            let backend = self.clone();
            let app_handle = app.clone();
            let fallback = id.clone();
            let operation = move || {
                let method = value["method"].as_str().unwrap_or_default();
                let input = &value["args"][0];
                host::request(&app_handle, method, input, move |reply| {
                    backend.reply(id, reply)
                });
            };
            if background {
                // WebView2 creation pumps its own messages and must be requested off-thread.
                thread::spawn(operation);
            } else if let Err(error) = app.run_on_main_thread(operation) {
                self.reply(fallback, Err(error.to_string()));
            }
        } else if let Some(event) = value["event"].as_str().map(str::to_owned) {
            let payload = value["payload"].take();
            let result = match value["target"].as_str() {
                Some(target @ ("main" | "widget")) => app.emit_to(target, &event, payload),
                None => app.emit(&event, payload),
                Some(_) => return,
            };
            if let Err(error) = result {
                eprintln!("ASS frontend event {event} failed: {error}");
            }
        }
    }

    fn reply(&self, id: Value, result: Reply) {
        let value = match result {
            Ok(result) => json!({ "hostResponse": id, "result": result }),
            Err(error) => json!({ "hostResponse": id, "error": error }),
        };
        if let Err(error) = self.write(value) {
            eprintln!("ASS host reply failed: {error}");
        }
    }

    pub fn stop(&self) {
        self.stopping.store(true, Ordering::Relaxed);
        if let Ok(mut output) = self.output.lock() {
            output.take();
        }
        if let Ok(mut child) = self.child.lock() {
            let deadline = Instant::now() + Duration::from_millis(300);
            while let Ok(None) = child.try_wait() {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    break;
                }
                thread::sleep(Duration::from_millis(20));
            }
            let _ = child.wait();
        }
    }
}

fn write_frames(mut output: impl Write, frames: mpsc::Receiver<Value>) -> io::Result<()> {
    for frame in frames {
        let mut bytes = serde_json::to_vec(&frame)?;
        bytes.push(b'\n');
        output.write_all(&bytes)?;
    }
    Ok(())
}

pub fn event(app: &AppHandle, name: &str, payload: Value) {
    if let Some(backend) = app.try_state::<Arc<Backend>>() {
        backend.event(name, payload);
    }
}
