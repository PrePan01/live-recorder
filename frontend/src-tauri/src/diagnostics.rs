use crate::contract::DiagnosticItem;
use std::io;

enum IoFailure {
    Full,
    Busy,
    Access,
    Other,
}

fn classify_io(error: &io::Error) -> IoFailure {
    #[cfg(windows)]
    match error.raw_os_error() {
        Some(39 | 112) => return IoFailure::Full,
        Some(32 | 33) => return IoFailure::Busy,
        _ => {}
    }
    #[cfg(unix)]
    match error.raw_os_error() {
        Some(libc::ENOSPC | libc::EDQUOT) => return IoFailure::Full,
        Some(libc::EBUSY | libc::ETXTBSY) => return IoFailure::Busy,
        Some(libc::EROFS) => return IoFailure::Access,
        _ => {}
    }
    match error.kind() {
        io::ErrorKind::PermissionDenied => IoFailure::Access,
        io::ErrorKind::WouldBlock => IoFailure::Busy,
        _ => IoFailure::Other,
    }
}

pub fn io_code(error: &io::Error) -> &'static str {
    match classify_io(error) {
        IoFailure::Full => "DISK_FULL",
        IoFailure::Access => "DATA_ACCESS",
        IoFailure::Busy | IoFailure::Other => "IO_FAILED",
    }
}

#[cfg(any(test, all(windows, not(debug_assertions))))]
pub fn installation_io(path: &str, error: &io::Error) -> String {
    let code = match classify_io(error) {
        IoFailure::Full => "INSTALL_DISK_FULL",
        IoFailure::Busy => "INSTALL_BUSY",
        IoFailure::Access => "INSTALL_ACCESS",
        IoFailure::Other => "INSTALL_IO_FAILED",
    };
    format!("LR_STARTUP_ERROR={code}\n{path}：{error}")
}

pub fn io_detail(context: &str, error: &io::Error) -> String {
    let code = io_code(error);
    format!("{context}：{error}\nLR_STARTUP_ERROR={code}")
}

fn startup_code(detail: &str) -> &'static str {
    let first = detail.lines().next().unwrap_or_default();
    // Native installation failures take precedence over any prior child log appended below.
    match first {
        "LR_STARTUP_ERROR=INSTALL_DISK_FULL" => return "INSTALL_DISK_FULL",
        "LR_STARTUP_ERROR=INSTALL_BUSY" => return "INSTALL_BUSY",
        "LR_STARTUP_ERROR=INSTALL_ACCESS" => return "INSTALL_ACCESS",
        "LR_STARTUP_ERROR=INSTALL_IO_FAILED" => return "INSTALL_IO_FAILED",
        _ => {}
    }
    if first == "安装文件损坏，请重新安装" {
        return "INSTALLATION_CORRUPTED";
    }
    if first.starts_with("状态目录被进程") {
        return "INSTANCE_BUSY";
    }
    if first.starts_with("后端进程 ") && first.contains("30 秒内未就绪") {
        return "START_TIMEOUT";
    }
    if let Some(code) = detail
        .lines()
        .rev()
        .find_map(|s| s.strip_prefix("LR_STARTUP_ERROR="))
    {
        return match code {
            "DATABASE_BUSY" => "DATABASE_BUSY",
            "DATABASE_CORRUPT" => "DATABASE_CORRUPT",
            "DATABASE_OPEN_FAILED" => "DATABASE_OPEN_FAILED",
            "PORT_UNAVAILABLE" => "PORT_UNAVAILABLE",
            "INSTANCE_BUSY" => "INSTANCE_BUSY",
            "DISK_FULL" => "DISK_FULL",
            "DATA_ACCESS" => "DATA_ACCESS",
            "IO_FAILED" => "IO_FAILED",
            _ => "START_FAILED",
        };
    }
    if first.starts_with("后端进程已退出") {
        if first.contains("重复退出") {
            "REPEATED_EXIT"
        } else {
            "SERVICE_EXITED"
        }
    } else if first.starts_with("无法运行 Node") {
        "RUNTIME_FAILED"
    } else {
        "START_FAILED"
    }
}

impl DiagnosticItem {
    pub fn failure(message: &str, detail: &str) -> Self {
        Self::Error {
            key: "service".into(),
            code: startup_code(detail).into(),
            message: message.into(),
            detail: Some(detail.into()),
        }
    }
}

#[derive(Debug, serde::Serialize)]
pub struct UpdateFailure {
    pub code: &'static str,
    detail: String,
}

impl From<String> for UpdateFailure {
    fn from(detail: String) -> Self {
        let code = if detail.starts_with("DISK_FULL:") {
            "DISK_FULL"
        } else if detail.starts_with("DATA_ACCESS:") {
            "DATA_ACCESS"
        } else if detail.starts_with("IO_FAILED:") {
            "IO_FAILED"
        } else if detail.starts_with("安装包来源校验失败")
            || detail.contains("缺少安装包签名")
            || detail.contains("缺少更新公钥")
        {
            "UNTRUSTED_PACKAGE"
        } else if detail.starts_with("安装包 SHA-256") || detail.starts_with("安装包大小") {
            "PACKAGE_CORRUPT"
        } else if detail.starts_with("后端未能停止") {
            "STOP_FAILED"
        } else if detail.starts_with("无法启动安装程序") && detail.contains("恢复后端失败")
        {
            "RESTORE_FAILED"
        } else if detail.starts_with("无法启动安装程序")
            || detail.starts_with("无法打开安装包")
            || detail.contains("更新组件")
        {
            "INSTALLER_FAILED"
        } else if detail.starts_with("下载超时") {
            "DOWNLOAD_TIMEOUT"
        } else if detail.starts_with("下载中断") {
            "DOWNLOAD_INTERRUPTED"
        } else if detail.starts_with("检查更新失败，请检查网络")
            || detail.starts_with("下载安装包失败，请检查网络")
        {
            "UPDATE_NETWORK"
        } else if detail.starts_with("暂无对应系统") {
            "UNSUPPORTED_PLATFORM"
        } else if detail.starts_with("更新清单")
            || detail.starts_with("更新安装包信息")
            || matches!(detail.as_str(), "更新版本号无效" | "更新下载地址无效")
        {
            "INVALID_MANIFEST"
        } else {
            "UPDATE_FAILED"
        };
        Self { code, detail }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn installation_errors_retain_operation_and_override_child_logs() {
        for (error, expected) in [
            (
                io::Error::from_raw_os_error(if cfg!(windows) { 112 } else { 28 }),
                "INSTALL_DISK_FULL",
            ),
            (io::ErrorKind::PermissionDenied.into(), "INSTALL_ACCESS"),
            (io::ErrorKind::WouldBlock.into(), "INSTALL_BUSY"),
            (io::Error::other("read"), "INSTALL_IO_FAILED"),
        ] {
            let detail = installation_io("backend/dist/index.js", &error);
            assert_eq!(
                startup_code(&format!("{detail}\nLR_STARTUP_ERROR=START_FAILED")),
                expected
            );
        }
        #[cfg(windows)]
        for code in [32, 33] {
            assert!(matches!(
                classify_io(&io::Error::from_raw_os_error(code)),
                IoFailure::Busy
            ));
        }
    }

    #[test]
    fn update_failures_keep_the_technical_cause() {
        for (detail, code) in [
            (
                "安装包来源校验失败，请重新下载：signature verification failed",
                "UNTRUSTED_PACKAGE",
            ),
            ("安装包 SHA-256 校验失败，请重新下载", "PACKAGE_CORRUPT"),
            ("下载超时（来源 CDN）", "DOWNLOAD_TIMEOUT"),
            ("更新版本号无效", "INVALID_MANIFEST"),
            (
                "无法启动安装程序：文件不存在，恢复后端失败：启动失败",
                "RESTORE_FAILED",
            ),
            ("未知异常", "UPDATE_FAILED"),
        ] {
            let failure = UpdateFailure::from(detail.to_owned());
            assert_eq!(failure.code, code);
            assert_eq!(failure.detail, detail);
        }
    }

    #[test]
    fn only_explicit_startup_codes_override_exit_status() {
        assert_eq!(
            startup_code("后端进程已退出（1）\nSQLITE_CORRUPT"),
            "SERVICE_EXITED"
        );
        assert_eq!(
            startup_code("后端进程已退出（1）\nLR_STARTUP_ERROR=DATABASE_BUSY\r\n"),
            "DATABASE_BUSY"
        );
        assert_eq!(
            startup_code("安装文件损坏，请重新安装\nLR_STARTUP_ERROR=START_FAILED"),
            "INSTALLATION_CORRUPTED"
        );
        assert_eq!(startup_code("LR_STARTUP_ERROR=untrusted"), "START_FAILED");
        assert_eq!(
            startup_code(&io_detail(
                "写日志",
                &io::ErrorKind::PermissionDenied.into()
            )),
            "DATA_ACCESS"
        );
        assert_eq!(
            startup_code(&io_detail(
                "写日志",
                &io::Error::from_raw_os_error(if cfg!(windows) { 112 } else { 28 })
            )),
            "DISK_FULL"
        );
    }
}
