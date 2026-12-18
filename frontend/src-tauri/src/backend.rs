use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::contract::{AppInstance, DiagnosticItem, Health};

pub const HOST: &str = "127.0.0.1";
const POLL_TIMEOUT: Duration = Duration::from_secs(30);

// Normal starts publish ready.json in the first few hundred milliseconds.
// Back off on slow disks, migrations and repairs without changing the deadline.
fn ready_poll_interval(elapsed: Duration) -> Duration {
    Duration::from_millis(match elapsed.as_millis() {
        0..=499 => 20,
        500..=1999 => 50,
        2000..=4999 => 100,
        _ => 350,
    })
}
/// 停旧换新：SIGTERM 后等待旧后端退出+端口释放的上限，超时升级 SIGKILL（#9 阻塞根因）。
const STOP_OLD_TIMEOUT_SECS: u64 = 10;
const RECOVERY_STABLE_FOR: Duration = Duration::from_secs(5 * 60);

#[derive(Default)]
struct RecoveryState {
    last_started: Option<Instant>,
    last_auto_recovery: Option<Instant>,
}

#[derive(Default)]
enum InitialLaunch {
    #[default]
    Pending,
    Finished(Result<AppInstance, String>),
    Consumed,
}

#[derive(Default)]
struct Lifecycle {
    initial: InitialLaunch,
    recovery: Option<RecoveryState>,
}

/// 后台控制台程序不应在 Windows 上创建独立窗口；仅重定向 stdio 不足以隐藏它。
fn background_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    command.stdin(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

#[derive(Clone)]
struct LaunchConfig {
    cwd: PathBuf,
    node: String,
    args: Vec<String>,
    ready_file: PathBuf,
}

impl LaunchConfig {
    fn discover(manager: &BackendManager) -> Result<Self, String> {
        #[cfg(not(all(windows, not(debug_assertions))))]
        let _ = manager;
        #[cfg(all(windows, not(debug_assertions)))]
        if std::env::var_os("LR_BACKEND_CWD").is_none() {
            let root = bundled_resources_dir().ok_or("无法定位安装目录")?;
            let installed = |name: &str| match fs::metadata(root.join(name)) {
                Ok(meta) => Ok(meta.is_file()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(e) => Err(crate::diagnostics::installation_io(name, &e)),
            };
            if !installed("backend/dist/index.js")? {
                manager.verify_installation()?;
            }
            if std::env::var_os("LR_BACKEND_CMD").is_none() && !installed("node.exe")? {
                return Err(damaged_installation("缺少 node.exe"));
            }
        }
        let cwd = backend_cwd().ok_or_else(|| {
            damaged_installation("缺少 backend/dist/index.js")
        })?;
        Ok(Self {
            cwd,
            node: backend_cmd(),
            args: backend_args(),
            ready_file: ready_file_path().ok_or_else(|| {
                "无法确定状态目录：请检查当前用户的 APPDATA（Windows）或 HOME（macOS）。"
                    .to_string()
            })?,
        })
    }
}

pub struct BackendManager {
    child: Mutex<Option<Child>>,
    instance: Mutex<Option<AppInstance>>,
    // 启动、重试、重启和停止共用同一把锁，不能交错操作同一个后端。
    lifecycle: Mutex<Lifecycle>,
    diagnostics: Mutex<Vec<DiagnosticItem>>,
    repair: Mutex<Option<DiagnosticItem>>,
    config: Option<LaunchConfig>,
}

impl BackendManager {
    pub fn new() -> Self {
        Self {
            child: Mutex::new(None),
            instance: Mutex::new(None),
            lifecycle: Mutex::new(Lifecycle::default()),
            diagnostics: Mutex::new(vec![]),
            repair: Mutex::new(None),
            config: None,
        }
    }

    fn report(&self, key: &str, message: &str) {
        *self.diagnostics.lock().unwrap_or_else(|e| e.into_inner()) = vec![DiagnosticItem::Warn {
            key: key.to_string(),
            message: message.to_string(),
            detail: None,
        }];
    }

    pub fn diagnostics(&self) -> Vec<DiagnosticItem> {
        let mut items = self.diagnostics.lock().unwrap_or_else(|e| e.into_inner()).clone();
        items.extend(self.repair.lock().unwrap_or_else(|e| e.into_inner()).clone());
        items
    }

    pub fn is_running(&self) -> bool {
        self.child
            .lock()
            .ok()
            .and_then(|mut child| {
                child
                    .as_mut()
                    .map(|child| matches!(child.try_wait(), Ok(None)))
            })
            .unwrap_or(false)
    }

    // Setup and the first IPC command race for the same lock. Only the IPC
    // command publishes boot events, even when the WebView loads much later.
    pub fn prestart(&self) {
        let Ok(mut lifecycle) = self.lifecycle.lock() else { return };
        if matches!(lifecycle.initial, InitialLaunch::Pending) {
            let result = self.run_locked(&mut lifecycle.recovery, false);
            lifecycle.initial = InitialLaunch::Finished(result);
        }
    }

    pub fn start(&self) -> Result<AppInstance, String> {
        self.run(false)
    }
    pub fn restart(&self) -> Result<AppInstance, String> {
        self.run(true)
    }

    fn run(&self, restart: bool) -> Result<AppInstance, String> {
        let mut lifecycle = self
            .lifecycle
            .lock()
            .map_err(|_| "服务管理锁不可用".to_string())?;
        let initial = std::mem::replace(&mut lifecycle.initial, InitialLaunch::Consumed);
        if !restart {
            if let InitialLaunch::Finished(result) = initial {
                // Hand off failures once. A user retry must run normally. A
                // process may have exited while the WebView was still loading.
                let instance = result?;
                if fetch_health(instance.port).is_some_and(|h| health_matches(&instance, &h)) {
                    return Ok(instance);
                }
            }
        }
        self.run_locked(&mut lifecycle.recovery, restart)
    }

    fn run_locked(&self, recovery: &mut Option<RecoveryState>, restart: bool) -> Result<AppInstance, String> {
        *self.repair.lock().unwrap_or_else(|e| e.into_inner()) = None;
        self.report("prepare", "正在检查运行环境与本地数据目录");
        let result = (|| {
            let config = self
                .config
                .clone()
                .map(Ok)
                .unwrap_or_else(|| LaunchConfig::discover(self))?;
            if restart {
                self.report("stopping", "正在结束旧服务，保留本地数据");
                self.stop_inner()?;
            }
            self.start_inner(&config)
        })();
        match &result {
            Ok(instance) => {
                *self.instance.lock().unwrap_or_else(|e| e.into_inner()) = Some(instance.clone());
                *self.diagnostics.lock().unwrap_or_else(|e| e.into_inner()) =
                    vec![DiagnosticItem::Ok {
                        key: "service".into(),
                        message: format!("本地服务运行中（{}）", instance.port),
                    }];
                *recovery = Some(RecoveryState {
                    last_started: Some(Instant::now()),
                    last_auto_recovery: None,
                });
            }
            Err(detail) => {
                *self.diagnostics.lock().unwrap_or_else(|e| e.into_inner()) =
                    vec![DiagnosticItem::failure("本地服务暂未就绪", &detail)];
                // 慢启动仍需监控。已退出的进程由此次启动负责，监控线程不再重复处理。
                *recovery = self.is_running().then(RecoveryState::default);
            }
        }
        result
    }

    #[cfg(all(windows, not(debug_assertions)))]
    fn check_after_failure(&self, config: &LaunchConfig) -> Result<(), String> {
        if bundled_resources_dir().is_some_and(|root| config.cwd == root.join("backend")) {
            self.verify_installation()?;
        }
        Ok(())
    }

    #[cfg(all(windows, not(debug_assertions)))]
    fn verify_installation(&self) -> Result<(), String> {
        self.report("verify", "正在校验并修复本地服务文件");
        let result = crate::integrity::check_installation(false);
        let record = match &result {
            Ok(count) => DiagnosticItem::Ok {
                key: "verified".into(),
                message: format!("本次校验已完成，修复了 {count} 个文件"),
            },
            Err(_) => DiagnosticItem::Warn {
                key: "repairFailed".into(),
                message: "本次校验或修复未完成".into(),
                detail: None,
            },
        };
        *self.repair.lock().unwrap_or_else(|e| e.into_inner()) = Some(record);
        result.map(|_| ())
    }

    fn start_inner(&self, config: &LaunchConfig) -> Result<AppInstance, String> {
        let state_dir = config.ready_file.parent().ok_or("状态文件路径无效")?;
        fs::create_dir_all(state_dir)
            .map_err(|e| crate::diagnostics::io_detail(&format!("无法创建状态目录 {}", state_dir.display()), &e))?;
        let log_path = state_dir.join("backend.log");
        if self.is_running() {
            self.report("health", "服务进程仍在启动，正在等待健康检查");
            // 上次观察超时不是进程退出，继续观察同一进程，不重复拉起。
            return self.wait_ready(config, &log_path);
        }
        {
            let mut child = self.child.lock().map_err(|_| "进程管理锁不可用")?;
            if let Some(process) = child.as_mut() {
                process
                    .try_wait()
                    .map_err(|e| format!("读取旧后端状态失败：{e}"))?;
            }
            *child = None;
        }
        if let Some(existing) = read_ready_at(&config.ready_file) {
            let expected = fs::read_to_string(config.cwd.join("package.json"))
                .ok()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
                .and_then(|json| {
                    json.get("version")
                        .and_then(|v| v.as_str())
                        .map(str::to_owned)
                });
            let actual = fetch_health(existing.port).and_then(|health| health.version);
            if expected.is_some() && expected == actual {
                return Ok(existing);
            }
            self.report("stopping", "正在更新旧版本本地服务");
            stop_existing_pid(existing.pid)?;
        }
        // 只有同一个随包 Node 的进程才能作为本应用残留后端处理。
        // 单凭状态文件里的 PID 不足以证明进程归属（PID 可能已被系统复用）。
        if let Some(pid) = read_lock_pid_at(&config.ready_file) {
            if pid_alive(pid) {
                if same_executable(pid, Path::new(&config.node)) {
                    self.report("stopping", "正在恢复上次未正常退出的本地服务");
                    stop_existing_pid(pid)?;
                } else {
                    return Err(format!("状态目录被进程 {pid} 占用，无法确认其属于本客户端。请关闭使用该目录的其他实例后重试；本地数据未更改。"));
                }
            }
        }
        for attempt in 1..=2 {
            self.report(
                if attempt == 1 { "starting" } else { "retrying" },
                if attempt == 1 {
                    "正在启动本地服务"
                } else {
                    "服务意外退出，正在自动恢复（第 2 次）"
                },
            );
            let mut log = open_backend_log(&log_path)?;
            let _ = writeln!(
                log,
                "\n--- backend start attempt {attempt}; node={}; cwd={} ---",
                config.node,
                config.cwd.display()
            );
            let stderr = log
                .try_clone()
                .map_err(|e| crate::diagnostics::io_detail("无法写入启动日志", &e))?;
            let mut command = background_command(&config.node);
            command
                .args(&config.args)
                .current_dir(&config.cwd)
                .stdout(Stdio::from(log))
                .stderr(Stdio::from(stderr))
                .env("LR_EXTRA_ORIGINS", tauri_origin_list())
                .env("LIVE_RECORDER_STATE_DIR", state_dir)
                .env("LIVE_RECORDER_READY_FILE", &config.ready_file)
                .env(
                    "RECORDING_ADAPTER",
                    std::env::var("RECORDING_ADAPTER").unwrap_or_else(|_| "real".into()),
                );
            let child = command.spawn().map_err(|e| {
                // 损坏的 node.exe 可能连进程都无法创建，需先校验再判断原因。
                #[cfg(all(windows, not(debug_assertions)))]
                if let Err(detail) = self.check_after_failure(config) {
                    return format!("{detail}\n无法运行 Node（{}）：{e}", config.node);
                }
                format!(
                    "无法运行 Node（{}）：{e}。请检查安装文件是否完整。",
                    config.node
                )
            })?;
            *self.child.lock().map_err(|_| "进程管理锁不可用")? = Some(child);
            self.report("health", "进程已启动，正在检查本地接口");
            match self.wait_ready(config, &log_path) {
                Ok(instance) => return Ok(instance),
                Err(error) => {
                    // 仅确认进程退出后才自动重试一次；慢启动不触发杀进程/重复启动。
                    if attempt == 2 || self.is_running() {
                        return Err(error);
                    }
                    #[cfg(all(windows, not(debug_assertions)))]
                    self.check_after_failure(config)
                        .map_err(|detail| format!("{detail}\n{error}"))?;
                    std::thread::sleep(Duration::from_millis(500));
                }
            }
        }
        unreachable!()
    }

    fn wait_ready(&self, config: &LaunchConfig, log_path: &Path) -> Result<AppInstance, String> {
        let started = Instant::now();
        let deadline = started + POLL_TIMEOUT;
        loop {
            let pid = {
                let mut guard = self.child.lock().map_err(|_| "进程管理锁不可用")?;
                let child = guard.as_mut().ok_or("启动进程已被停止")?;
                if let Some(status) = child
                    .try_wait()
                    .map_err(|e| format!("读取后端进程状态失败：{e}"))?
                {
                    return Err(exit_detail(status, Some(log_path), false));
                }
                child.id()
            };
            if let Some(instance) = read_ready_at(&config.ready_file) {
                if instance.pid == pid {
                    return Ok(instance);
                }
            }
            if Instant::now() >= deadline {
                return Err(format!("后端进程 {pid} 仍在运行，但本地接口在 30 秒内未就绪。可继续等待后点击重试连接；只有选择重启才会停止此进程。\n日志：{}\n{}", log_path.display(), log_tail(log_path)));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            std::thread::sleep(ready_poll_interval(started.elapsed()).min(remaining));
        }
    }

    /// Return the prior running intent under the same lock as the stop. The
    /// updater also needs to restore a service adopted from a previous launch.
    pub fn stop(&self) -> Result<bool, String> {
        let mut lifecycle = self.lifecycle.lock().map_err(|_| "服务管理锁不可用")?;
        self.stop_locked(&mut lifecycle)
    }

    fn stop_locked(&self, lifecycle: &mut Lifecycle) -> Result<bool, String> {
        let was_running = lifecycle.recovery.is_some();
        lifecycle.initial = InitialLaunch::Consumed;
        self.stop_inner()?;
        lifecycle.recovery = None;
        Ok(was_running)
    }

    // Do not acknowledge cancellation while prepare-exit still owns a recording reservation.
    pub fn cancel_upload_exit(&self, generation: &std::sync::atomic::AtomicU64) {
        generation.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        drop(self.lifecycle.lock());
    }

    // Re-check the same process under the lifecycle lock before stopping it.
    pub fn wait_for_uploads(
        &self,
        instance_id: &str,
        starts: u64,
        failures: u64,
        generation: &std::sync::atomic::AtomicU64,
        ticket: u64,
    ) -> Result<bool, String> {
        use std::sync::atomic::Ordering;
        #[derive(Deserialize)]
        struct Reply {
            ready: bool,
            reason: Option<String>,
        }
        let client = reqwest::blocking::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(4))
            .build().map_err(|e| e.to_string())?;
        let owner = format!("{}-{}-{}", instance_id, std::process::id(), ticket);
        while generation.load(Ordering::SeqCst) == ticket {
            {
                let mut lifecycle = self.lifecycle.lock().map_err(|_| "服务管理锁不可用")?;
                let instance = self.instance.lock().map_err(|_| "实例锁不可用")?.clone()
                    .ok_or("本地服务不可用，已取消自动退出")?;
                if instance.instance_id != instance_id ||
                    !fetch_health(instance.port).is_some_and(|h| health_matches(&instance, &h)) {
                    return Err("本地服务已变化，已取消自动退出".into());
                }
                let release = || {
                    client.post(format!("{}/api/v1/service/release-exit", instance.base_url))
                        .json(&serde_json::json!({ "owner": owner }))
                        .send().and_then(|r| r.error_for_status())
                        .map_err(|_| "无法解除退出预留，请稍后重试录制")
                };
                let reply = client.post(format!("{}/api/v1/service/prepare-exit", instance.base_url))
                    .json(&serde_json::json!({ "starts": starts, "failures": failures, "owner": owner }))
                    .send().and_then(|r| r.error_for_status()).and_then(|r| r.json::<Reply>())
                    .map_err(|_| {
                        let _ = release();
                        "无法确认上传状态，已取消自动退出"
                    })?;
                if let Some(reason) = reply.reason {
                    return Err(reason);
                }
                if reply.ready {
                    if generation.compare_exchange(ticket, ticket + 1, Ordering::SeqCst, Ordering::SeqCst).is_err() {
                        release()?;
                        return Ok(false);
                    }
                    self.stop_locked(&mut lifecycle).inspect_err(|_| { let _ = release(); })?;
                    return Ok(true);
                }
            }
            std::thread::sleep(Duration::from_secs(1));
        }
        Ok(false)
    }

    pub fn stop_for_update(&self) -> Result<Option<bool>, String> {
        let mut lifecycle = self.lifecycle.lock().map_err(|_| "服务管理锁不可用")?;
        let instance = self.instance.lock().map_err(|_| "实例锁不可用")?.clone();
        if let Some(instance) = instance {
            if fetch_health(instance.port).is_some_and(|h| health_matches(&instance, &h)) {
                let response = reqwest::blocking::Client::builder()
                    .no_proxy().redirect(reqwest::redirect::Policy::none())
                    .timeout(Duration::from_secs(3)).build().map_err(|e| e.to_string())?
                    .post(format!("{}/api/v1/service/prepare-update", instance.base_url))
                    .send().and_then(|r| r.error_for_status()).map_err(|e| e.to_string())?;
                #[derive(Deserialize)]
                struct Reply { ready: bool }
                if !response.json::<Reply>().map_err(|e| e.to_string())?.ready {
                    return Ok(None);
                }
            } else if self.is_running() || pid_alive(instance.pid) {
                return Err("无法确认录制状态".into());
            }
        } else if self.is_running() {
            return Err("本地服务尚未就绪".into());
        }
        self.stop_locked(&mut lifecycle).map(Some)
    }

    fn stop_inner(&self) -> Result<(), String> {
        let instance = self.instance.lock().map_err(|_| "实例锁不可用")?.clone();
        if let Some(child) = self.child.lock().map_err(|_| "进程管理锁不可用")?.take() {
            if let Some(instance) = instance.as_ref().filter(|instance| instance.pid == child.id()) {
                finish_wall_recording(instance);
            }
            stop_child(child)?;
        } else if let Some(instance) = instance.as_ref() {
            if fetch_health(instance.port).is_some_and(|health| health_matches(instance, &health)) {
                finish_wall_recording(instance);
                stop_existing_pid(instance.pid)?;
            }
        }
        *self.instance.lock().map_err(|_| "实例锁不可用")? = None;
        Ok(())
    }

    /// Called by the shell monitor. Slow but living processes are deliberately
    /// left alone; only a confirmed child exit can enter one recovery cycle.
    pub fn recover_if_exited(&self) -> Option<Result<AppInstance, String>> {
        // A monitor tick must never queue behind a launch and act on its terminal result.
        let mut lifecycle = self.lifecycle.try_lock().ok()?;
        let result = self.recover_locked(&mut lifecycle.recovery)?;
        if matches!(lifecycle.initial, InitialLaunch::Finished(_)) {
            lifecycle.initial = InitialLaunch::Finished(result.clone());
        }
        Some(result)
    }

    fn recover_locked(&self, lifecycle: &mut Option<RecoveryState>) -> Option<Result<AppInstance, String>> {
        let recovery = lifecycle.as_mut()?;
        let exited = self
            .child
            .lock()
            .ok()?
            .as_mut()
            .and_then(|child| child.try_wait().ok())
            .flatten();
        if exited.is_none() {
            if recovery
                .last_started
                .is_some_and(|started| started.elapsed() >= RECOVERY_STABLE_FOR)
            {
                recovery.last_auto_recovery = None;
            }
            return None;
        }
        *self.child.lock().ok()? = None;
        *self.instance.lock().ok()? = None;
        if recovery.last_auto_recovery.is_some_and(|at| at.elapsed() < RECOVERY_STABLE_FOR) {
            *lifecycle = None;
            let log = self.config.as_ref()
                .map(|config| config.ready_file.clone())
                .or_else(ready_file_path)
                .map(|path| path.with_file_name("backend.log"));
            let detail = exit_detail(exited?, log.as_deref(), true);
            *self.diagnostics.lock().ok()? = vec![DiagnosticItem::failure("本地服务重复退出", &detail)];
            return Some(Err(detail));
        }
        recovery.last_auto_recovery = Some(Instant::now());
        *self.repair.lock().ok()? = None;
        let result = self
            .config
            .clone()
            .map(Ok)
            .unwrap_or_else(|| LaunchConfig::discover(self))
            .and_then(|config| {
                #[cfg(all(windows, not(debug_assertions)))]
                self.check_after_failure(&config)?;
                self.start_inner(&config)
            });
        if let Ok(instance) = &result {
            *self.diagnostics.lock().ok()? = vec![DiagnosticItem::Ok {
                key: "service".into(),
                message: "本地服务已恢复".into(),
            }];
            *self.instance.lock().ok()? = Some(instance.clone());
            recovery.last_started = Some(Instant::now());
        } else if let Err(detail) = &result {
            *lifecycle = None;
            *self.diagnostics.lock().ok()? = vec![DiagnosticItem::failure("本地服务恢复失败", &detail)];
        }
        Some(result)
    }
}

fn backend_cwd() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("LR_BACKEND_CWD") {
        if !explicit.is_empty() {
            return Some(PathBuf::from(explicit));
        }
    }
    // 安装包永远优先使用自己的资源，不受终端当前目录影响。
    if let Some(resources) = bundled_resources_dir() {
        let packaged = resources.join("backend");
        if packaged.join("dist/index.js").is_file() {
            return Some(packaged);
        }
    }
    #[cfg(debug_assertions)]
    {
        let development = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../backend");
        if development.join("dist/index.js").is_file() {
            return Some(development);
        }
    }
    None
}

fn open_backend_log(path: &Path) -> Result<fs::File, String> {
    if fs::metadata(path).is_ok_and(|meta| meta.len() > 1_048_576) {
        let _ = fs::rename(path, path.with_extension("previous.log"));
    }
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| {
            crate::diagnostics::io_detail(&format!("无法写入启动日志 {}", path.display()), &e)
        })
}

// 启动页只显示第一行，诊断页保留完整技术信息。
pub(crate) fn damaged_installation(detail: impl std::fmt::Display) -> String {
    format!("安装文件损坏，请重新安装\n{detail}")
}

fn exit_detail(status: std::process::ExitStatus, log: Option<&Path>, repeated: bool) -> String {
    let tail = log.map(log_tail).unwrap_or_default();
    let damaged = tail.contains("SyntaxError: Invalid or unexpected token") && tail.contains('\0');
    let mut detail = format!("后端进程已退出（{status}）");
    if repeated {
        detail.push_str("，5 分钟内重复退出，已停止自动恢复");
        if !damaged {
            detail.push_str("。请查看诊断后手动重启");
        }
    }
    detail.push('。');
    if let Some(path) = log {
        detail.push_str(&format!("\n日志：{}\n{}", path.display(), tail.replace('\0', "")));
    }
    if damaged {
        damaged_installation(detail)
    } else {
        detail
    }
}

fn log_tail(path: &Path) -> String {
    let Ok(mut file) = fs::File::open(path) else {
        return String::new();
    };
    let offset = file
        .metadata()
        .map(|meta| meta.len().saturating_sub(6000))
        .unwrap_or(0);
    let _ = file.seek(SeekFrom::Start(offset));
    let mut bytes = Vec::new();
    let _ = file.take(6000).read_to_end(&mut bytes);
    let text = String::from_utf8_lossy(&bytes);
    // 只展示当前进程的日志，避免旧异常被误判为本次退出原因。
    text.rfind("--- backend start attempt ")
        .map_or(text.as_ref(), |start| &text[start..])
        .to_owned()
}

fn stop_existing_pid(pid: u32) -> Result<(), String> {
    if pid <= 1 || pid == std::process::id() {
        return Err("拒绝停止无效后端 PID".into());
    }
    if !pid_alive(pid) {
        return Ok(());
    }
    #[cfg(unix)]
    unsafe {
        if libc::kill(pid as i32, libc::SIGTERM) != 0 {
            return Err(format!(
                "无法停止后端 {pid}：{}",
                std::io::Error::last_os_error()
            ));
        }
    }
    #[cfg(windows)]
    {
        let _ = background_command("taskkill")
            .args(["/PID", &pid.to_string(), "/T"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let deadline = Instant::now() + Duration::from_secs(STOP_OLD_TIMEOUT_SECS);
    while pid_alive(pid) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
    }
    if pid_alive(pid) {
        #[cfg(unix)]
        unsafe {
            libc::kill(pid as i32, libc::SIGKILL);
        }
        #[cfg(windows)]
        {
            let _ = background_command("taskkill")
                .args(["/PID", &pid.to_string(), "/F", "/T"])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while pid_alive(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    if pid_alive(pid) {
        Err(format!("后端 {pid} 尚未退出，请检查进程权限后重试。"))
    } else {
        Ok(())
    }
}

#[cfg(unix)]
fn pid_alive(pid: u32) -> bool {
    pid > 1
        && (unsafe { libc::kill(pid as i32, 0) } == 0
            || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM))
}

#[cfg(windows)]
mod win_process {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        pub fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        pub fn GetExitCodeProcess(handle: *mut c_void, code: *mut u32) -> i32;
        pub fn QueryFullProcessImageNameW(
            handle: *mut c_void,
            flags: u32,
            name: *mut u16,
            size: *mut u32,
        ) -> i32;
        pub fn CloseHandle(handle: *mut c_void) -> i32;
    }
}

#[cfg(windows)]
fn pid_alive(pid: u32) -> bool {
    if pid <= 1 {
        return false;
    }
    unsafe {
        let handle = win_process::OpenProcess(0x1000, 0, pid);
        if handle.is_null() {
            return std::io::Error::last_os_error().raw_os_error() == Some(5);
        }
        let mut code = 0;
        let ok = win_process::GetExitCodeProcess(handle, &mut code) != 0;
        win_process::CloseHandle(handle);
        ok && code == 259
    }
}

fn same_executable(pid: u32, expected: &Path) -> bool {
    process_executable(pid)
        .and_then(|path| path.canonicalize().ok())
        .zip(expected.canonicalize().ok())
        .is_some_and(|(actual, expected)| actual == expected)
}

#[cfg(target_os = "macos")]
fn process_executable(pid: u32) -> Option<PathBuf> {
    #[link(name = "proc")]
    extern "C" {
        fn proc_pidpath(pid: i32, buffer: *mut std::ffi::c_void, size: u32) -> i32;
    }
    let mut buffer = vec![0u8; 4096];
    let len = unsafe { proc_pidpath(pid as i32, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    if len <= 0 {
        return None;
    }
    let end = buffer
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(len as usize);
    use std::os::unix::ffi::OsStringExt;
    Some(PathBuf::from(std::ffi::OsString::from_vec(
        buffer[..end].to_vec(),
    )))
}

#[cfg(windows)]
fn process_executable(pid: u32) -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    unsafe {
        let handle = win_process::OpenProcess(0x1000, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut buffer = vec![0u16; 32768];
        let mut length = buffer.len() as u32;
        let ok =
            win_process::QueryFullProcessImageNameW(handle, 0, buffer.as_mut_ptr(), &mut length)
                != 0;
        win_process::CloseHandle(handle);
        ok.then(|| PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length as usize])))
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn process_executable(pid: u32) -> Option<PathBuf> {
    fs::read_link(format!("/proc/{pid}/exe")).ok()
}

/// 定位可用的 node 运行时。优先使用打包进 bundle 的 node（Resources/node），
/// 其次 PATH 中的 node，最后回退到 nvm/usr/local 常见路径（GUI 双击启动时
/// PATH 精简，/usr/bin 通常无 node）。
fn backend_cmd() -> String {
    if let Some(explicit) = std::env::var("LR_BACKEND_CMD").ok() {
        if !explicit.is_empty() {
            return explicit;
        }
    }
    // `tauri dev` copies bundle resources next to target/debug/app. On macOS,
    // executing that copied Node binary can be rejected by the OS even though
    // the original signed binary is valid. The development launcher already
    // requires Node on PATH, so prefer that runtime before inspecting bundled
    // resources. Release builds retain the self-contained runtime below.
    #[cfg(debug_assertions)]
    if command_exists("node") {
        return "node".to_string();
    }
    // 1) Packaged node: <bundle Resources>/node（Windows 为 node.exe）
    if let Some(res) = bundled_resources_dir() {
        let bundled = if cfg!(windows) {
            res.join("node.exe")
        } else {
            res.join("node")
        };
        if bundled.is_file() {
            return bundled.to_string_lossy().to_string();
        }
    }
    // 2) PATH node（dev / 已装系统 node）
    if command_exists("node") {
        return "node".to_string();
    }
    // 3) 常见用户级安装路径（nvm / Homebrew / 独立安装）
    let home = std::env::var("HOME").unwrap_or_default();
    let mut fallbacks = vec![
        format!("{home}/.local/bin/node"),
        "/usr/local/bin/node".to_string(),
        "/opt/homebrew/bin/node".to_string(),
        "/opt/local/bin/node".to_string(),
    ];
    // nvm 下取最高版本
    if let Ok(entries) = std::fs::read_dir(format!("{home}/.nvm/versions/node")) {
        let mut versions = entries
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| p.join("bin/node").exists())
            .collect::<Vec<_>>();
        versions.sort();
        if let Some(latest) = versions.last() {
            fallbacks.insert(0, latest.join("bin/node").to_string_lossy().to_string());
        }
    }
    for p in fallbacks {
        if std::path::Path::new(&p).is_file() {
            return p;
        }
    }
    "node".to_string()
}

/// bundle 内 Resources 目录（macOS: <app>.app/Contents/Resources；Windows: exe 同级）。
fn bundled_resources_dir() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    #[cfg(target_os = "macos")]
    // macOS: exe = .../Contents/MacOS/app → Contents/Resources
    if let Some(contents) = exe.parent().and_then(|p| p.parent()) {
        let res = contents.join("Resources");
        if res.is_dir() {
            return Some(res);
        }
    }
    // Windows / 独立可执行：exe 同级
    exe.parent().map(|p| p.to_path_buf())
}

fn command_exists(cmd: &str) -> bool {
    background_command(cmd)
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn backend_args() -> Vec<String> {
    let explicit = std::env::var("LR_BACKEND_ARGS").ok();
    if let Some(args) = explicit {
        return shell_words(&args);
    }
    // 契约定稿：#99 后端入口为 dist/index.js（调用 startSidecar+installShutdownSignals）。
    vec!["dist/index.js".to_string()]
}

fn shell_words(s: &str) -> Vec<String> {
    s.split_whitespace().map(|w| w.to_string()).collect()
}

fn tauri_origin_list() -> String {
    // The WebView origin must be allowed by the backend's Origin guard.
    // tauri://localhost (Windows) and http://tauri.localhost (macOS).
    "http://localhost:5173,tauri://localhost,http://tauri.localhost".to_string()
}

#[cfg(unix)]
fn stop_child(mut child: Child) -> Result<(), String> {
    if child.try_wait().map_err(|e| e.to_string())?.is_some() {
        return Ok(());
    }
    let pid = child.id() as i32;
    let ret = unsafe { libc::kill(pid, libc::SIGTERM) };
    if ret != 0 {
        return Err("发送 SIGTERM 失败".to_string());
    }
    let deadline = Instant::now() + Duration::from_secs(STOP_OLD_TIMEOUT_SECS);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return Ok(()),
            Err(e) => return Err(format!("等待后端退出失败: {e}")),
            Ok(None) => {}
        }
        if Instant::now() >= deadline {
            // 仅处理本应用持有的子进程，避免断网时优雅退出挂起拖死重启。
            child.kill().map_err(|e| format!("停止后端失败: {e}"))?;
            child.wait().map_err(|e| format!("回收后端失败: {e}"))?;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

#[cfg(windows)]
fn stop_child(mut child: Child) -> Result<(), String> {
    if child.try_wait().map_err(|e| e.to_string())?.is_some() {
        return Ok(());
    }
    // Windows 无 SIGTERM；用 taskkill（不带 /F）向进程发送终止消息，
    // 让后端自己的优雅收束逻辑（删 ready/锁、收束录制）有机会执行。
    let _ = background_command("taskkill")
        .args(["/PID", &child.id().to_string(), "/T"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    // 等待进程退出（上限 5 秒），确保 ready/锁清理完成后再放行。
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if child.try_wait().ok().flatten().is_some() {
            break;
        }
        if Instant::now() >= deadline {
            child.kill().map_err(|e| format!("停止后端失败: {e}"))?;
            child.wait().map_err(|e| format!("回收后端失败: {e}"))?;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

/// 读取受控 ready 文件获取真实 AppInstance（含 OS 分配端口、pid、startedAt）。
/// ready 文件位置：<dataDir>/state/ready.json，其中 dataDir 与后端 defaultDataDir 一致。
pub fn read_ready_file() -> Option<AppInstance> {
    read_ready_at(&ready_file_path()?)
}

fn health_matches(instance: &AppInstance, health: &Health) -> bool {
    health.ready
        && health.instance_id == instance.instance_id
        && health.port == instance.port
        && health.api_version == instance.api_version
        && health.started_at == instance.started_at
}

fn read_ready_at(path: &Path) -> Option<AppInstance> {
    let instance: AppInstance = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
    if instance.pid <= 1
        || instance.port == 0
        || instance.host != HOST
        || instance.api_version != "v1"
        || instance.instance_id.is_empty()
        || instance.base_url != format!("http://{HOST}:{}", instance.port)
    {
        return None;
    }
    let health = fetch_health(instance.port)?;
    health_matches(&instance, &health).then_some(instance)
}

/// 仅使用当前数据目录声明且身份匹配的就绪实例，不扫描/接管其他端口。
pub fn fetch_ready() -> Option<AppInstance> {
    read_ready_file()
}

/// Fixed native-only operation: reuse the bundled SecretStore implementation.
/// The credential stays in an anonymous child-process pipe, never in an HTTP
/// response, command argument, log, or temporary file.
pub(crate) fn read_xiaohongshu_cookie() -> Result<String, String> {
    read_site_cookie("import {KeytarSecretStore} from './dist/security/keychain-store.js';try{const cookie=await new KeytarSecretStore().get('xiaohongshu.cookie');if(!cookie)process.exit(1);process.stdout.write(cookie);}catch{process.exit(1)}")
}

pub(crate) fn read_douyin_cookie() -> Result<String, String> {
    read_site_cookie("import {KeytarSecretStore} from './dist/security/keychain-store.js';import {DouyinAuthorizationStore} from './dist/security/douyin-authorization.js';try{const cookie=await new DouyinAuthorizationStore(new KeytarSecretStore()).cookie();if(!cookie)process.exit(1);process.stdout.write(cookie);}catch{process.exit(1)}")
}

fn read_site_cookie(script: &str) -> Result<String, String> {
    use std::io::Read;
    let cwd = backend_cwd().ok_or("无法定位本地凭据运行环境")?;
    let mut child = background_command(backend_cmd()).current_dir(cwd)
        .args(["--input-type=module", "--eval", script])
        .stdout(Stdio::piped()).stderr(Stdio::null()).spawn()
        .map_err(|_| "无法读取本地网站授权")?;
    let stdout = child.stdout.take().ok_or("无法读取本地网站授权")?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.take(32769).read_to_end(&mut bytes).map(|_| bytes)
    });
    let deadline = Instant::now() + Duration::from_secs(5);
    let success = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => { let _ = child.kill(); let _ = child.wait(); break false; }
        }
    };
    let bytes = reader.join().ok().and_then(Result::ok).ok_or("无法读取本地网站授权")?;
    if !success || bytes.is_empty() || bytes.len() > 32768 { return Err("未读取到有效的网站授权".into()); }
    String::from_utf8(bytes).map_err(|_| "网站授权格式无效".into())
}

pub fn fetch_health(port: u16) -> Option<Health> {
    static CLIENT: OnceLock<Option<reqwest::blocking::Client>> = OnceLock::new();
    let client = CLIENT
        .get_or_init(|| {
            reqwest::blocking::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_millis(800))
                .build()
                .ok()
        })
        .as_ref()?;
    let resp = client
        .get(format!("http://{HOST}:{port}/api/v1/health"))
        .send()
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    #[derive(Deserialize)]
    struct Envelope {
        #[serde(rename = "serviceStatus")]
        service_status: Health,
    }
    resp.json::<Envelope>().ok().map(|body| body.service_status)
}

// Windows taskkill can bypass Node shutdown hooks. Give the active wall recording
// its normal MP4 finalization before requesting process termination.
fn finish_wall_recording(instance: &AppInstance) {
    if !fetch_health(instance.port).is_some_and(|health| health_matches(instance, &health)) {
        return;
    }
    let Ok(client) = reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
    else {
        return;
    };
    #[derive(Deserialize)]
    struct Current {
        task: Option<WallTask>,
    }
    #[derive(Deserialize)]
    struct WallTask {
        id: String,
        state: String,
    }
    let url = format!("http://{HOST}:{}/api/v1/wall-recordings", instance.port);
    let result = client.get(format!("{url}/current")).timeout(Duration::from_millis(800)).send();
    let Some(task) = result.ok().and_then(|response| response.json::<Current>().ok()).and_then(|body| body.task) else {
        return;
    };
    if matches!(task.state.as_str(), "recording" | "saving")
        && task.id.len() == 36
        && task.id.bytes().all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
    {
        let _ = client.post(format!("{url}/{}/stop", task.id)).send();
    }
}

pub fn diagnostic_directory(kind: &str) -> Option<PathBuf> {
    match kind {
        "logs" => Some(ready_file_path()?.parent()?.to_owned()),
        "data" => {
            let file = ready_file_path_for(std::env::consts::OS, |key| match key {
                "LIVE_RECORDER_READY_FILE" | "LIVE_RECORDER_STATE_DIR" | "LR_STATE_DIR" => None,
                _ => std::env::var(key).ok(),
            })?;
            Some(file.parent()?.parent()?.to_owned())
        }
        _ => None,
    }
}

fn ready_file_path() -> Option<PathBuf> {
    ready_file_path_for(std::env::consts::OS, |key| std::env::var(key).ok())
}

// 显式传入平台和环境，便于在任意宿主上验证 Windows 不依赖 HOME。
fn ready_file_path_for(platform: &str, env: impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
    if let Some(path) = env("LIVE_RECORDER_READY_FILE").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(path));
    }
    if let Some(dir) = env("LIVE_RECORDER_STATE_DIR").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(dir).join("ready.json"));
    }
    if let Some(dir) = env("LR_STATE_DIR").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(dir).join("ready.json"));
    }
    // 与后端 defaultDataDir 的开发数据目录覆盖保持一致。
    if let Some(dir) = env("LIVE_RECORDER_DATA_DIR").filter(|dir| !dir.is_empty()) {
        return Some(PathBuf::from(dir).join("state").join("ready.json"));
    }
    // 各平台只读取自身所需变量。Windows 安装环境通常没有 HOME。
    let base = match platform {
        "windows" => PathBuf::from(
            env("APPDATA")
                .filter(|value| !value.is_empty())
                .or_else(|| env("USERPROFILE"))?,
        )
        .join("live-recorder"),
        "macos" => PathBuf::from(env("HOME")?)
            .join("Library")
            .join("Application Support")
            .join("live-recorder"),
        _ => {
            let data_home = match env("XDG_DATA_HOME") {
                Some(dir) => PathBuf::from(dir),
                None => PathBuf::from(env("HOME")?).join(".local").join("share"),
            };
            data_home.join("live-recorder")
        }
    };
    Some(base.join("state").join("ready.json"))
}

fn read_lock_pid_at(ready: &Path) -> Option<u32> {
    let raw = fs::read_to_string(ready.parent()?.join("instance.lock")).ok()?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let pid = u32::try_from(parsed.get("pid")?.as_u64()?).ok()?;
    (pid > 1 && pid != std::process::id()).then_some(pid)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};

    #[test]
    fn running_child_is_recognized_and_reaped() {
        let manager = BackendManager::new();
        let child = Command::new("sleep").arg("30").spawn().unwrap();
        *manager.child.lock().unwrap() = Some(child);
        assert!(manager.is_running());
        manager.stop().unwrap();
        assert!(!manager.is_running());
    }

    #[test]
    fn stop_bounds_wait_for_child_ignoring_sigterm() {
        let mut child = Command::new("sh")
            .args(["-c", "trap '' TERM; echo ready; exec sleep 60"])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        assert_eq!(line.trim(), "ready");
        let started = Instant::now();
        stop_child(child).unwrap();
        assert!(started.elapsed() < Duration::from_secs(20));
    }
}

#[cfg(test)]
mod state_directory_tests {
    use super::*;

    fn resolve(platform: &str, vars: &[(&str, &str)]) -> Option<PathBuf> {
        ready_file_path_for(platform, |key| {
            vars.iter()
                .find(|(name, _)| *name == key)
                .map(|(_, value)| value.to_string())
        })
    }

    #[test]
    fn windows_uses_appdata_without_home() {
        let appdata = r"C:\Users\用户\AppData\Roaming";
        let expected = PathBuf::from(appdata)
            .join("live-recorder")
            .join("state")
            .join("ready.json");
        assert_eq!(resolve("windows", &[("APPDATA", appdata)]), Some(expected));
    }

    #[test]
    fn windows_does_not_use_unix_home() {
        assert_eq!(resolve("windows", &[("HOME", "/home/user")]), None);
    }

    #[test]
    fn explicit_paths_take_precedence_without_platform_environment() {
        let vars = [
            ("LIVE_RECORDER_READY_FILE", "custom/ready.json"),
            ("LIVE_RECORDER_STATE_DIR", "state-override"),
            ("LR_STATE_DIR", "legacy-state"),
            ("LIVE_RECORDER_DATA_DIR", "dev-data"),
        ];
        assert_eq!(
            resolve("windows", &vars),
            Some(PathBuf::from("custom/ready.json"))
        );
        assert_eq!(
            resolve("windows", &vars[1..]),
            Some(PathBuf::from("state-override").join("ready.json"))
        );
        assert_eq!(
            resolve("windows", &vars[2..]),
            Some(PathBuf::from("legacy-state").join("ready.json"))
        );
        assert_eq!(
            resolve("windows", &vars[3..]),
            Some(PathBuf::from("dev-data").join("state").join("ready.json"))
        );
    }

    #[test]
    fn unix_defaults_remain_compatible_with_backend() {
        assert_eq!(
            resolve("macos", &[("HOME", "/Users/test")]),
            Some(PathBuf::from(
                "/Users/test/Library/Application Support/live-recorder/state/ready.json"
            ))
        );
        assert_eq!(
            resolve("linux", &[("HOME", "/home/test")]),
            Some(PathBuf::from(
                "/home/test/.local/share/live-recorder/state/ready.json"
            ))
        );
        assert_eq!(
            resolve("linux", &[("XDG_DATA_HOME", "/data")]),
            Some(PathBuf::from("/data/live-recorder/state/ready.json"))
        );
    }
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    static NEXT: AtomicUsize = AtomicUsize::new(0);

    fn fixture(crash: bool) -> BackendManager {
        let dir = std::env::temp_dir().join(format!(
            "lr-lifecycle-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("package.json"), r#"{"version":"test"}"#).unwrap();
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/backend.cjs");
        let mut manager = BackendManager::new();
        let mut args = vec![script.to_string_lossy().into_owned()];
        if crash {
            args.push("--crash".into());
        }
        manager.config = Some(LaunchConfig {
            cwd: dir.clone(),
            node: std::env::var("LR_TEST_NODE").unwrap_or_else(|_| "node".into()),
            args,
            ready_file: dir.join("ready.json"),
        });
        manager
    }

    #[test]
    fn exit_wait_checks_identity_failure_and_idle_before_stopping() {
        let manager = fixture(false);
        let id = manager.start().unwrap().instance_id;
        let generation = std::sync::atomic::AtomicU64::new(1);
        assert!(manager.wait_for_uploads("stale", 1, 0, &generation, 1).is_err());
        assert!(manager.wait_for_uploads(&id, 1, 1, &generation, 1).unwrap_err().contains("上传失败"));
        assert!(manager.is_running());
        assert!(manager.wait_for_uploads(&id, 1, 0, &generation, 1).unwrap());
        assert!(!manager.is_running());
        assert!(!manager.wait_for_uploads(&id, 1, 0, &generation, 1).unwrap());
    }

    #[test]
    fn cancelling_exit_wait_leaves_the_service_running() {
        let manager = fixture(false);
        let id = manager.start().unwrap().instance_id;
        let generation = std::sync::atomic::AtomicU64::new(1);
        std::thread::scope(|scope| {
            let waiting = scope.spawn(|| manager.wait_for_uploads(&id, 0, 0, &generation, 1));
            std::thread::sleep(Duration::from_millis(200));
            generation.store(2, Ordering::SeqCst);
            assert!(!waiting.join().unwrap().unwrap());
        });
        assert!(manager.is_running());
        manager.stop().unwrap();
    }

    #[test]
    fn cancellation_during_prepare_releases_only_its_reservation() {
        let manager = fixture(false);
        let id = manager.start().unwrap().instance_id;
        let generation = std::sync::atomic::AtomicU64::new(1);
        let dir = &manager.config.as_ref().unwrap().cwd;
        std::thread::scope(|scope| {
            let waiting = scope.spawn(|| manager.wait_for_uploads(&id, 2, 0, &generation, 1));
            let deadline = std::time::Instant::now() + Duration::from_secs(3);
            while !dir.join("reserved").exists() && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            generation.store(2, Ordering::SeqCst);
            std::fs::write(dir.join("continue"), "").unwrap();
            assert!(!waiting.join().unwrap().unwrap());
        });
        assert_eq!(std::fs::read_to_string(dir.join("reserved")).unwrap(),
                   std::fs::read_to_string(dir.join("released")).unwrap());
        assert!(manager.is_running());
        manager.stop().unwrap();
    }

    #[test]
    fn ready_checks_back_off_without_extending_the_timeout() {
        for (elapsed, interval) in [(0, 20), (499, 20), (500, 50), (2000, 100), (5000, 350), (29999, 350)] {
            assert_eq!(ready_poll_interval(Duration::from_millis(elapsed)), Duration::from_millis(interval));
        }
    }

    #[test]
    fn frontend_joins_background_start_and_recovery_replaces_its_result() {
        let manager = fixture(false);
        manager.prestart();
        let first = manager.instance.lock().unwrap().clone().unwrap();
        manager.child.lock().unwrap().as_mut().unwrap().kill().unwrap();
        let recovered = wait_for_exit(&manager).unwrap();
        assert_ne!(recovered.pid, first.pid);
        assert_eq!(manager.start().unwrap().instance_id, recovered.instance_id);
        assert!(manager.lifecycle.lock().unwrap().recovery.as_ref().unwrap().last_auto_recovery.is_some());
        manager.stop().unwrap();
    }

    #[test]
    fn startup_failure_is_consumed_once_before_a_real_retry() {
        let mut manager = fixture(true);
        manager.prestart();
        manager.config.as_mut().unwrap().args.pop();
        assert!(manager.start().unwrap_err().contains("fixture: native dependency unavailable"));
        assert!(!manager.is_running());
        let instance = manager.start().unwrap();
        assert!(pid_alive(instance.pid));
        manager.stop().unwrap();
    }

    #[test]
    fn stop_or_restart_invalidates_background_start_even_if_the_task_runs_late() {
        let manager = fixture(false);
        manager.stop().unwrap();
        manager.prestart();
        assert!(!manager.is_running());

        let manager = fixture(false);
        manager.prestart();
        let first = manager.instance.lock().unwrap().clone().unwrap();
        let second = manager.restart().unwrap();
        assert_ne!(first.pid, second.pid);
        assert_eq!(manager.start().unwrap().pid, second.pid);
        manager.stop().unwrap();
    }

    #[test]
    fn concurrent_starts_share_one_process_and_restart_replaces_it() {
        let manager = Arc::new(fixture(false));
        let other = Arc::clone(&manager);
        let pending = std::thread::spawn(move || other.start().unwrap());
        let first = manager.start().unwrap();
        let second = pending.join().unwrap();
        assert_eq!(first.pid, second.pid);
        assert_eq!(first.instance_id, second.instance_id);
        let restarted = manager.restart().unwrap();
        assert_ne!(restarted.pid, first.pid);
        assert!(!pid_alive(first.pid));
        manager.stop().unwrap();
        assert!(!pid_alive(restarted.pid));
    }

    #[test]
    fn failed_restore_keeps_the_new_diagnostic_and_stops_monitoring() {
        let mut manager = fixture(false);
        assert!(!manager.stop().unwrap());
        manager.start().unwrap();
        assert!(manager.stop().unwrap());
        manager.config.as_mut().unwrap().args.push("--crash".into());
        let error = manager.start().unwrap_err();
        assert!(error.contains("fixture: native dependency unavailable"));
        assert!(manager.instance.lock().unwrap().is_none());
        assert!(manager.recover_if_exited().is_none());
        assert!(matches!(&manager.diagnostics()[0],
            DiagnosticItem::Error { detail: Some(detail), .. } if detail == &error));
        assert!(!manager.stop().unwrap());
    }

    #[test]
    fn monitor_does_not_reclassify_a_terminal_start_failure() {
        let manager = Arc::new(fixture(true));
        let other = Arc::clone(&manager);
        let launch = std::thread::spawn(move || other.start().unwrap_err());
        // Wait for the launch to own the lifecycle lock, not a fixed timer.
        let deadline = Instant::now() + Duration::from_secs(5);
        while manager.diagnostics().is_empty() {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        }
        let during = manager.recover_if_exited();
        let error = launch.join().unwrap();
        assert!(during.is_none());
        assert!(manager.recover_if_exited().is_none());
        let diagnostics = manager.diagnostics();
        assert!(matches!(&diagnostics[0], DiagnosticItem::Error { detail: Some(detail), .. } if detail == &error));
        manager.stop().unwrap();
    }

    #[test]
    fn immediate_exit_reports_original_error_without_waiting_thirty_seconds() {
        let manager = fixture(true);
        let started = Instant::now();
        let error = manager.start().unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(error.contains("fixture: native dependency unavailable"));
        assert!(error.contains("17"));
        assert!(!manager.is_running());
        let diagnostics = serde_json::to_string(&manager.diagnostics()).unwrap();
        assert!(diagnostics.contains("fixture: native dependency unavailable"));
        manager.stop().unwrap();
    }

    #[test]
    fn zero_filled_module_reports_reinstall_hint() {
        let mut manager = fixture(false);
        let config = manager.config.as_mut().unwrap();
        let module = config.cwd.join("wrapper.mjs");
        fs::write(&module, [0u8; 554]).unwrap();
        config.args = vec![module.to_string_lossy().into_owned()];
        let error = manager.start().unwrap_err();
        assert_eq!(error.lines().next(), Some("安装文件损坏，请重新安装"));
        assert!(error.contains("wrapper.mjs"));
        assert!(!error.contains('\0'));
        assert!(!error.contains("attempt 1;"));
    }

    #[test]
    fn repeated_exit_prioritizes_corruption_over_restart_advice() {
        let manager = fixture(false);
        manager.start().unwrap();
        manager.lifecycle.lock().unwrap().recovery.as_mut().unwrap().last_auto_recovery = Some(Instant::now());
        let path = manager.config.as_ref().unwrap().ready_file.with_file_name("backend.log");
        writeln!(open_backend_log(&path).unwrap(), "wrapper.mjs:1\n\0\0\nSyntaxError: Invalid or unexpected token").unwrap();
        manager.child.lock().unwrap().as_mut().unwrap().kill().unwrap();
        let error = wait_for_exit(&manager).unwrap_err();
        assert_eq!(error.lines().next(), Some("安装文件损坏，请重新安装"));
        assert!(error.contains("wrapper.mjs"));
        assert!(!error.contains("手动重启"));
        assert!(!error.contains('\0'));
        manager.stop().unwrap();
    }

    #[test]
    fn confirmed_exit_recovers_once_then_stops_on_a_second_rapid_exit() {
        let manager = fixture(false);
        let first = manager.start().unwrap();
        manager
            .child
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .kill()
            .unwrap();
        let recovered = wait_for_exit(&manager).unwrap();
        assert_ne!(recovered.pid, first.pid);
        let log = manager
            .config
            .as_ref()
            .unwrap()
            .ready_file
            .with_file_name("backend.log");
        writeln!(
            open_backend_log(&log).unwrap(),
            "fixture: post-ready failure"
        )
        .unwrap();
        manager
            .child
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .kill()
            .unwrap();
        let error = wait_for_exit(&manager).unwrap_err();
        assert!(error.contains("5 分钟内重复退出"));
        assert!(error.contains("fixture: post-ready failure"));
        assert!(!error.contains("安装文件损坏"));
        assert!(!error.contains("Some(ExitStatus"));
        assert!(serde_json::to_string(&manager.diagnostics())
            .unwrap()
            .contains("fixture: post-ready failure"));
        assert!(manager.lifecycle.lock().unwrap().recovery.is_none());
        manager.stop().unwrap();
    }

    fn wait_for_exit(manager: &BackendManager) -> Result<AppInstance, String> {
        for _ in 0..50 {
            if let Some(result) = manager.recover_if_exited() {
                return result;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Err("test child did not exit in time".into())
    }

    #[test]
    fn a_stale_ready_file_cannot_identify_a_different_live_server() {
        let manager = fixture(false);
        let instance = manager.start().unwrap();
        let path = &manager.config.as_ref().unwrap().ready_file;
        let mut forged = instance.clone();
        forged.instance_id = "stale-instance".into();
        fs::write(path, serde_json::to_vec(&forged).unwrap()).unwrap();
        assert!(read_ready_at(path).is_none());
        manager.stop().unwrap();
    }

    #[test]
    fn process_identity_is_checked_using_the_executable() {
        assert!(pid_alive(std::process::id()));
        assert!(!pid_alive(0));
        assert!(same_executable(
            std::process::id(),
            &std::env::current_exe().unwrap()
        ));
        assert!(!same_executable(
            std::process::id(),
            Path::new("not-the-backend")
        ));
    }
}
