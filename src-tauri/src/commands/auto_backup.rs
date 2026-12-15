use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{Read, Seek};
use std::sync::Mutex;
static BACKUPS: Mutex<()> = Mutex::new(());
const STATE: &str = ".novelforge/auto-backup.json";
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Archive {
    pub id: String,
    pub path: String,
    pub created_at: String,
    pub bytes: u64,
    pub sha256: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub enabled: bool,
    pub directory: String,
    pub trigger: String,
    pub keep: usize,
    pub last_attempt: Option<String>,
    pub last_success: Option<String>,
    pub last_error: Option<String>,
    pub last_fingerprint: Option<String>,
    pub archives: Vec<Archive>,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: false,
            directory: String::new(),
            trigger: "daily".into(),
            keep: 10,
            last_attempt: None,
            last_success: None,
            last_error: None,
            last_fingerprint: None,
            archives: vec![],
        }
    }
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub settings: Settings,
    pub available_bytes: Option<u64>,
    pub cleanup: Vec<Archive>,
    pub message: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Configure {
    pub project_path: String,
    pub enabled: bool,
    pub directory: String,
    pub trigger: String,
    pub keep: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub project_path: String,
    pub manual: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cleanup {
    pub project_path: String,
    pub archive_ids: Vec<String>,
}
fn read(root: &Path) -> Result<Settings, String> {
    let path = storage::safe_relative(root, STATE)?;
    if !path.exists() {
        return Ok(Settings::default());
    }
    serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?)
        .map_err(|e| format!("自动备份设置损坏：{e}"))
}
fn write(root: &Path, state: &Settings) -> Result<(), String> {
    storage::atomic_write(
        &storage::safe_relative(root, STATE)?,
        &serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?,
    )
}
fn destination(root: &Path, directory: &str) -> Result<PathBuf, String> {
    let target = PathBuf::from(directory)
        .canonicalize()
        .map_err(|e| format!("备份目录不可用：{e}"))?;
    if !target.is_dir() || target.starts_with(root) {
        return Err("请选择项目之外的独立备份目录".into());
    }
    Ok(target)
}
#[cfg(windows)]
fn available(directory: &str) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(
            path: *const u16,
            available: *mut u64,
            total: *mut u64,
            free: *mut u64,
        ) -> i32;
    }
    let path: Vec<u16> = std::ffi::OsStr::new(directory)
        .encode_wide()
        .chain(Some(0))
        .collect();
    let mut bytes = 0;
    // The path is NUL-terminated and the output pointer lives for this call.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut bytes,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(bytes)
}
#[cfg(not(windows))]
fn available(_directory: &str) -> Option<u64> {
    None
}
fn candidates(state: &Settings) -> Vec<Archive> {
    let mut archives: Vec<_> = state
        .archives
        .iter()
        .filter(|a| Path::new(&a.path).parent() == Some(Path::new(&state.directory)))
        .cloned()
        .collect();
    archives.reverse();
    archives.into_iter().skip(state.keep.max(1)).collect()
}
fn status(state: Settings, message: &str) -> Status {
    Status {
        available_bytes: available(&state.directory),
        cleanup: candidates(&state),
        settings: state,
        message: message.into(),
    }
}
#[tauri::command]
pub fn auto_backup_status(path: String) -> Result<Status, String> {
    let _guard = BACKUPS.lock().map_err(|_| "备份锁不可用")?;
    let (root, _) = project_connection(&path)?;
    Ok(status(read(&root)?, ""))
}
#[tauri::command]
pub fn configure_auto_backup(input: Configure) -> Result<Status, String> {
    let _guard = BACKUPS.lock().map_err(|_| "备份锁不可用")?;
    let (root, _) = project_connection(&input.project_path)?;
    if !(1..=100).contains(&input.keep) || !matches!(input.trigger.as_str(), "daily" | "session") {
        return Err("备份策略无效".into());
    }
    let directory = if input.enabled || !input.directory.is_empty() {
        destination(&root, &input.directory)?
            .to_string_lossy()
            .into_owned()
    } else {
        String::new()
    };
    let mut state = read(&root)?;
    if state.directory != directory {
        state.last_fingerprint = None;
        state.last_success = None;
    }
    state.enabled = input.enabled;
    state.directory = directory;
    state.trigger = input.trigger;
    state.keep = input.keep;
    state.last_error = None;
    write(&root, &state)?;
    Ok(status(state, "自动备份设置已保存"))
}
fn digest(path: &Path) -> Result<String, String> {
    digest_file(&mut fs::File::open(path).map_err(|e| e.to_string())?)
}
fn digest_file(file: &mut fs::File) -> Result<String, String> {
    let mut hash = Sha256::new();
    let mut bytes = [0; 65536];
    loop {
        let n = file.read(&mut bytes).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hash.update(&bytes[..n]);
    }
    Ok(format!("{:x}", hash.finalize()))
}
// Only the most recent successful archive is associated with last_fingerprint.
fn verify_latest(state: &Settings, directory: &Path) -> Result<(), String> {
    let archive = state.archives.last().ok_or("缺少备份记录")?;
    let path = Path::new(&archive.path);
    if state.last_success.as_ref() != Some(&archive.created_at)
        || path.parent() != Some(directory)
        || path.extension().and_then(|s| s.to_str()) != Some("nfbackup")
    {
        return Err("最近备份记录与当前目录或成功时间不符".into());
    }
    let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file()
        || meta.len() != archive.bytes
        || path.canonicalize().map_err(|e| e.to_string())?.parent() != Some(directory)
    {
        return Err("最近备份文件已变化或路径无效".into());
    }
    let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
    if digest_file(&mut file)? != archive.sha256 {
        return Err("最近备份摘要不匹配".into());
    }
    file.rewind().map_err(|e| e.to_string())?;
    backup::validate_file(file, archive.path.clone())?;
    Ok(())
}
fn fingerprint(root: &Path) -> Result<String, String> {
    fn collect(root: &Path, dir: &Path, entries: &mut Vec<(String, String)>) -> Result<(), String> {
        for item in fs::read_dir(dir).map_err(|e| e.to_string())? {
            let path = item.map_err(|e| e.to_string())?.path();
            let name = path
                .strip_prefix(root)
                .map_err(|e| e.to_string())?
                .to_string_lossy()
                .replace('\\', "/");
            if name == STATE
                || name == ".novelforge/session.lock"
                || [
                    ".novelforge/cache",
                    ".novelforge/index",
                    ".novelforge/logs",
                    ".novelforge/exports",
                    ".novelforge/batch-journal",
                ]
                .iter()
                .any(|prefix| name == *prefix || name.starts_with(&format!("{prefix}/")))
            {
                continue;
            }
            let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
            if meta.file_type().is_symlink() {
                return Err("自动备份不跟随符号链接".into());
            }
            storage::ensure_within_root(root, &path)?;
            if meta.is_dir() {
                collect(root, &path, entries)?
            } else if meta.is_file() {
                entries.push((name, digest(&path)?));
            }
        }
        Ok(())
    }
    let mut entries = vec![];
    collect(root, root, &mut entries)?;
    entries.sort();
    let mut hash = Sha256::new();
    hash.update(serde_json::to_vec(&entries).map_err(|e| e.to_string())?);
    Ok(format!("{:x}", hash.finalize()))
}
fn run(input: Run) -> Result<Status, String> {
    let _guard = BACKUPS.lock().map_err(|_| "备份锁不可用")?;
    let (root, _) = project_connection(&input.project_path)?;
    let mut state = read(&root)?;
    if !input.manual && !state.enabled {
        return Ok(status(state, "自动备份未启用"));
    }
    let today = chrono::Local::now().date_naive();
    if !input.manual
        && state.trigger == "daily"
        && state
            .last_success
            .as_deref()
            .and_then(|time| chrono::DateTime::parse_from_rfc3339(time).ok())
            .is_some_and(|time| time.with_timezone(&chrono::Local).date_naive() == today)
    {
        return Ok(status(state, "今日自动备份已完成"));
    }
    state.last_attempt = Some(storage::now());
    let mut replacing = false;
    let result = (|| -> Result<Option<Archive>, String> {
        let directory = destination(&root, &state.directory)?;
        let hash = fingerprint(&root)?;
        if state.last_fingerprint.as_ref() == Some(&hash) {
            if verify_latest(&state, &directory).is_ok() {
                return Ok(None);
            }
            replacing = true;
        }
        let report = backup::create(input.project_path, directory.to_string_lossy().into_owned())?;
        let path = PathBuf::from(&report.path);
        let archive = Archive {
            id: storage::new_id(),
            path: report.path.clone(),
            created_at: storage::now(),
            bytes: fs::metadata(&path).map_err(|e| e.to_string())?.len(),
            sha256: digest(&path)?,
        };
        state.last_fingerprint = Some(hash);
        Ok(Some(archive))
    })();
    let message = match result {
        Ok(Some(archive)) => {
            state.last_success = Some(archive.created_at.clone());
            state.last_error = None;
            state.archives.push(archive);
            if replacing {
                "最近备份不可用，已重新创建独立备份并通过完整校验".into()
            } else {
                "独立备份已创建并通过完整校验".into()
            }
        }
        Ok(None) => {
            state.last_error = None;
            "项目内容未变化，最近备份已通过完整校验，无需重复备份".into()
        }
        Err(error) => {
            let error = if replacing {
                format!("最近备份不可用，重新创建失败：{error}")
            } else {
                error
            };
            state.last_error = Some(error.clone());
            format!("自动备份失败：{error}")
        }
    };
    write(&root, &state)?;
    Ok(status(state, &message))
}
#[tauri::command]
pub async fn run_auto_backup(input: Run) -> Result<Status, String> {
    tauri::async_runtime::spawn_blocking(move || run(input))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn cleanup_auto_backups(input: Cleanup) -> Result<Status, String> {
    tauri::async_runtime::spawn_blocking(move || cleanup(input))
        .await
        .map_err(|e| e.to_string())?
}
fn cleanup(input: Cleanup) -> Result<Status, String> {
    let _guard = BACKUPS.lock().map_err(|_| "备份锁不可用")?;
    let (root, _) = project_connection(&input.project_path)?;
    let mut state = read(&root)?;
    let dir = destination(&root, &state.directory)?;
    let expected = candidates(&state);
    let ids: HashSet<_> = input.archive_ids.iter().collect();
    if ids.len() != input.archive_ids.len()
        || ids.is_empty()
        || expected.iter().map(|a| &a.id).collect::<HashSet<_>>() != ids
    {
        return Err("清理预览已变化，请重新查看后确认".into());
    }
    for archive in &expected {
        let path = PathBuf::from(&archive.path);
        let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if !meta.is_file()
            || meta.file_type().is_symlink()
            || path.canonicalize().map_err(|e| e.to_string())?.parent() != Some(dir.as_path())
            || path.extension().and_then(|s| s.to_str()) != Some("nfbackup")
            || digest(&path)? != archive.sha256
        {
            return Err("备份文件已变化或路径无效，取消清理".into());
        }
    }
    for archive in expected {
        fs::remove_file(&archive.path).map_err(|e| e.to_string())?;
        state.archives.retain(|item| item.id != archive.id);
        write(&root, &state)?;
    }
    Ok(status(state, "已删除预览中的旧备份，保留最新备份"))
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture {
        root: PathBuf,
        destination: PathBuf,
        path: String,
    }
    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("novelforge-autobackup-{}", storage::new_id()));
            let destination = std::env::temp_dir().join(format!(
                "novelforge-autobackup-target-{}",
                storage::new_id()
            ));
            fs::create_dir_all(&root).unwrap();
            fs::create_dir_all(&destination).unwrap();
            let path = root.to_string_lossy().into_owned();
            create_project(ProjectInput {
                path: path.clone(),
                title: "自动备份测试".into(),
                author: "".into(),
                description: "".into(),
                genre: "".into(),
                target_words: 1,
            })
            .unwrap();
            Self {
                root,
                destination,
                path,
            }
        }
        fn configure(&self, trigger: &str, keep: usize) -> Status {
            configure_auto_backup(Configure {
                project_path: self.path.clone(),
                enabled: true,
                directory: self.destination.to_string_lossy().into_owned(),
                trigger: trigger.into(),
                keep,
            })
            .unwrap()
        }
        fn run(&self, manual: bool) -> Status {
            tauri::async_runtime::block_on(run_auto_backup(Run {
                project_path: self.path.clone(),
                manual,
            }))
            .unwrap()
        }
        fn change(&self, title: &str) {
            upsert_entity(EntityInput {
                project_path: self.path.clone(),
                id: Some("test".into()),
                kind: "character".into(),
                title: title.into(),
                content: serde_json::json!({}),
                tags: vec![],
            })
            .unwrap();
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = guard::release_project(self.path.clone());
            if std::env::var_os("NOVELFORGE_KEEP_FIXTURES").is_some() {
                eprintln!(
                    "project={} backups={}",
                    self.root.display(),
                    self.destination.display()
                );
                return;
            }
            let _ = fs::remove_dir_all(&self.root);
            let _ = fs::remove_dir_all(&self.destination);
        }
    }
    #[test]
    fn manual_check_replaces_a_moved_daily_backup() {
        let f = Fixture::new();
        f.configure("daily", 2);
        let first = f.run(false);
        assert!(first.settings.last_error.is_none(), "{first:?}");
        let archive = &first.settings.archives[0];
        let moved = f.root.with_extension("moved");
        fs::create_dir(&moved).unwrap();
        let saved = moved.join("first.nfbackup");
        fs::rename(&archive.path, &saved).unwrap();
        assert_eq!(
            fingerprint(&f.root).unwrap(),
            first.settings.last_fingerprint.unwrap()
        );
        assert_eq!(f.run(false).message, "今日自动备份已完成");
        let checked = f.run(true);
        assert!(checked.settings.last_error.is_none(), "{checked:?}");
        let replacement = checked.settings.archives.last().unwrap();
        assert_ne!(replacement.id, archive.id, "{checked:?}");
        assert_eq!(
            Path::new(&replacement.path).parent().unwrap(),
            f.destination.canonicalize().unwrap()
        );
        tauri::async_runtime::block_on(backup::validate_backup(replacement.path.clone())).unwrap();
        assert_eq!(digest(&saved).unwrap(), archive.sha256);
        assert!(f.run(true).message.contains("未变化"));
        if std::env::var_os("NOVELFORGE_KEEP_FIXTURES").is_none() {
            fs::remove_file(saved).unwrap();
            fs::remove_dir(moved).unwrap();
        }
    }
    #[test]
    fn damaged_latest_archive_cannot_be_replaced_by_an_older_snapshot_for_deduplication() {
        let f = Fixture::new();
        f.configure("session", 3);
        let old = f.run(false).settings.archives[0].clone();
        f.change("第二版");
        let current = f.run(false).settings.archives[1].clone();
        let saved = f.destination.join("intact.nfbackup");
        fs::rename(&current.path, &saved).unwrap();
        let mut bytes = fs::read(&saved).unwrap();
        bytes.truncate(bytes.len() / 2);
        fs::write(&current.path, &bytes).unwrap();
        let result = f.run(false);
        assert!(result.settings.last_error.is_none(), "{result:?}");
        assert!(result.message.contains("重新创建"));
        let new = result.settings.archives.last().unwrap();
        assert_ne!(new.id, current.id);
        tauri::async_runtime::block_on(backup::validate_backup(new.path.clone())).unwrap();
        assert_eq!(fs::read(&current.path).unwrap(), bytes);
        assert_eq!(digest(&saved).unwrap(), current.sha256);
        assert_eq!(digest(Path::new(&old.path)).unwrap(), old.sha256);
    }

    #[test]
    fn manual_check_requires_both_registered_digest_and_full_validation() {
        let f = Fixture::new();
        f.configure("session", 3);
        let mut state = f.run(false).settings;
        // Even a valid package of the expected size must match the registered digest.
        state.archives[0].sha256.clear();
        write(&f.root, &state).unwrap();
        let mut state = f.run(true).settings;
        assert_eq!(state.archives.len(), 2);
        // Matching size and digest alone cannot establish that a file is restorable.
        let latest = state.archives.last_mut().unwrap();
        let damaged = f.destination.join("truncated.nfbackup");
        let bytes = fs::read(&latest.path).unwrap();
        fs::write(&damaged, &bytes[..bytes.len() / 2]).unwrap();
        latest.path = damaged
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        latest.bytes = fs::metadata(&damaged).unwrap().len();
        latest.sha256 = digest(&damaged).unwrap();
        write(&f.root, &state).unwrap();
        let checked = f.run(true);
        assert!(checked.settings.last_error.is_none(), "{checked:?}");
        assert_eq!(checked.settings.archives.len(), 3);
        assert!(checked.message.contains("重新创建"));
    }

    #[test]
    fn manual_check_reports_a_failed_rebuild_when_the_only_archive_is_gone() {
        let f = Fixture::new();
        f.configure("daily", 2);
        // A volume is a directory. An empty volume without a Markdown mirror
        // can disappear without changing the file fingerprint.
        let data = create_node(NodeInput {
            project_path: f.path.clone(),
            kind: "volume".into(),
            title: "空卷".into(),
            parent_id: None,
        })
        .unwrap();
        let volume = data.nodes.iter().find(|n| n.title == "空卷").unwrap();
        let dir = f.root.join(&volume.file_path);
        fs::remove_file(dir.join(".novelforge.md")).unwrap();
        let first = f.run(false).settings;
        assert_eq!(first.archives.len(), 1);
        fs::remove_file(&first.archives[0].path).unwrap();
        fs::remove_dir(&dir).unwrap();
        assert_eq!(Some(fingerprint(&f.root).unwrap()), first.last_fingerprint);

        let failed = f.run(true);
        let persisted = auto_backup_status(f.path.clone()).unwrap().settings;
        let error = persisted.last_error.as_deref().unwrap();
        assert_eq!(failed.settings.last_error, persisted.last_error);
        assert!(failed.message.contains(error));
        assert!(error.contains("备份缺失正文：空卷"), "{error}");
        assert!(
            error.contains("最近备份不可用") && error.contains("重新创建失败"),
            "{error}"
        );
        assert_eq!(persisted.last_success, first.last_success);
        assert_eq!(persisted.last_fingerprint, first.last_fingerprint);
        assert_eq!(persisted.archives.len(), 1);
        assert_eq!(persisted.archives[0].id, first.archives[0].id);
        let daily = f.run(false);
        assert_eq!(daily.message, "今日自动备份已完成");
        assert_eq!(daily.settings.last_error, persisted.last_error);
        assert_eq!(fs::read_dir(&f.destination).unwrap().count(), 0);
        assert!(!dir.exists());

        fs::create_dir(dir).unwrap();
        let retry = f.run(true);
        assert!(retry.settings.last_error.is_none(), "{retry:?}");
        assert_eq!(retry.settings.archives.len(), 2);
        assert!(retry.message.contains("重新创建"));
        tauri::async_runtime::block_on(backup::validate_backup(
            retry.settings.archives[1].path.clone(),
        ))
        .unwrap();
    }

    #[test]
    fn failed_creation_reports_the_error_and_preserves_the_last_success() {
        let f = Fixture::new();
        f.configure("daily", 2);
        let first = f.run(false).settings;
        let chapter = f.root.join("manuscript/volume_001/chapter_001.md");
        fs::rename(&chapter, chapter.with_extension("saved")).unwrap();
        let checked = f.run(true);
        assert!(checked.message.contains("自动备份失败"));
        let persisted = auto_backup_status(f.path.clone()).unwrap().settings;
        assert_eq!(persisted.last_error, checked.settings.last_error);
        assert!(persisted.last_error.unwrap().contains("备份缺失正文"));
        assert_eq!(persisted.last_success, first.last_success);
        assert_eq!(persisted.last_fingerprint, first.last_fingerprint);
        assert_eq!(persisted.archives.len(), 1);
        tauri::async_runtime::block_on(backup::validate_backup(first.archives[0].path.clone()))
            .unwrap();
    }

    #[test]
    fn unchanged_project_skips_backup_and_restored_project_does_not_inherit_machine_settings() {
        let f = Fixture::new();
        f.configure("session", 2);
        let first = f.run(false);
        assert!(
            first.settings.last_error.is_none(),
            "{:?}",
            first.settings.last_error
        );
        assert_eq!(first.settings.archives.len(), 1);
        let next = f.run(false);
        assert_eq!(next.settings.archives.len(), 1);
        assert!(next.message.contains("未变化"));
        let file = fs::File::open(&first.settings.archives[0].path).unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();
        assert!(zip.by_name(STATE).is_err());
        f.change("新人物");
        assert_eq!(f.run(false).settings.archives.len(), 2);
    }
    #[test]
    fn daily_policy_and_manual_check_keep_only_changed_snapshots() {
        let f = Fixture::new();
        f.configure("daily", 2);
        assert_eq!(f.run(false).settings.archives.len(), 1);
        f.change("变化");
        assert_eq!(f.run(false).settings.archives.len(), 1);
        assert_eq!(f.run(true).settings.archives.len(), 2);
        assert_eq!(f.run(true).settings.archives.len(), 2);
    }
    #[test]
    fn cleanup_requires_current_preview_and_preserves_unregistered_files() {
        let f = Fixture::new();
        f.configure("session", 1);
        f.run(false);
        f.change("第二版");
        let next = f.run(false);
        let unrelated = f.destination.join("unrelated.nfbackup");
        fs::write(&unrelated, "unrelated").unwrap();
        assert_eq!(next.cleanup.len(), 1);
        assert!(cleanup(Cleanup {
            project_path: f.path.clone(),
            archive_ids: vec!["not-managed".into()]
        })
        .is_err());
        let newest = next.settings.archives.last().unwrap().path.clone();
        let old = next.cleanup[0].path.clone();
        let status = cleanup(Cleanup {
            project_path: f.path.clone(),
            archive_ids: next.cleanup.iter().map(|a| a.id.clone()).collect(),
        })
        .unwrap();
        assert_eq!(status.settings.archives.len(), 1);
        assert!(Path::new(&newest).exists());
        assert!(!Path::new(&old).exists());
        assert!(unrelated.exists());
    }
    #[test]
    fn unavailable_destination_is_recorded_and_modified_archive_cannot_be_cleaned() {
        let f = Fixture::new();
        f.configure("session", 1);
        f.run(false);
        f.change("第二版");
        let next = f.run(false);
        fs::write(&next.cleanup[0].path, "外部替换").unwrap();
        assert!(cleanup(Cleanup {
            project_path: f.path.clone(),
            archive_ids: next.cleanup.iter().map(|a| a.id.clone()).collect()
        })
        .is_err());
        assert!(Path::new(&next.cleanup[0].path).exists());
        let mut state = read(&f.root).unwrap();
        state.directory = f.destination.join("missing").to_string_lossy().into_owned();
        write(&f.root, &state).unwrap();
        assert!(f.run(false).settings.last_error.is_some());
        assert!(configure_auto_backup(Configure {
            project_path: f.path.clone(),
            enabled: true,
            directory: f.root.join(".novelforge").to_string_lossy().into_owned(),
            trigger: "daily".into(),
            keep: 10
        })
        .is_err());
    }
}
