use std::fs;
use std::io::{self, BufRead, Read, Write};
use std::path::{Path, PathBuf};

fn main() {
    let mut input = String::new();
    let controlled = std::env::var("LIVE_RECORDER_TRASH_CONTROL").as_deref() == Ok("1");
    let mut reader = io::stdin().lock();
    let read = if controlled {
        reader.read_line(&mut input)
    } else {
        reader.read_to_string(&mut input)
    };
    if read.is_err() {
        eprintln!("failed to read request");
        std::process::exit(2);
    }
    let expected = std::env::var("LIVE_RECORDER_TRASH_TOKEN").unwrap_or_default();
    let response = process_request(&input, &expected, controlled, |index| {
        request_permit(index, &mut reader, &mut io::stdout().lock())
    });
    match response {
        Ok(response) => println!("{response}"),
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(2);
        }
    }
}

fn request_permit(index: usize, reader: &mut impl BufRead, writer: &mut impl Write) -> bool {
    let mut reply = String::new();
    writeln!(writer, "READY {index}").is_ok()
        && writer.flush().is_ok()
        && reader.read_line(&mut reply).is_ok()
        && reply == format!("GO {index}\n")
}

#[cfg(test)]
fn handle_request(input: &str, expected_token: &str) -> Result<serde_json::Value, String> {
    process_request(input, expected_token, false, |_| false)
}

fn process_request(
    input: &str,
    expected_token: &str,
    controlled: bool,
    mut permit: impl FnMut(usize) -> bool,
) -> Result<serde_json::Value, String> {
    let request: serde_json::Value =
        serde_json::from_str(input).map_err(|error| format!("invalid request: {error}"))?;
    let version = request.get("version").and_then(|v| v.as_u64()).unwrap_or(0);
    if version != 1 {
        return Err("unsupported helper version".to_string());
    }
    let command = request.get("command").and_then(|v| v.as_str()).unwrap_or("");
    if controlled != (command == "trash-controlled") {
        return Err("control mode mismatch".to_string());
    }
    if command == "probe" {
        if request["capabilities"] == true {
            return Ok(serde_json::json!({ "version": 1, "controlled": true }));
        }
        return Ok(serde_json::json!({ "version": 1 }));
    }
    if !controlled && command != "trash" && command != "trash-verified" {
        return Err("unsupported command".to_string());
    }
    let token = request.get("token").and_then(|v| v.as_str()).unwrap_or("");
    if token.len() < 8 || expected_token.len() < 8 || token != expected_token {
        return Err("invalid operation token".to_string());
    }
    let files = match request.get("files").and_then(|v| v.as_array()) {
        Some(list) if !list.is_empty() && list.len() <= 1000 => list.clone(),
        _ => return Err("invalid file list".to_string()),
    };
    // Supporting files only establish occupancy. Never add them to the move list.
    // Recheck them after helper startup and the group's own preflight.
    let witnesses = if controlled || command == "trash-verified" {
        Some(request.get("witnesses").and_then(|v| v.as_array())
            .ok_or_else(|| "missing occupancy proof".to_string())?)
    } else {
        None
    };
    let mut checked = false;
    let results = run_group(&files, |prepared| {
        if !checked {
            checked = true;
            if let Some(entries) = witnesses {
                for entry in entries {
                    let path = Path::new(entry["path"].as_str().unwrap_or(""));
                    if verify_one(0, path, entry["fingerprint"].as_str()).is_err() {
                        return reject(&prepared.path, "not_attempted", "occupancy changed");
                    }
                }
            }
        }
        if controlled && !permit(prepared.index) {
            return reject(&prepared.path, "not_attempted", "move authorization withdrawn");
        }
        move_verified(prepared)
    });
    Ok(serde_json::json!({ "results": results }))
}

/// A file that passed the group precheck and is cleared for a move attempt.
struct Prepared {
    index: usize,
    path: PathBuf,
    expected: String,
    size: u64,
    device: Option<u64>,
}

/// Precheck the whole group first, then move file by file, re-verifying each
/// one independently immediately before it is touched. Any file that is not
/// moved stops every later file, and a file that was never attempted is
/// reported as `not_attempted` — never as moved, missing or failed.
fn run_group<F>(files: &[serde_json::Value], mut move_file: F) -> Vec<serde_json::Value>
where
    F: FnMut(&Prepared) -> serde_json::Value,
{
    let mut slots: Vec<Option<serde_json::Value>> = vec![None; files.len()];
    let mut prepared: Vec<Prepared> = Vec::new();
    let mut precheck_failed = false;
    for (index, item) in files.iter().enumerate() {
        let raw = item.get("path").and_then(|v| v.as_str()).unwrap_or("");
        let fingerprint = item.get("fingerprint").and_then(|v| v.as_str());
        let path = PathBuf::from(raw);
        match verify_one(index, &path, fingerprint) {
            Ok(verified) => prepared.push(verified),
            Err(value) => {
                slots[index] = Some(value);
                precheck_failed = true;
            }
        }
    }
    if precheck_failed {
        for verified in prepared {
            slots[verified.index] = Some(reject(
                &verified.path,
                "not_attempted",
                "group precheck failed, file was never attempted",
            ));
        }
    } else {
        let mut stopped: Option<&'static str> = None;
        for verified in &prepared {
            match stopped {
                Some(reason) => {
                    slots[verified.index] = Some(reject(&verified.path, "not_attempted", reason));
                }
                None => {
                    let result = move_file(verified);
                    if result.get("status").and_then(|v| v.as_str()) != Some("moved") {
                        stopped = Some(
                            "an earlier file was not moved, remaining files were not attempted",
                        );
                    }
                    slots[verified.index] = Some(result);
                }
            }
        }
    }
    slots
        .into_iter()
        .map(|slot| {
            slot.unwrap_or_else(|| {
                serde_json::json!({ "path": "", "status": "unconfirmed", "reason": "result was not produced" })
            })
        })
        .collect()
}

#[cfg(unix)]
fn device_of(metadata: &fs::Metadata) -> Option<u64> {
    use std::os::unix::fs::MetadataExt;
    Some(metadata.dev())
}

#[cfg(not(unix))]
fn device_of(_metadata: &fs::Metadata) -> Option<u64> {
    None
}

fn reject(path: &Path, status: &str, reason: &str) -> serde_json::Value {
    serde_json::json!({ "path": path.to_string_lossy(), "status": status, "reason": reason })
}

fn normalize_fingerprint(raw: &str) -> Option<String> {
    let (prefix, rest) = raw.split_once(':')?;
    if !(prefix == "file" || prefix == "volume" || (!prefix.is_empty() && prefix.parse::<i64>().is_ok())) {
        return None;
    }
    let mut parts = rest.split(':');
    let mut nums = Vec::with_capacity(4);
    for _ in 0..4 {
        let part = parts.next()?;
        if part.is_empty() || !part.chars().all(|c| c.is_ascii_digit() || c == '-') {
            return None;
        }
        nums.push(part.parse::<i128>().ok()?);
    }
    if parts.next().is_some() {
        return None;
    }
    Some(format!("file:{}:{}:{}:{}", nums[0], nums[1], nums[2], nums[3]))
}

#[cfg(unix)]
fn metadata_fingerprint(_path: &Path, metadata: &fs::Metadata) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    use std::time::UNIX_EPOCH;
    let ino = metadata.ino();
    let birth = metadata.created().ok()?.duration_since(UNIX_EPOCH).ok()?.as_nanos();
    let mtime = metadata.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_nanos();
    Some(format!("file:{ino}:{birth}:{mtime}:{}", metadata.len()))
}

#[cfg(windows)]
fn metadata_fingerprint(path: &Path, _metadata: &fs::Metadata) -> Option<String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_NORMAL,
        FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    let handle = unsafe {
        CreateFileW(
            PCWSTR(wide.as_ptr()),
            FILE_READ_ATTRIBUTES.0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            None,
        )
    }
    .ok()?;
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(handle, &mut info) }.is_ok();
    let _ = unsafe { CloseHandle(handle) };
    if !ok {
        return None;
    }
    const EPOCH_DIFF: i128 = 116_444_736_000_000_000;
    let filetime = |ft: windows::Win32::Foundation::FILETIME| -> i128 {
        ((((ft.dwHighDateTime as i128) << 32) | (ft.dwLowDateTime as i128)) - EPOCH_DIFF) * 100
    };
    let ino = ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64;
    let birth = filetime(info.ftCreationTime);
    let mtime = filetime(info.ftLastWriteTime);
    let size = ((info.nFileSizeHigh as u64) << 32) | info.nFileSizeLow as u64;
    Some(format!("file:{ino}:{birth}:{mtime}:{size}"))
}

/// A hard-linked file shares its inode with a name this helper does not own,
/// so moving it would affect a path the caller never verified.
fn link_problem(metadata: &fs::Metadata) -> Option<&'static str> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return Some("file has extra hard links");
        }
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
    }
    None
}

/// Only the immediate parent is inspected: higher ancestors are already
/// covered by the volume identity the backend verifies, while a symlinked
/// parent would let a different directory answer to the recorded path.
fn parent_problem(path: &Path) -> Option<&'static str> {
    let parent = path.parent()?;
    match fs::symlink_metadata(parent) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                Some("parent directory is a symbolic link")
            } else if !meta.is_dir() {
                Some("parent is not a directory")
            } else {
                None
            }
        }
        Err(_) => Some("parent directory cannot be verified"),
    }
}

/// Full verification of one file: path shape, existence, file type, links,
/// parent directory and identity. Nothing is touched here.
fn verify_one(
    index: usize,
    path: &Path,
    expected_fingerprint: Option<&str>,
) -> Result<Prepared, serde_json::Value> {
    if !path.is_absolute()
        || path.to_string_lossy().contains('*')
        || path.to_string_lossy().contains('?')
    {
        return Err(reject(path, "failed", "invalid file path"));
    }
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Err(reject(path, "missing", "file no longer exists"));
        }
        Err(error) => return Err(reject(path, "failed", &error.to_string())),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(reject(path, "failed", "only regular files can be trashed"));
    }
    if let Some(reason) = link_problem(&metadata) {
        return Err(reject(path, "failed", reason));
    }
    if let Some(reason) = parent_problem(path) {
        return Err(reject(path, "failed", reason));
    }
    let expected = match expected_fingerprint.and_then(normalize_fingerprint) {
        Some(value) => value,
        None => return Err(reject(path, "failed", "missing or invalid file fingerprint")),
    };
    let actual = match metadata_fingerprint(path, &metadata) {
        Some(value) => value,
        None => return Err(reject(path, "failed", "unable to verify file identity")),
    };
    if actual != expected {
        return Err(reject(path, "failed", "file identity changed"));
    }
    Ok(Prepared {
        index,
        path: path.to_path_buf(),
        expected,
        size: metadata.len(),
        device: device_of(&metadata),
    })
}

#[cfg(test)]
fn move_one(path: &Path, expected_fingerprint: Option<&str>) -> serde_json::Value {
    match verify_one(0, path, expected_fingerprint) {
        Ok(prepared) => move_verified(&prepared),
        Err(value) => value,
    }
}

/// Independent re-verification immediately before this single file is moved.
/// The window between the group precheck and the move is exactly where a file
/// can be replaced, re-linked, moved to another device or removed.
fn move_verified(prepared: &Prepared) -> serde_json::Value {
    let path = prepared.path.as_path();
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return reject(path, "missing", "file no longer exists");
        }
        Err(error) => return reject(path, "failed", &error.to_string()),
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return reject(path, "failed", "only regular files can be trashed");
    }
    if let Some(reason) = link_problem(&metadata) {
        return reject(path, "failed", reason);
    }
    if let Some(reason) = parent_problem(path) {
        return reject(path, "failed", reason);
    }
    if device_of(&metadata) != prepared.device {
        return reject(path, "failed", "file is no longer on the verified device");
    }
    if metadata.len() != prepared.size {
        return reject(path, "failed", "file identity changed");
    }
    let actual = match metadata_fingerprint(path, &metadata) {
        Some(value) => value,
        None => return reject(path, "failed", "unable to verify file identity"),
    };
    if actual != prepared.expected {
        return reject(path, "failed", "file identity changed");
    }
    let expected = prepared.expected.clone();
    let started = std::time::SystemTime::now();
    match platform_trash(path, &expected, prepared.size, started) {
        Ok(trash_path) => {
            if path.exists() {
                return reject(path, "unconfirmed", "source file still exists");
            }
            // The recycle bin may already hold a historical file with the same
            // name; only an identity match proves this move produced that item.
            match fs::symlink_metadata(&trash_path) {
                Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => {
                    match metadata_fingerprint(&trash_path, &meta) {
                        Some(recycled) if recycled == expected => serde_json::json!({
                            "path": path.to_string_lossy(),
                            "status": "moved",
                            "trashPath": trash_path.to_string_lossy()
                        }),
                        _ => reject(
                            path,
                            "unconfirmed",
                            "recycled item identity does not match the source file",
                        ),
                    }
                }
                _ => reject(path, "unconfirmed", "recycled item cannot be verified"),
            }
        }
        Err((status, reason)) => reject(path, &status, &reason),
    }
}

#[cfg(target_os = "macos")]
fn platform_trash(
    path: &Path,
    _expected: &str,
    _size: u64,
    _started: std::time::SystemTime,
) -> Result<PathBuf, (String, String)> {
    use objc2::rc::Retained;
    use objc2_foundation::{NSFileManager, NSString, NSURL};
    let original = NSString::from_str(&path.to_string_lossy());
    let url = NSURL::fileURLWithPath(&original);
    let manager = NSFileManager::defaultManager();
    let mut resulting: Option<Retained<NSURL>> = None;
    match manager.trashItemAtURL_resultingItemURL_error(&url, Some(&mut resulting)) {
        Ok(()) => {
            let target = resulting
                .and_then(|url| url.path())
                .map(|value| PathBuf::from(value.to_string()))
                .ok_or_else(|| ("unsupported".to_string(), "trash location was not returned".to_string()))?;
            Ok(target)
        }
        Err(error) => {
            let message = error.localizedDescription().to_string();
            let lower = message.to_lowercase();
            let status = if lower.contains("not supported") || lower.contains("volume") {
                "unsupported"
            } else {
                "failed"
            };
            Err((status.to_string(), message))
        }
    }
}

#[cfg(windows)]
fn recycle_bin_disabled_by_policy() -> bool {
    use std::ffi::c_void;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD,
    };
    let subkey: Vec<u16> = "Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let value: Vec<u16> = "NoRecycleFiles"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    for root in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        let mut data: u32 = 0;
        let mut size = std::mem::size_of::<u32>() as u32;
        let mut kind: u32 = 0;
        let status = unsafe {
            RegGetValueW(
                root,
                subkey.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_DWORD,
                &mut kind,
                &mut data as *mut u32 as *mut c_void,
                &mut size,
            )
        };
        if status == ERROR_SUCCESS && data != 0 {
            return true;
        }
    }
    false
}

/// Only local drive-letter paths have a per-volume recycle bin. Network shares,
/// UNC paths and volume GUID paths may delete permanently without recycling.
#[cfg(windows)]
fn drive_recycle_root(path: &Path) -> Option<PathBuf> {
    use std::path::{Component, Prefix};
    let mut components = path.components();
    let prefix = match components.next()? {
        Component::Prefix(prefix) => prefix,
        _ => return None,
    };
    match prefix.kind() {
        Prefix::Disk(_) | Prefix::VerbatimDisk(_) => {}
        _ => return None,
    }
    if !matches!(components.next(), Some(Component::RootDir)) {
        return None;
    }
    let mut root = prefix.as_os_str().to_os_string();
    root.push("\\");
    Some(PathBuf::from(root).join("$Recycle.Bin"))
}

#[cfg(windows)]
fn windows_version_supported() -> bool {
    #[repr(C)]
    struct OsVersionInfoW {
        size: u32,
        major: u32,
        minor: u32,
        build: u32,
        platform_id: u32,
        csd: [u16; 128],
    }
    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(info: *mut OsVersionInfoW) -> i32;
    }
    let mut info = OsVersionInfoW {
        size: std::mem::size_of::<OsVersionInfoW>() as u32,
        major: 0,
        minor: 0,
        build: 0,
        platform_id: 0,
        csd: [0; 128],
    };
    let status = unsafe { RtlGetVersion(&mut info) };
    status == 0 && (info.major > 6 || (info.major == 6 && info.minor >= 2))
}

#[cfg(windows)]
fn platform_trash(
    path: &Path,
    expected: &str,
    size: u64,
    started: std::time::SystemTime,
) -> Result<PathBuf, (String, String)> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{IUnknown, PCWSTR};
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, IBindCtx, CLSCTX_INPROC_SERVER,
        COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{
        FileOperation, IFileOperation, IFileOperationProgressSink, IShellItem, FOFX_RECYCLEONDELETE,
        FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NO_UI, SHCreateItemFromParsingName,
    };
    let recycle = drive_recycle_root(path).ok_or_else(|| {
        (
            "unsupported".to_string(),
            "only local drive recycle bins are supported".to_string(),
        )
    })?;
    if recycle_bin_disabled_by_policy() {
        return Err((
            "unsupported".to_string(),
            "system policy has disabled the recycle bin".to_string(),
        ));
    }
    if !recycle.is_dir() {
        return Err((
            "unsupported".to_string(),
            "recycle bin is unavailable on this drive".to_string(),
        ));
    }
    if !windows_version_supported() {
        return Err((
            "unsupported".to_string(),
            "this Windows version cannot guarantee recycling".to_string(),
        ));
    }
    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    let init = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    if init.is_err() && init.0 != RPC_E_CHANGED_MODE.0 {
        return Err((
            "failed".to_string(),
            format!("failed to initialize COM: {}", init.0),
        ));
    }
    let uninit = init.is_ok();
    let outcome = (|| -> Result<(), (String, String)> {
        let item: IShellItem = unsafe {
            SHCreateItemFromParsingName::<PCWSTR, Option<&IBindCtx>, IShellItem>(
                PCWSTR(wide.as_ptr()),
                None,
            )
        }
        .map_err(|error| {
            if error.code().0 == 0x80070002u32 as i32 {
                (
                    "missing".to_string(),
                    "file no longer exists".to_string(),
                )
            } else {
                (
                    "failed".to_string(),
                    format!("failed to open file for recycling: {error}"),
                )
            }
        })?;
        let operation: IFileOperation = unsafe {
            CoCreateInstance::<Option<&IUnknown>, IFileOperation>(
                &FileOperation,
                None,
                CLSCTX_INPROC_SERVER,
            )
        }
        .map_err(|error| {
            (
                "failed".to_string(),
                format!("failed to create recycle operation: {error}"),
            )
        })?;
        let flags = FOF_ALLOWUNDO | FOFX_RECYCLEONDELETE | FOF_NOCONFIRMATION | FOF_NO_UI;
        unsafe { operation.SetOperationFlags(flags) }.map_err(|error| {
            (
                "failed".to_string(),
                format!("failed to set recycle flags: {error}"),
            )
        })?;
        unsafe { operation.DeleteItem(&item, None::<&IFileOperationProgressSink>) }.map_err(
            |error| {
                (
                    "failed".to_string(),
                    format!("failed to queue recycle operation: {error}"),
                )
            },
        )?;
        unsafe { operation.PerformOperations() }.map_err(|error| {
            (
                "failed".to_string(),
                format!("recycle operation failed: {error}"),
            )
        })?;
        let aborted = unsafe { operation.GetAnyOperationsAborted() }.map_err(|error| {
            (
                "failed".to_string(),
                format!("failed to confirm recycle result: {error}"),
            )
        })?;
        if aborted.as_bool() {
            return Err((
                "failed".to_string(),
                "recycle operation was aborted".to_string(),
            ));
        }
        Ok(())
    })();
    if uninit {
        unsafe { CoUninitialize() };
    }
    outcome?;
    if path.exists() {
        return Err((
            "unconfirmed".to_string(),
            "source file still exists".to_string(),
        ));
    }
    find_recycled_path(path, &recycle, expected, size, started)
        .ok_or_else(|| ("unconfirmed".to_string(), "recycle bin item not found".to_string()))
}

/// Parse the original path from a Windows `$I` index file: v1 stores a fixed
/// UTF-16LE path at offset 24, v2 stores a 4-byte length at 24 and the path at 28.
#[cfg(windows)]
fn parse_recycled_original_path(bytes: &[u8]) -> Option<String> {
    if bytes.len() < 24 {
        return None;
    }
    let version = u64::from_le_bytes(bytes[0..8].try_into().ok()?);
    let payload = match version {
        1 => &bytes[24..],
        2 => {
            if bytes.len() < 28 {
                return None;
            }
            &bytes[28..]
        }
        _ => return None,
    };
    let mut utf16 = Vec::new();
    for chunk in payload.chunks_exact(2) {
        let unit = u16::from_le_bytes([chunk[0], chunk[1]]);
        if unit == 0 {
            break;
        }
        utf16.push(unit);
    }
    if utf16.is_empty() {
        return None;
    }
    Some(String::from_utf16_lossy(&utf16))
}

/// Header of a Windows `$I` index file: original size, deletion time and the
/// original path. The size and time are what distinguishes a fresh entry from a
/// historical file that used the same name.
#[cfg(windows)]
struct RecycledEntry {
    original: String,
    size: u64,
    deleted_at: i128,
}

#[cfg(windows)]
fn parse_recycled_entry(bytes: &[u8]) -> Option<RecycledEntry> {
    if bytes.len() < 24 {
        return None;
    }
    let version = u64::from_le_bytes(bytes[0..8].try_into().ok()?);
    if version != 1 && version != 2 {
        return None;
    }
    let size = u64::from_le_bytes(bytes[8..16].try_into().ok()?);
    let filetime = u64::from_le_bytes(bytes[16..24].try_into().ok()?);
    const EPOCH_DIFF: i128 = 116_444_736_000_000_000;
    let deleted_at = ((filetime as i128) - EPOCH_DIFF) * 100;
    let original = parse_recycled_original_path(bytes)?;
    Some(RecycledEntry {
        original,
        size,
        deleted_at,
    })
}

#[cfg(windows)]
fn find_recycled_path(
    original: &Path,
    recycle: &Path,
    expected: &str,
    size: u64,
    started: std::time::SystemTime,
) -> Option<PathBuf> {
    // 100-nanosecond units, tolerating a minute of clock skew.
    const SKEW: i128 = 600_000_000;
    let started_at = started
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|elapsed| (elapsed.as_nanos() / 100) as i128)?;
    let mut stack = vec![recycle.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            if !name.starts_with("$I") {
                continue;
            }
            let bytes = match fs::read(&path) {
                Ok(bytes) => bytes,
                _ => continue,
            };
            let Some(candidate) = parse_recycled_entry(&bytes) else {
                continue;
            };
            if !candidate
                .original
                .as_str()
                .eq_ignore_ascii_case(original.to_string_lossy().as_ref())
            {
                continue;
            }
            // A stale index entry for the same path must never be mistaken for
            // the file this operation just recycled.
            if candidate.size != size || candidate.deleted_at + SKEW < started_at {
                continue;
            }
            let mut data_name = String::from("$R");
            data_name.push_str(&name[2..]);
            let data = path.with_file_name(data_name);
            let Ok(meta) = fs::symlink_metadata(&data) else {
                continue;
            };
            if !meta.is_file() || meta.file_type().is_symlink() {
                continue;
            }
            if metadata_fingerprint(&data, &meta).as_deref() == Some(expected) {
                return Some(data);
            }
        }
    }
    None
}

#[cfg(not(any(target_os = "macos", windows)))]
fn platform_trash(
    _path: &Path,
    _expected: &str,
    _size: u64,
    _started: std::time::SystemTime,
) -> Result<PathBuf, (String, String)> {
    Err(("unsupported".to_string(), "system recycle bin is unavailable".to_string()))
}


#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const TOKEN: &str = "token-12345678";

    fn trash_request(files: serde_json::Value) -> String {
        json!({
            "version": 1,
            "command": "trash",
            "token": TOKEN,
            "files": files,
        })
        .to_string()
    }

    #[test]
    fn probe_returns_helper_version_without_token() {
        let response = handle_request(r#"{"version":1,"command":"probe"}"#, "").unwrap();
        assert_eq!(response, json!({ "version": 1 }));
    }

    #[test]
    fn permits_are_specific_to_the_index_and_require_a_complete_reply() {
        for reply in ["", "GO 0\n", "GO 1", "GO 1\n"] {
            let mut output = Vec::new();
            let allowed = request_permit(1, &mut reply.as_bytes(), &mut output);
            assert_eq!(output, b"READY 1\n");
            assert_eq!(allowed, reply == "GO 1\n");
        }
    }

    #[test]
    fn controlled_group_stops_at_the_first_denied_permit() {
        let probe = handle_request(r#"{"version":1,"command":"probe","capabilities":true}"#, "").unwrap();
        assert_eq!(probe["controlled"], true);
        let temp = tempfile::tempdir().unwrap();
        let files: Vec<_> = ["first.flv", "second.mp4"].iter().map(|name| {
            let path = temp.path().join(name);
            fs::write(&path, b"video").unwrap();
            let fingerprint = metadata_fingerprint(&path, &fs::symlink_metadata(&path).unwrap());
            json!({ "path": path, "fingerprint": fingerprint })
        }).collect();
        let request = json!({
            "version": 1, "command": "trash-controlled", "token": TOKEN,
            "files": files, "witnesses": []
        }).to_string();
        assert!(handle_request(&request, TOKEN).is_err());
        let mut requests = Vec::new();
        let result = process_request(&request, TOKEN, true, |index| {
            requests.push(index);
            false
        }).unwrap();
        assert_eq!(requests, vec![0]);
        for (index, file) in files.iter().enumerate() {
            assert_eq!(result["results"][index]["status"], "not_attempted");
            assert_eq!(fs::read(file["path"].as_str().unwrap()).unwrap(), b"video");
        }
    }

    #[test]
    fn rejects_missing_invalid_and_unknown_requests() {
        assert!(handle_request("not json", TOKEN)
            .unwrap_err()
            .starts_with("invalid request:"));
        assert_eq!(
            handle_request(r#"{"command":"probe"}"#, TOKEN).unwrap_err(),
            "unsupported helper version"
        );
        assert_eq!(
            handle_request(r#"{"version":2,"command":"probe"}"#, TOKEN).unwrap_err(),
            "unsupported helper version"
        );
        assert_eq!(
            handle_request(r#"{"version":1,"command":"delete"}"#, TOKEN).unwrap_err(),
            "unsupported command"
        );
    }

    #[test]
    fn rejects_missing_short_or_mismatched_token() {
        let missing = json!({ "version": 1, "command": "trash", "files": [] }).to_string();
        assert_eq!(
            handle_request(&missing, TOKEN).unwrap_err(),
            "invalid operation token"
        );
        let short = trash_request(json!([{ "path": "/tmp/a" }]));
        let short = short.replace(TOKEN, "short");
        assert_eq!(
            handle_request(&short, TOKEN).unwrap_err(),
            "invalid operation token"
        );
        let mismatch = handle_request(&trash_request(json!([{ "path": "/tmp/a" }])), "other-token");
        assert_eq!(mismatch.unwrap_err(), "invalid operation token");
        let empty_expected = handle_request(&trash_request(json!([{ "path": "/tmp/a" }])), "");
        assert_eq!(empty_expected.unwrap_err(), "invalid operation token");
    }

    #[test]
    fn rejects_empty_non_array_and_oversized_file_lists() {
        assert_eq!(
            handle_request(&trash_request(json!([])), TOKEN).unwrap_err(),
            "invalid file list"
        );
        assert_eq!(
            handle_request(&trash_request(json!({ "path": "/tmp/a" })), TOKEN).unwrap_err(),
            "invalid file list"
        );
        let oversized = vec![json!({ "path": "relative.flv" }); 1001];
        assert_eq!(
            handle_request(&trash_request(json!(oversized)), TOKEN).unwrap_err(),
            "invalid file list"
        );
    }

    #[test]
    fn trash_request_returns_ordered_results_and_validation_errors() {
        let temp = tempfile::tempdir().unwrap();
        let missing = temp.path().join("missing.flv");
        let response = handle_request(
            &trash_request(json!([
                { "path": "relative.flv", "fingerprint": "fp" },
                { "path": missing.to_string_lossy(), "fingerprint": "fp" },
                { "path": temp.path().join("wild*card.flv").to_string_lossy(), "fingerprint": "fp" },
            ])),
            TOKEN,
        )
        .unwrap();
        let results = response["results"].as_array().unwrap();
        assert_eq!(results.len(), 3);
        assert_eq!(results[0]["path"], json!("relative.flv"));
        assert_eq!(results[0]["status"], json!("failed"));
        assert_eq!(results[0]["reason"], json!("invalid file path"));
        assert_eq!(results[1]["path"], json!(missing.to_string_lossy()));
        assert_eq!(results[1]["status"], json!("missing"));
        assert_eq!(results[1]["reason"], json!("file no longer exists"));
        assert_eq!(results[2]["status"], json!("failed"));
        assert_eq!(results[2]["reason"], json!("invalid file path"));
    }

    #[test]
    fn move_one_rejects_relative_wildcard_question_and_missing_paths() {
        for raw in ["relative.flv", "/tmp/a*.flv", "/tmp/a?.flv"] {
            let result = move_one(Path::new(raw), None);
            assert_eq!(result["status"], json!("failed"));
            assert_eq!(result["reason"], json!("invalid file path"));
        }
        let temp = tempfile::tempdir().unwrap();
        let missing = temp.path().join("missing.flv");
        let result = move_one(&missing, None);
        assert_eq!(result["status"], json!("missing"));
        assert_eq!(result["reason"], json!("file no longer exists"));
    }

    #[test]
    fn move_one_rejects_directories_and_symlinks_without_touching_files() {
        let temp = tempfile::tempdir().unwrap();
        let directory = temp.path().join("folder");
        fs::create_dir(&directory).unwrap();
        let result = move_one(&directory, None);
        assert_eq!(result["status"], json!("failed"));
        assert_eq!(result["reason"], json!("only regular files can be trashed"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let target = temp.path().join("target.flv");
            fs::write(&target, b"video").unwrap();
            let link = temp.path().join("link.flv");
            symlink(&target, &link).unwrap();
            let result = move_one(&link, None);
            assert_eq!(result["status"], json!("failed"));
            assert_eq!(result["reason"], json!("only regular files can be trashed"));
            assert!(target.exists());
            assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_recycled_path_parser_supports_v1_and_v2_index_files() {
        let original = r"C:\recordings\video.flv";
        let encoded: Vec<u16> = original.encode_utf16().chain(std::iter::once(0)).collect();

        let mut v1 = Vec::new();
        v1.extend_from_slice(&1u64.to_le_bytes());
        v1.extend_from_slice(&128u64.to_le_bytes());
        v1.extend_from_slice(&0u64.to_le_bytes());
        for unit in &encoded {
            v1.extend_from_slice(&unit.to_le_bytes());
        }
        v1.resize(544, 0);
        assert_eq!(parse_recycled_original_path(&v1).as_deref(), Some(original));

        let mut v2 = Vec::new();
        v2.extend_from_slice(&2u64.to_le_bytes());
        v2.extend_from_slice(&128u64.to_le_bytes());
        v2.extend_from_slice(&0u64.to_le_bytes());
        v2.extend_from_slice(&(encoded.len() as u32).to_le_bytes());
        for unit in &encoded {
            v2.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(parse_recycled_original_path(&v2).as_deref(), Some(original));
        assert!(parse_recycled_original_path(&[0u8; 16]).is_none());
        let mut unknown = v2.clone();
        unknown[0] = 3;
        assert!(parse_recycled_original_path(&unknown).is_none());
    }

    #[cfg(windows)]
    #[test]
    fn windows_drive_recycle_root_rejects_unc_and_relative_paths() {
        use std::path::Path;
        assert!(drive_recycle_root(Path::new(r"\\server\share\video.flv")).is_none());
        assert!(drive_recycle_root(Path::new(r"relative\video.flv")).is_none());
        let root = drive_recycle_root(Path::new(r"C:\recordings\video.flv")).unwrap();
        assert!(root.to_string_lossy().to_lowercase().contains("$recycle.bin"));
    }
    #[cfg(unix)]
    #[test]
    fn move_one_rejects_hard_linked_files_without_touching_them() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("linked.flv");
        fs::write(&file, b"video").unwrap();
        let extra = temp.path().join("extra.flv");
        fs::hard_link(&file, &extra).unwrap();
        let fingerprint =
            metadata_fingerprint(&file, &fs::symlink_metadata(&file).unwrap()).unwrap();
        let result = move_one(&file, Some(&fingerprint));
        assert_eq!(result["status"], json!("failed"));
        assert_eq!(result["reason"], json!("file has extra hard links"));
        assert!(file.exists());
        assert!(extra.exists());
    }

    #[cfg(unix)]
    #[test]
    fn move_one_rejects_a_symlinked_parent_directory() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let real = temp.path().join("real");
        fs::create_dir(&real).unwrap();
        let link = temp.path().join("link");
        symlink(&real, &link).unwrap();
        let file = real.join("video.flv");
        fs::write(&file, b"video").unwrap();
        let via_link = link.join("video.flv");
        let fingerprint =
            metadata_fingerprint(&file, &fs::symlink_metadata(&file).unwrap()).unwrap();
        let result = move_one(&via_link, Some(&fingerprint));
        assert_eq!(result["status"], json!("failed"));
        assert_eq!(result["reason"], json!("parent directory is a symbolic link"));
        assert!(file.exists());
    }

    #[test]
    fn fingerprint_validation_rejects_missing_invalid_or_changed_identity() {
        assert_eq!(
            normalize_fingerprint("file:12:345:678:90"),
            Some("file:12:345:678:90".to_string())
        );
        assert_eq!(
            normalize_fingerprint("12345:0012:345:678:90"),
            Some("file:12:345:678:90".to_string())
        );
        assert_eq!(
            normalize_fingerprint("volume:12:345:678:90"),
            Some("file:12:345:678:90".to_string())
        );
        assert_eq!(normalize_fingerprint("other:12:345:678:90"), None);
        assert_eq!(normalize_fingerprint("file:12:345:678"), None);
        assert_eq!(normalize_fingerprint("file:a:345:678:90"), None);
        assert_eq!(normalize_fingerprint("file:12:345:678:90:1"), None);

        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("fingerprint.flv");
        fs::write(&file, b"original-video").unwrap();
        let metadata = fs::symlink_metadata(&file).unwrap();
        let fingerprint = metadata_fingerprint(&file, &metadata).unwrap();
        assert!(fingerprint.starts_with("file:"));
        assert_eq!(
            normalize_fingerprint(&fingerprint),
            Some(fingerprint.clone())
        );
        let legacy = fingerprint.replacen("file:", "987654:", 1);
        assert_eq!(normalize_fingerprint(&legacy), Some(fingerprint.clone()));

        let missing = move_one(&file, None);
        assert_eq!(missing["status"], json!("failed"));
        assert_eq!(missing["reason"], json!("missing or invalid file fingerprint"));
        let invalid = move_one(&file, Some("not-a-fingerprint"));
        assert_eq!(invalid["status"], json!("failed"));
        assert_eq!(invalid["reason"], json!("missing or invalid file fingerprint"));

        // File replaced at the same path after the preview fingerprint was captured.
        fs::write(&file, b"replacement-video-with-extra-bytes").unwrap();
        let changed = move_one(&file, Some(&fingerprint));
        assert_eq!(changed["status"], json!("failed"));
        assert_eq!(changed["reason"], json!("file identity changed"));
        assert!(file.exists());
        assert_eq!(fs::read(&file).unwrap(), b"replacement-video-with-extra-bytes");
    }

    #[test]
    fn trash_request_rejects_replaced_file_without_moving_it() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("replaced.flv");
        fs::write(&file, b"old").unwrap();
        let fingerprint = metadata_fingerprint(&file, &fs::symlink_metadata(&file).unwrap()).unwrap();
        fs::write(&file, b"new-content").unwrap();
        let response = handle_request(
            &trash_request(json!([{
                "path": file.to_string_lossy(),
                "fingerprint": fingerprint,
            }])),
            TOKEN,
        )
        .unwrap();
        let results = response["results"].as_array().unwrap();
        assert_eq!(results[0]["status"], json!("failed"));
        assert_eq!(results[0]["reason"], json!("file identity changed"));
        assert_eq!(fs::read(&file).unwrap(), b"new-content");
    }

    #[test]
    fn group_precheck_failure_prevents_every_move() {
        let temp = tempfile::tempdir().unwrap();
        let good = temp.path().join("good.flv");
        fs::write(&good, b"video").unwrap();
        let good_fingerprint =
            metadata_fingerprint(&good, &fs::symlink_metadata(&good).unwrap()).unwrap();
        let missing = temp.path().join("missing.flv");
        let response = handle_request(
            &trash_request(json!([
                { "path": good.to_string_lossy(), "fingerprint": good_fingerprint },
                { "path": missing.to_string_lossy(), "fingerprint": "file:1:1:1:1" },
            ])),
            TOKEN,
        )
        .unwrap();
        let results = response["results"].as_array().unwrap();
        // The file that passed the precheck was never attempted, so it must not
        // be reported as moved, missing or failed — and it must still exist.
        assert_eq!(results[0]["status"], json!("not_attempted"));
        assert_eq!(results[1]["status"], json!("missing"));
        assert!(good.exists());
    }

    #[test]
    fn an_abnormal_result_stops_the_remaining_files() {
        let temp = tempfile::tempdir().unwrap();
        let first = temp.path().join("first.flv");
        let second = temp.path().join("second.flv");
        fs::write(&first, b"first").unwrap();
        fs::write(&second, b"second").unwrap();
        let fingerprint = |path: &Path| {
            metadata_fingerprint(path, &fs::symlink_metadata(path).unwrap()).unwrap()
        };
        let files = json!([
            { "path": first.to_string_lossy(), "fingerprint": fingerprint(&first) },
            { "path": second.to_string_lossy(), "fingerprint": fingerprint(&second) },
        ]);
        // A stub mover keeps the real recycle bin out of the test.
        let mut calls = 0;
        let results = run_group(files.as_array().unwrap(), |prepared| {
            calls += 1;
            reject(&prepared.path, "failed", "simulated failure")
        });
        assert_eq!(calls, 1);
        assert_eq!(results[0]["status"], json!("failed"));
        assert_eq!(results[1]["status"], json!("not_attempted"));
        assert!(first.exists());
        assert!(second.exists());
    }

    #[test]
    fn changed_occupancy_aborts_the_entire_verified_group() {
        let temp = tempfile::tempdir().unwrap();
        let candidate = temp.path().join("candidate.flv");
        let other = temp.path().join("other.flv");
        fs::write(&candidate, b"candidate").unwrap();
        fs::write(&other, b"support").unwrap();
        let entry = |path: &Path| json!({
            "path": path,
            "fingerprint": metadata_fingerprint(path, &fs::symlink_metadata(path).unwrap()).unwrap()
        });
        let request = json!({
            "version": 1, "command": "trash-verified", "token": TOKEN,
            "files": [entry(&candidate)], "witnesses": [entry(&other)]
        });
        fs::write(&other, b"x").unwrap();
        let response = handle_request(&request.to_string(), TOKEN).unwrap();
        assert_eq!(response["results"][0]["status"], "not_attempted");
        assert_eq!(fs::read(candidate).unwrap(), b"candidate");
        assert_eq!(fs::read(other).unwrap(), b"x");
    }

    #[test]
    fn a_file_replaced_after_the_precheck_is_not_moved() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("swap.flv");
        fs::write(&file, b"original").unwrap();
        let fingerprint =
            metadata_fingerprint(&file, &fs::symlink_metadata(&file).unwrap()).unwrap();
        let prepared = verify_one(0, &file, Some(&fingerprint)).unwrap();
        // Replaced inside the window between the precheck and the move.
        fs::write(&file, b"replacement-with-other-length").unwrap();
        let result = move_verified(&prepared);
        assert_eq!(result["status"], json!("failed"));
        assert!(file.exists());
        assert_eq!(
            fs::read(&file).unwrap(),
            b"replacement-with-other-length".to_vec()
        );
    }
}
