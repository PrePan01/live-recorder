//! Sparkle's controller lives on the Cocoa main thread for the app's lifetime.
use std::{
    ffi::{CStr, CString},
    os::raw::c_char,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, OnceLock,
    },
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};

static STOPPED_SERVICE: AtomicBool = AtomicBool::new(false);
static APP: OnceLock<AppHandle> = OnceLock::new();
static LIBRARY: OnceLock<libloading::Library> = OnceLock::new();

fn library_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let contents = exe.parent()?.parent()?;
    Some(contents.join("Frameworks/libLiveRecorderUpdater.dylib"))
}

pub fn available() -> bool {
    static AVAILABLE: OnceLock<bool> = OnceLock::new();
    *AVAILABLE.get_or_init(|| {
        library_path().is_some_and(|p| p.is_file())
            && std::process::Command::new("/usr/bin/sw_vers")
                .arg("-productVersion")
                .output()
                .ok()
                .and_then(|r| String::from_utf8(r.stdout).ok())
                .and_then(|s| s.trim().split('.').next()?.parse::<u32>().ok())
                .is_some_and(|major| major >= 12)
    })
}

// Called on Sparkle's worker queue, only after the user requests installation.
extern "C" fn prepare() -> bool {
    let Some(app) = APP.get() else { return false };
    let backend = &app.state::<crate::ShellState>().backend;
    match backend.stop_for_update() {
        Ok(Some(was_running)) => {
            STOPPED_SERVICE.store(was_running, Ordering::SeqCst);
            true
        }
        result => {
            let text = if result.is_err() {
                "正在等待本地服务就绪，随后继续安装更新"
            } else {
                "录制或保存任务结束后将自动安装更新并重启"
            };
            let _ = app.emit("update:waiting", text);
            false
        }
    }
}

extern "C" fn restore() {
    if !STOPPED_SERVICE.swap(false, Ordering::SeqCst) {
        return;
    }
    let Some(app) = APP.get() else { return };
    let state = app.state::<crate::ShellState>();
    match state.backend.start() {
        Ok(instance) => {
            state.set_boot(app, crate::BootState::Ready);
            let _ = app.emit("boot:recovered", instance);
        }
        Err(_) => state.set_boot(app, crate::BootState::Degraded),
    }
}

pub fn start(app: &AppHandle, version: &str) -> Result<(), String> {
    let version = semver::Version::parse(version).map_err(|e| e.to_string())?;
    let name = format!("Live.Recorder_{version}_appcast.xml");
    let mirror = format!("{}/{name}", super::updates::MIRROR_ORIGIN);
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|e| e.to_string())?;
    let feed = if client
        .head(&mirror)
        .send()
        .is_ok_and(|r| r.status().is_success())
    {
        mirror
    } else {
        format!("{}v{version}/{name}", super::updates::RELEASE_PREFIX)
    };
    let feed = CString::new(feed).map_err(|e| e.to_string())?;
    let _ = APP.set(app.clone());
    let (tx, rx) = mpsc::channel();
    app.run_on_main_thread(move || {
        let result = (|| {
            let path = library_path().ok_or("无法定位 macOS 更新组件")?;
            // Keep both the dynamic library and its Objective-C classes loaded.
            if LIBRARY.get().is_none() {
                let lib = unsafe { libloading::Library::new(path) }
                    .map_err(|e| format!("无法载入更新组件：{e}"))?;
                let _ = LIBRARY.set(lib);
            }
            type Start = unsafe extern "C" fn(
                *const c_char,
                extern "C" fn() -> bool,
                extern "C" fn(),
            ) -> *mut c_char;
            let start = unsafe { LIBRARY.get().unwrap().get::<Start>(b"lr_start_sparkle\0") }
                .map_err(|e| e.to_string())?;
            let error = unsafe { start(feed.as_ptr(), prepare, restore) };
            if error.is_null() {
                return Ok(());
            }
            let message = unsafe { CStr::from_ptr(error) }
                .to_string_lossy()
                .into_owned();
            unsafe {
                libc::free(error.cast());
            }
            Err(message)
        })();
        let _ = tx.send(result);
    })
    .map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())?
}
