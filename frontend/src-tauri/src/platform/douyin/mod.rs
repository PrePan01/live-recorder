use super::native_browser::{self, Job, Task};
use sha2::{Digest, Sha256};
use std::{
    sync::mpsc,
    time::{Duration, Instant},
};
use tauri::{
    webview::Cookie, AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

const WINDOW: &str = "douyin-native-requests";
const HOST: &str = "live.douyin.com";
const INITIALIZE: &str = include_str!("douyin_room.js");

const FAILURE_LIMIT: u8 = 3;
const REBUILD_COOLDOWN: Duration = Duration::from_secs(300);

// Owned by the serial Douyin worker. A new view must retain the cooldown
// even if it succeeds briefly before the site becomes unavailable again.
#[derive(Default)]
struct BrowserSession {
    initialized: Option<String>,
    failures: u8,
    last_rebuild: Option<Instant>,
}

impl BrowserSession {
    fn mark_initialized(&mut self, expected: &str) {
        self.initialized = Some(expected.to_owned());
        self.failures = 0;
    }

    fn observe(
        &mut self,
        task: &Task,
        success: bool,
        now: Instant,
        destroy: impl FnOnce() -> bool,
    ) {
        // Cancellation and queue expiry say nothing about WebView health.
        if task.check().is_err() {
            return;
        }
        if success {
            self.failures = 0;
            return;
        }
        self.failures = self.failures.saturating_add(1);
        if self.failures < FAILURE_LIMIT
            || self
                .last_rebuild
                .is_some_and(|last| now.duration_since(last) < REBUILD_COOLDOWN)
        {
            return;
        }

        self.last_rebuild = Some(now);
        self.failures = 0;
        // Retire now so the next job can create a fresh view without racing
        // the asynchronous removal of the old window with the same label.
        if destroy() {
            self.initialized = None;
            log::warn!("抖音官网连续读取失败，已关闭旧会话，下次请求将重建");
        } else {
            log::warn!("无法关闭抖音官网会话，冷却后再尝试恢复");
        }
    }
}

pub fn start(app: AppHandle) {
    let mut session = BrowserSession::default();
    native_browser::start(app, "douyin", move |app, job, task| {
        request(app, job, task, &mut session)
    });
}

fn room_path(url: &Url) -> Option<&str> {
    let room = url.path().strip_prefix('/')?;
    (url.scheme() == "https"
        && url.host_str() == Some(HOST)
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && !room.is_empty()
        && room.bytes().all(|byte| byte.is_ascii_digit()))
    .then_some(url.path())
}

fn restored_cookies(saved: &str, hash: &str) -> Result<Vec<Cookie<'static>>, String> {
    if format!("{:x}", Sha256::digest(saved.as_bytes())) != hash {
        return Err("抖音授权已更新，请重试".into());
    }
    let mut names = std::collections::HashSet::new();
    let mut cookies = Vec::new();
    for item in saved.split(';') {
        let Some((name, value)) = item.trim().split_once('=') else {
            continue;
        };
        if name.is_empty()
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_-.".contains(&byte))
            || value.contains(['\r', '\n', '\0'])
            || !names.insert(name)
        {
            continue;
        }
        cookies.push(
            Cookie::build((name.to_owned(), value.to_owned()))
                .domain(HOST)
                .path("/")
                .secure(true)
                .http_only(true)
                .build(),
        );
    }
    if !cookies.iter().any(|cookie| {
        matches!(cookie.name(), "sessionid" | "sessionid_ss") && !cookie.value().is_empty()
    }) {
        return Err("未读取到有效的抖音登录会话".into());
    }
    Ok(cookies)
}

fn browser_session(
    app: &AppHandle,
    expected: &str,
    task: &Task,
    session: &mut BrowserSession,
) -> Result<WebviewWindow, String> {
    if let Some(view) = app.get_webview_window(WINDOW) {
        if session.initialized.as_deref() == Some(expected) {
            return Ok(view);
        }
        view.destroy().map_err(|_| "无法关闭旧的抖音官网会话")?;
    }
    session.initialized = None;
    let saved = crate::backend::read_douyin_cookie()?;
    let cookies = restored_cookies(&saved, expected)?;
    task.check()?;
    let view = WebviewWindowBuilder::new(
        app,
        WINDOW,
        WebviewUrl::External("about:blank".parse().unwrap()),
    )
    .title("抖音直播取流")
    .incognito(true)
    .visible(false)
    .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
    .initialization_script(INITIALIZE)
    .on_navigation(|url| url.as_str() == "about:blank" || room_path(url).is_some())
    .build()
    .map_err(|_| "无法初始化抖音直播浏览器会话")?;
    let result = cookies.into_iter().try_for_each(|cookie| {
        task.check()?;
        #[cfg(target_os = "macos")]
        return super::macos_cookies::update(&view, cookie, false);
        #[cfg(not(target_os = "macos"))]
        view.set_cookie(cookie)
            .map_err(|_| "无法恢复抖音官网会话".into())
    });
    if let Err(error) = result {
        let _ = view.destroy();
        return Err(error);
    }
    session.mark_initialized(expected);
    Ok(view)
}

fn request(
    app: &AppHandle,
    job: Job,
    task: &Task,
    session: &mut BrowserSession,
) -> Result<serde_json::Value, String> {
    let url: Url = job.url.parse().map_err(|_| "抖音直播间地址无效")?;
    let path = room_path(&url).ok_or("不支持的抖音直播间地址")?;
    let expected = job.session_hash.as_deref().ok_or("缺少抖音授权标识")?;
    task.check()?;
    let script_path = serde_json::to_string(path).unwrap();
    let view = browser_session(app, expected, task, session)?;
    task.check()?;
    let result = load_room(&view, url, &script_path, task);
    let _ = view.navigate("about:blank".parse().unwrap());
    session.observe(task, result.is_ok(), Instant::now(), || {
        view.destroy().is_ok()
    });
    result
}

fn load_room(
    view: &WebviewWindow,
    url: Url,
    path: &str,
    task: &Task,
) -> Result<serde_json::Value, String> {
    // Retire any result from an earlier navigation to the same room.
    view.eval("delete window.__lrDouyinPage")
        .map_err(|_| "无法刷新抖音直播页面")?;
    view.navigate(url).map_err(|_| "无法打开抖音直播页面")?;
    let script = format!(
        r#"(() => {{
        if (location.origin !== 'https://live.douyin.com' || location.pathname !== {path} || !window.__lrDouyinPage) return null;
        return window.__lrDouyinPage.snapshot();
    }})()"#
    );
    read_room(view, script, task)
}

fn read_room(
    view: &WebviewWindow,
    script: String,
    task: &Task,
) -> Result<serde_json::Value, String> {
    let deadline = Instant::now() + Duration::from_secs(9);
    while Instant::now() < deadline {
        task.check()?;
        let (sender, receiver) = mpsc::channel();
        if view
            .eval_with_callback(script.clone(), move |raw| {
                let _ = sender.send(raw);
            })
            .is_ok()
        {
            if let Ok(raw) = receiver.recv_timeout(Duration::from_millis(500)) {
                if let Ok(text) = serde_json::from_str::<String>(&raw) {
                    task.check()?;
                    return Ok(serde_json::json!({"status":200,"text":text}));
                }
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Err("抖音官网没有返回可用的直播间信息".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn active_task() -> Task {
        Task {
            id: "job".into(),
            expires_at: u64::MAX,
            active: std::sync::Arc::new(std::sync::Mutex::new(["job".to_string()].into())),
        }
    }

    fn warm_session() -> BrowserSession {
        let mut session = BrowserSession::default();
        session.mark_initialized("current");
        session
    }

    #[test]
    fn only_three_consecutive_failures_retire_the_view() {
        let task = active_task();
        let now = Instant::now();
        let mut session = warm_session();
        for success in [false, false, true, false, false] {
            session.observe(&task, success, now, || panic!("premature rebuild"));
        }
        assert_eq!(session.initialized.as_deref(), Some("current"));
        session.observe(&task, false, now, || true);
        assert!(session.initialized.is_none());
        assert_eq!(session.last_rebuild, Some(now));
    }

    #[test]
    fn cancelled_and_expired_jobs_neither_trigger_nor_reset_recovery() {
        let mut session = warm_session();
        let now = Instant::now();
        let task = active_task();
        for _ in 0..2 {
            session.observe(&task, false, now, || unreachable!());
        }
        let mut cancelled = active_task();
        cancelled.id = "removed".into();
        let mut expired = active_task();
        expired.expires_at = 0;
        for inactive in [cancelled, expired] {
            for success in [false, true] {
                session.observe(&inactive, success, now, || unreachable!());
                assert_eq!(session.failures, 2);
            }
        }
        session.observe(&task, false, now, || true);
        assert!(session.initialized.is_none());
    }

    #[test]
    fn cooldown_survives_recreation_and_expires_at_five_minutes() {
        let task = active_task();
        let now = Instant::now();
        let mut session = warm_session();
        for _ in 0..3 {
            session.observe(&task, false, now, || true);
        }
        session.mark_initialized("current");
        session.observe(&task, true, now, || unreachable!());
        for _ in 0..300 {
            session.observe(
                &task,
                false,
                now + Duration::from_secs(299),
                || unreachable!(),
            );
        }
        assert_eq!(session.initialized.as_deref(), Some("current"));
        session.observe(&task, false, now + Duration::from_secs(300), || true);
        assert!(session.initialized.is_none());
    }

    #[test]
    fn failed_destroy_is_rate_limited_and_recovery_can_still_succeed() {
        let task = active_task();
        let now = Instant::now();
        let mut session = warm_session();
        for _ in 0..3 {
            session.observe(&task, false, now, || false);
        }
        assert_eq!(session.initialized.as_deref(), Some("current"));
        for _ in 0..3 {
            session.observe(&task, false, now, || unreachable!());
        }
        session.observe(&task, true, now, || unreachable!());
        let later = now + REBUILD_COOLDOWN;
        for _ in 0..2 {
            session.observe(&task, false, later, || unreachable!());
        }
        session.observe(&task, false, later, || true);
        assert!(session.initialized.is_none());
    }

    #[test]
    fn restores_only_the_requested_authorization_into_the_live_site() {
        let saved = "sessionid=authorized; sessionid=old; ttwid=visitor";
        assert!(restored_cookies(saved, "different-session").is_err());
        let hash = format!("{:x}", Sha256::digest(saved.as_bytes()));
        let cookies = restored_cookies(saved, &hash).unwrap();
        assert_eq!(cookies.len(), 2);
        assert_eq!(cookies[0].value(), "authorized");
        assert!(cookies.iter().all(|cookie| cookie.domain() == Some(HOST)));
    }

    #[test]
    fn only_loads_numeric_official_live_pages() {
        let allowed: Url = "https://live.douyin.com/123".parse().unwrap();
        assert_eq!(room_path(&allowed), Some("/123"));
        for raw in [
            "http://live.douyin.com/123",
            "https://www.douyin.com/123",
            "https://live.douyin.com/123?foo=bar",
            "https://live.douyin.com/webcast/room/web/enter/",
        ] {
            assert!(room_path(&raw.parse().unwrap()).is_none(), "{raw}");
        }
    }
}
