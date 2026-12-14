//! Windows installation checks run before NSIS reports success and on a failed
//! backend launch. Healthy launches do not walk the dependency tree.
use crate::backend::damaged_installation;
use crate::diagnostics::installation_io;
use flate2::read::GzDecoder;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path};
use tempfile::NamedTempFile;

#[derive(Deserialize)]
struct Entry {
    path: String,
    size: usize,
    sha256: String,
}

#[cfg(all(windows, not(debug_assertions)))]
pub fn check_installation(flush: bool) -> Result<usize, String> {
    let exe = std::env::current_exe().map_err(|e| installation_io("定位安装目录", &e))?;
    check(
        exe.parent().ok_or("无法定位安装目录")?,
        include_str!("../.bundle/integrity.json"),
        include_bytes!("../.bundle/repair.gz"),
        flush,
    )
}

const MAX_WORKERS: usize = 4;

fn check(root: &Path, manifest: &str, archive: &[u8], flush: bool) -> Result<usize, String> {
    let workers = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .min(MAX_WORKERS);
    check_with_workers(root, manifest, archive, flush, workers)
}

// Scope the cache to one verification. Pin Windows directories without delete
// sharing so they cannot be swapped for junctions while workers use them.
#[derive(Default)]
struct Directories(std::collections::HashMap<std::path::PathBuf, fs::File>);

impl Directories {
    fn ensure(&mut self, root: &Path, relative: &Path, create: bool) -> io::Result<bool> {
        if relative.as_os_str().is_empty() || self.0.contains_key(relative) {
            return Ok(true);
        }
        if !self.ensure(root, relative.parent().unwrap(), create)? {
            return Ok(false);
        }
        let path = root.join(relative);
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const BACKUP_SEMANTICS: u32 = 0x02000000;
            const OPEN_REPARSE_POINT: u32 = 0x00200000;
            options
                .custom_flags(BACKUP_SEMANTICS | OPEN_REPARSE_POINT)
                .share_mode(3);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY);
        }
        let file = match options.open(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                if !create {
                    return Ok(false);
                }
                fs::create_dir(&path)?;
                options.open(&path)?
            }
            #[cfg(unix)]
            Err(e) if fs::symlink_metadata(&path).is_ok_and(|m| m.is_symlink()) => {
                return Err(io::Error::other(format!("安装路径包含链接: {e}")));
            }
            Err(e) => return Err(e),
        };
        let meta = file.metadata()?;
        reject_link(&meta)?;
        if !meta.is_dir() {
            return Err(io::Error::other("安装目录无效"));
        }
        self.0.insert(relative.to_owned(), file);
        Ok(true)
    }
}

fn reject_link(meta: &fs::Metadata) -> io::Result<()> {
    #[cfg(windows)]
    let link = std::os::windows::fs::MetadataExt::file_attributes(meta) & 0x400 != 0;
    #[cfg(not(windows))]
    let link = meta.is_symlink();
    if link {
        return Err(io::Error::other("安装路径包含链接"));
    }
    Ok(())
}

fn check_with_workers(
    root: &Path,
    manifest: &str,
    archive: &[u8],
    flush: bool,
    workers: usize,
) -> Result<usize, String> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let entries: Vec<Entry> = serde_json::from_str(manifest)
        .map_err(|e| damaged_installation(format!("内置清单无效：{e}")))?;
    let mut dirs = Directories::default();
    let mut offset = 0usize;
    let mut jobs = Vec::with_capacity(entries.len());
    for entry in &entries {
        let backend = entry.path.starts_with("backend/");
        if !flush && !backend && entry.path != "node.exe" {
            continue;
        }
        let relative = Path::new(&entry.path);
        if relative.as_os_str().is_empty()
            || !relative
                .components()
                .all(|part| matches!(part, Component::Normal(_)))
        {
            return Err(damaged_installation(format!(
                "{}: 无效安装路径",
                entry.path
            )));
        }
        let exists = dirs
            .ensure(root, relative.parent().unwrap(), false)
            .map_err(|e| installation_io(&entry.path, &e))?;
        let end = offset
            .checked_add(entry.size)
            .ok_or_else(|| damaged_installation("文件大小异常"))?;
        jobs.push((entry, offset..end, exists));
        if backend {
            offset = end;
        }
    }

    // Dynamic assignment keeps small files moving while a worker hashes Node.
    // Only validation runs in parallel. Restore in manifest order from one archive.
    let next = AtomicUsize::new(0);
    let verify = || -> Result<Vec<usize>, String> {
        let mut bad = Vec::new();
        loop {
            let i = next.fetch_add(1, Ordering::Relaxed);
            let Some((entry, _, exists)) = jobs.get(i) else {
                break;
            };
            if *exists
                && matches_file(&root.join(&entry.path), entry, flush)
                    .map_err(|e| installation_io(&entry.path, &e))?
            {
                continue;
            }
            if !entry.path.starts_with("backend/") {
                return Err(damaged_installation(format!(
                    "{}: 运行组件缺失或内容不匹配",
                    entry.path
                )));
            }
            bad.push(i);
        }
        Ok(bad)
    };
    let mut bad = std::thread::scope(|scope| -> Result<Vec<usize>, String> {
        let mut handles = Vec::new();
        for _ in 1..workers.min(jobs.len()) {
            if let Ok(handle) = std::thread::Builder::new().spawn_scoped(scope, &verify) {
                handles.push(handle);
            }
        }
        let mut bad = verify()?;
        for handle in handles {
            bad.extend(handle.join().map_err(|_| "文件校验线程异常")??);
        }
        Ok(bad)
    })?;
    if bad.is_empty() {
        return Ok(0);
    }
    bad.sort_unstable();
    let mut data = Vec::new();
    GzDecoder::new(archive)
        .read_to_end(&mut data)
        .map_err(|e| {
            damaged_installation(format!("{}: 内置副本解压失败: {e}", jobs[bad[0]].0.path))
        })?;
    for &i in &bad {
        let (entry, range, _) = &jobs[i];
        let path = root.join(&entry.path);
        let corrupt = |reason: &str| damaged_installation(format!("{}: {reason}", entry.path));
        let bytes = data
            .get(range.clone())
            .ok_or_else(|| corrupt("内置副本不完整"))?;
        if format!("{:x}", Sha256::digest(bytes)) != entry.sha256 {
            return Err(corrupt("内置副本校验失败"));
        }
        let io_error = |e| installation_io(&entry.path, &e);
        dirs.ensure(root, Path::new(&entry.path).parent().unwrap(), true)
            .map_err(io_error)?;
        restore_file(&path, bytes).map_err(io_error)?;
        if !matches_file(&path, entry, false).map_err(io_error)? {
            return Err(corrupt("修复后校验失败"));
        }
    }
    Ok(bad.len())
}

fn restore_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut temp = NamedTempFile::new_in(path.parent().unwrap())?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

fn matches_file(path: &Path, entry: &Entry, flush: bool) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) => reject_link(&meta)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    }
    let mut file = match OpenOptions::new().read(true).write(flush).open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    if flush {
        file.sync_all()?;
    }
    if file.metadata()?.len() != entry.size as u64 {
        return Ok(false);
    }
    let mut hash = Sha256::new();
    io::copy(&mut file, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()) == entry.sha256)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::GzEncoder, Compression};
    use serde_json::json;

    fn entry(path: &str, bytes: &[u8]) -> serde_json::Value {
        json!({"path":path,"size":bytes.len(),"sha256":format!("{:x}",Sha256::digest(bytes))})
    }

    #[test]
    fn inaccessible_installation_path_is_not_content_corruption() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("backend"), b"not a directory").unwrap();
        let manifest = json!([entry("backend/index.js", b"main")]).to_string();
        let error = check(dir.path(), &manifest, &[], false).unwrap_err();
        assert!(error.starts_with("LR_STARTUP_ERROR=INSTALL_IO_FAILED"));
        assert!(error.contains("backend/index.js"));
    }

    #[cfg(windows)]
    #[test]
    fn locked_file_reports_busy_and_is_repairable_after_unlock() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("backend")).unwrap();
        let file = dir.path().join("backend/index.js");
        fs::write(&file, [0; 4]).unwrap();
        let manifest = json!([entry("backend/index.js", b"main")]).to_string();
        let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
        gzip.write_all(b"main").unwrap();
        let archive = gzip.finish().unwrap();
        let lock = OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&file)
            .unwrap();
        let error = check(dir.path(), &manifest, &archive, false).unwrap_err();
        assert!(error.starts_with("LR_STARTUP_ERROR=INSTALL_BUSY"));
        drop(lock);
        assert_eq!(check(dir.path(), &manifest, &archive, false).unwrap(), 1);
        assert_eq!(fs::read(file).unwrap(), b"main");
    }

    #[test]
    fn repairs_only_bad_files_and_rechecks_contents() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let zeroed = "backend/node_modules/ws/wrapper.mjs";
        let missing = "backend/dist/index.js";
        let valid = "backend/package.json";
        let original = [b'a'; 554];
        let manifest = json!([
            entry("node.exe", b"node"),
            entry(valid, b"{}"),
            entry(zeroed, &original),
            entry(missing, b"main")
        ])
        .to_string();
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(b"{}").unwrap();
        encoder.write_all(&original).unwrap();
        encoder.write_all(b"main").unwrap();
        let archive = encoder.finish().unwrap();
        fs::create_dir_all(root.join("backend/node_modules/ws")).unwrap();
        fs::write(root.join("node.exe"), b"node").unwrap();
        fs::write(root.join(valid), b"{}").unwrap();
        fs::write(root.join(zeroed), [0; 554]).unwrap();
        fs::write(root.join("backend/user.db"), b"user").unwrap();
        let error = check(root, &manifest, b"broken", false).unwrap_err();
        assert_eq!(error.lines().next(), Some("安装文件损坏，请重新安装"));
        assert!(error.contains(zeroed));
        assert_eq!(fs::read(root.join(zeroed)).unwrap(), [0; 554]);
        assert_eq!(check(root, &manifest, &archive, false).unwrap(), 2);
        assert_eq!(fs::read(root.join(zeroed)).unwrap(), original);
        assert_eq!(fs::read(root.join(missing)).unwrap(), b"main");
        assert_eq!(fs::read(root.join("backend/user.db")).unwrap(), b"user");
        assert_eq!(check(root, &manifest, &archive, true).unwrap(), 0);
        fs::write(root.join("node.exe"), [0; 4]).unwrap();
        let error = check(root, &manifest, &archive, true).unwrap_err();
        assert_eq!(error.lines().next(), Some("安装文件损坏，请重新安装"));
        assert!(error.contains("node.exe"));
    }

    #[test]
    fn concurrent_verification_checks_every_file_and_restores_in_archive_order() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut entries = Vec::new();
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        let mut files = Vec::new();
        for i in 0..96 {
            let path = format!("backend/modules/{}/file-{i}.js", i % 4);
            let bytes = vec![i + 1; usize::from(i) + 1];
            entries.push(entry(&path, &bytes));
            encoder.write_all(&bytes).unwrap();
            files.push((root.join(path), bytes));
        }
        let archive = encoder.finish().unwrap();
        let manifest = serde_json::to_string(&entries).unwrap();
        // Missing parent directories, then 96 same-size corruptions.
        assert_eq!(
            check_with_workers(root, &manifest, &archive, true, 4).unwrap(),
            files.len()
        );
        for (path, bytes) in &files {
            fs::write(path, vec![0; bytes.len()]).unwrap();
        }
        assert_eq!(
            check_with_workers(root, &manifest, &archive, true, 4).unwrap(),
            files.len()
        );
        for (path, bytes) in &files {
            assert_eq!(&fs::read(path).unwrap(), bytes);
        }
        assert_eq!(
            check_with_workers(root, &manifest, &archive, true, 1).unwrap(),
            0
        );
        let mut dirs = Directories::default();
        for (path, _) in files {
            assert!(dirs
                .ensure(
                    root,
                    path.strip_prefix(root).unwrap().parent().unwrap(),
                    false
                )
                .unwrap());
        }
        assert_eq!(dirs.0.len(), 6); // backend, modules, four shared subdirectories
    }

    #[cfg(unix)]
    #[test]
    fn cached_directory_does_not_bypass_leaf_or_next_run_link_checks() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir(root.join("backend")).unwrap();
        let file = root.join("backend/index.js");
        fs::write(&file, b"main").unwrap();
        let manifest = json!([entry("backend/index.js", b"main")]).to_string();
        assert_eq!(check(root, &manifest, &[], true).unwrap(), 0);
        fs::rename(&file, root.join("other")).unwrap();
        std::os::unix::fs::symlink(root.join("other"), &file).unwrap();
        assert!(check(root, &manifest, &[], true)
            .unwrap_err()
            .contains("链接"));
        fs::rename(root.join("backend"), root.join("old")).unwrap();
        std::os::unix::fs::symlink(root.join("old"), root.join("backend")).unwrap();
        assert!(check(root, &manifest, &[], true)
            .unwrap_err()
            .contains("链接"));
    }

    #[test]
    fn rejects_paths_outside_installation() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = json!([entry("backend/missing/../../outside", b"bad")]).to_string();
        assert!(check(dir.path(), &manifest, &[], false)
            .unwrap_err()
            .contains("无效安装路径"));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.path(), dir.path().join("backend")).unwrap();
            let manifest = json!([entry("backend/index.js", b"bad")]).to_string();
            assert!(check(dir.path(), &manifest, &[], false)
                .unwrap_err()
                .contains("链接"));
        }
    }
}
