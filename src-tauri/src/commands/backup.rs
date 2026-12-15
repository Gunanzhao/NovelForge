use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{Read, Seek};
use zip::ZipArchive;
const MANIFEST: &str = "novelforge-backup.json";
const MAX_BYTES: u64 = 8 * 1024 * 1024 * 1024;
#[derive(Debug, Serialize, Deserialize)]
struct Entry {
    size: u64,
    sha256: String,
}
#[derive(Debug, Serialize, Deserialize)]
struct Manifest {
    format: u32,
    created_at: String,
    files: BTreeMap<String, Entry>,
    directories: Vec<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupReport {
    pub path: String,
    pub file_count: usize,
    pub total_bytes: u64,
}
fn ignored(name: &str) -> bool {
    matches!(
        name,
        ".novelforge/session.lock"
            | ".novelforge/database.sqlite"
            | ".novelforge/database.sqlite-wal"
            | ".novelforge/database.sqlite-shm"
            | ".novelforge/auto-backup.json"
    ) || name.starts_with(".novelforge/cache/")
        || name.starts_with(".novelforge/index/")
        || name.starts_with(".novelforge/exports/")
}
type FileSnapshot = BTreeMap<String, (u64, std::time::SystemTime)>;

fn list(
    root: &Path,
    directory: &Path,
    mut files: Option<&mut FileSnapshot>,
    mut directories: Option<&mut Vec<String>>,
) -> Result<(), String> {
    for item in fs::read_dir(directory).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        let path = item.path();
        let name = path
            .strip_prefix(root)
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        // Only the final consistency scan collects directories. In an excluded
        // subtree keep the directory structure and link checks, but no files.
        let included = files.as_deref_mut().filter(|_| !ignored(&name));
        if included.is_none() && directories.is_none() {
            continue;
        }
        let metadata = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if metadata.file_type().is_symlink() {
            return Err(format!("备份不跟随符号链接：{name}"));
        }
        if included.is_some() || metadata.is_dir() {
            storage::ensure_within_root(root, &path)?;
        }
        if metadata.is_dir() {
            if let Some(dirs) = directories.as_deref_mut() {
                dirs.push(name);
            }
            list(root, &path, included, directories.as_deref_mut())?;
        } else if let Some(files) = included.filter(|_| metadata.is_file()) {
            files.insert(
                name,
                (
                    metadata.len(),
                    metadata.modified().map_err(|e| e.to_string())?,
                ),
            );
        }
    }
    Ok(())
}
fn transfer(reader: &mut impl Read, writer: &mut impl Write, limit: u64) -> Result<Entry, String> {
    let mut hash = Sha256::new();
    let mut size = 0;
    let mut buffer = [0u8; 65536];
    loop {
        let n = reader
            .read(&mut buffer)
            .map_err(|e| format!("读取备份数据失败：{e}"))?;
        if n == 0 {
            break;
        }
        size += n as u64;
        if size > limit {
            return Err("备份内容超过安全大小限制".into());
        }
        hash.update(&buffer[..n]);
        writer.write_all(&buffer[..n]).map_err(|e| e.to_string())?;
    }
    Ok(Entry {
        size,
        sha256: format!("{:x}", hash.finalize()),
    })
}
fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains(['\\', ':', '\0'])
        && name.split('/').all(|part| {
            let base = part.split('.').next().unwrap_or("").to_ascii_uppercase();
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.ends_with([' ', '.'])
                && !matches!(
                    base.as_str(),
                    "CON"
                        | "PRN"
                        | "AUX"
                        | "NUL"
                        | "COM1"
                        | "COM2"
                        | "COM3"
                        | "COM4"
                        | "COM5"
                        | "COM6"
                        | "COM7"
                        | "COM8"
                        | "COM9"
                        | "LPT1"
                        | "LPT2"
                        | "LPT3"
                        | "LPT4"
                        | "LPT5"
                        | "LPT6"
                        | "LPT7"
                        | "LPT8"
                        | "LPT9"
                )
        })
}
fn manifest<R: Read + Seek>(archive: &mut ZipArchive<R>) -> Result<Manifest, String> {
    if archive.len() > 100001 {
        return Err("备份文件数量过多".into());
    }
    let file = archive
        .by_name(MANIFEST)
        .map_err(|_| "不是 NovelForge 完整备份")?;
    if file.size() > 32 * 1024 * 1024 {
        return Err("备份清单过大".into());
    }
    let value: Manifest = serde_json::from_reader(file.take(32 * 1024 * 1024 + 1))
        .map_err(|e| format!("备份清单无效：{e}"))?;
    if value.format != 1
        || value.files.len() + 1 != archive.len()
        || !value.files.contains_key("project.json")
        || !value.files.contains_key(".novelforge/database.sqlite")
    {
        return Err("备份格式或必要文件不完整".into());
    }
    let mut seen = HashSet::new();
    let mut total = 0u64;
    for i in 0..archive.len() {
        let file = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = file
            .name()
            .map_err(|error| format!("备份文件名无效：{error}"))?;
        if !safe_name(&name)
            || !seen.insert(name.to_lowercase())
            || file.is_dir()
            || file
                .unix_mode()
                .is_some_and(|mode| mode & 0o170000 == 0o120000)
        {
            return Err(format!("备份路径不安全或重复：{name}"));
        }
        if name == MANIFEST {
            continue;
        }
        let entry = value.files.get(name.as_ref()).ok_or("备份包含未登记文件")?;
        if entry.size != file.size() {
            return Err(format!("备份大小不匹配：{name}"));
        }
        total = total.checked_add(entry.size).ok_or("备份大小溢出")?;
        if total > MAX_BYTES {
            return Err("备份解压大小超过 8 GB".into());
        }
    }
    let mut seen_directories = HashSet::new();
    if value.directories.len() > 100000
        || value.directories.iter().any(|name| {
            !safe_name(name)
                || !seen_directories.insert(name.to_lowercase())
                || value
                    .files
                    .keys()
                    .any(|file| file.eq_ignore_ascii_case(name))
        })
    {
        return Err("备份目录清单无效".into());
    }
    Ok(value)
}
#[cfg(test)]
fn verify<R: Read + Seek>(archive: &mut ZipArchive<R>, value: &Manifest) -> Result<(), String> {
    for (name, expected) in &value.files {
        let mut file = archive.by_name(name).map_err(|e| e.to_string())?;
        let actual = transfer(&mut file, &mut std::io::sink(), expected.size)?;
        if actual.size != expected.size || actual.sha256 != expected.sha256 {
            return Err(format!("备份校验失败：{name}"));
        }
    }
    Ok(())
}
fn validate_references(root: &Path, db: &Connection) -> Result<(), String> {
    let nodes = storage::all_nodes(db, true)?;
    let valid_node_path = |node: &NodeRecord, path: &Path| {
        if node.kind == "volume" {
            path.is_dir()
        } else {
            path.is_file()
        }
    };
    for node in nodes.iter().filter(|node| node.deleted_at.is_none()) {
        if !valid_node_path(node, &storage::safe_relative(root, &node.file_path)?) {
            return Err(format!("备份缺失正文：{}", node.title));
        }
    }
    for entity in storage::all_entities(db, false)? {
        if !storage::safe_relative(root, &entity.file_path)?.is_file() {
            return Err(format!("备份缺失资料：{}", entity.title));
        }
    }
    let mut revisions = db
        .prepare("SELECT file_path FROM revisions")
        .map_err(|error| error.to_string())?;
    let paths = revisions
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;
    for path in paths {
        let path = path.map_err(|error| error.to_string())?;
        if !storage::safe_relative(root, &path)?.is_file() {
            return Err(format!("备份缺失历史版本：{path}"));
        }
    }
    let mut covered = HashSet::new();
    for item in storage::trash_items(db)? {
        let trash_path = storage::safe_trash_path(root, &item.trash_path)
            .map_err(|error| format!("备份回收站条目无效（{}）：{}", item.title, error))?;
        if item.ref_kind == "node" {
            let node = nodes
                .iter()
                .find(|node| node.id == item.ref_id && node.deleted_at.is_some())
                .ok_or("备份回收站节点记录无效")?;
            let prefix = node_path_prefix(node);
            let base = if node.kind == "chapter" {
                trash_path.with_extension("")
            } else {
                trash_path.clone()
            };
            for id in trash::deletion_batch_ids(db, &nodes, node)? {
                let child = nodes
                    .iter()
                    .find(|child| child.id == id)
                    .ok_or("备份回收站子节点记录无效")?;
                let path = if id == node.id {
                    trash_path.clone()
                } else {
                    let relative = Path::new(&child.file_path)
                        .strip_prefix(&prefix)
                        .map_err(|_| "备份回收站子节点路径无效")?;
                    base.join(relative)
                };
                storage::ensure_within_root(root, &path)?;
                if !valid_node_path(child, &path) {
                    return Err(format!(
                        "备份缺失回收站正文：{}（{}）",
                        child.title,
                        path.display()
                    ));
                }
                covered.insert(id);
            }
        } else if item.ref_kind != "entity" || !trash_path.is_file() {
            return Err(format!("备份回收站资料无效：{}", item.title));
        }
    }
    if nodes
        .iter()
        .any(|node| node.deleted_at.is_some() && !covered.contains(&node.id))
    {
        return Err("备份存在缺少回收站记录的已删除节点".into());
    }
    Ok(())
}
// All three entry points validate the same extracted project, including DB references.
fn extract_and_validate<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    value: &Manifest,
    stage: &Path,
) -> Result<(), String> {
    for name in &value.directories {
        fs::create_dir_all(storage::safe_relative(stage, name)?).map_err(|e| e.to_string())?;
    }
    for (name, expected) in &value.files {
        let target = storage::safe_relative(stage, name)?;
        fs::create_dir_all(target.parent().ok_or("备份路径无父目录")?)
            .map_err(|e| e.to_string())?;
        let mut source = archive.by_name(name).map_err(|e| e.to_string())?;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|e| e.to_string())?;
        let actual = transfer(&mut source, &mut file, expected.size)?;
        if actual.size != expected.size || actual.sha256 != expected.sha256 {
            return Err(format!("恢复时校验失败：{name}"));
        }
    }
    // Use the same read-only version gate as open_project, before publishing
    // the restored directory. Opening the project here would mutate the index.
    storage::errors::check_compatibility(stage).map_err(|e| e.to_string())?;
    let db = Connection::open_with_flags(
        stage.join(".novelforge/database.sqlite"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .map_err(|e| e.to_string())?;
    let check: String = db
        .query_row("PRAGMA quick_check", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if check != "ok" {
        return Err("备份数据库校验失败".into());
    }
    validate_references(stage, &db)?;
    drop(db);
    Ok(())
}
fn verify_project<R: Read + Seek>(archive: &mut ZipArchive<R>) -> Result<Manifest, String> {
    let value = manifest(archive)?;
    let stage = std::env::temp_dir().join(format!("novelforge-verify-{}", storage::new_id()));
    fs::create_dir(&stage).map_err(|e| e.to_string())?;
    let result = extract_and_validate(archive, &value, &stage);
    let cleanup = fs::remove_dir_all(&stage).map_err(|e| format!("清理备份验证目录失败：{e}"));
    result?;
    cleanup?;
    Ok(value)
}
fn open_archive(file: fs::File) -> Result<ZipArchive<fs::File>, String> {
    ZipArchive::new(file).map_err(|e| format!("备份包损坏或格式无效：{e}"))
}
pub(super) fn validate_file(file: fs::File, path: String) -> Result<BackupReport, String> {
    let value = verify_project(&mut open_archive(file)?)?;
    Ok(BackupReport {
        path,
        file_count: value.files.len(),
        total_bytes: value.files.values().map(|e| e.size).sum(),
    })
}
pub(crate) fn create(path: String, directory: String) -> Result<BackupReport, String> {
    let (root, connection) = project_connection(&path)?;
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    let parent = PathBuf::from(directory)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    if !parent.is_dir() || parent.starts_with(&root) {
        return Err("请选择项目文件夹以外的备份目录".into());
    }
    let id = storage::new_id();
    let output = parent.join(format!(
        "NovelForge-{}-{id}.nfbackup",
        Utc::now().format("%Y%m%d-%H%M%S")
    ));
    let snapshot = parent.join(format!(".novelforge-db-{id}.tmp"));
    create_at(&root, &connection, &output, &snapshot)
}
fn create_at(
    root: &Path,
    connection: &Connection,
    output: &Path,
    snapshot: &Path,
) -> Result<BackupReport, String> {
    validate_references(root, connection)?;
    let version: i64 = connection
        .query_row("PRAGMA data_version", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let mut before = BTreeMap::new();
    list(root, root, Some(&mut before), None)?;
    // VACUUM INTO accepts an empty file. Reserve it first so even a failed
    // operation only cleans up files created by this invocation.
    fs::File::create_new(snapshot).map_err(|e| format!("无法创建数据库快照：{e}"))?;
    let mut created_output = false;
    let result = (|| {
        connection
            .execute(
                "VACUUM INTO ?1",
                params![snapshot.to_string_lossy().as_ref()],
            )
            .map_err(|e| format!("数据库快照失败：{e}"))?;
        let archive = fs::File::create_new(output).map_err(|e| format!("无法创建备份包：{e}"))?;
        created_output = true;
        let mut writer = ZipWriter::new(archive);
        let mut files = BTreeMap::new();
        let mut total = 0;
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for name in before
            .keys()
            .map(String::as_str)
            .chain(std::iter::once(".novelforge/database.sqlite"))
        {
            if !safe_name(name) || name == MANIFEST {
                return Err(format!("项目中存在不支持的备份路径：{name}"));
            }
            let source = if name == ".novelforge/database.sqlite" {
                snapshot.to_owned()
            } else {
                storage::safe_relative(root, name)?
            };
            writer
                .start_file(name, options)
                .map_err(|e| e.to_string())?;
            let entry = transfer(
                &mut fs::File::open(source).map_err(|e| e.to_string())?,
                &mut writer,
                MAX_BYTES - total,
            )?;
            total += entry.size;
            files.insert(name.into(), entry);
        }
        let mut after = BTreeMap::new();
        let mut directories = Vec::new();
        list(root, root, Some(&mut after), Some(&mut directories))?;
        let after_version: i64 = connection
            .query_row("PRAGMA data_version", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if before != after || version != after_version {
            return Err("备份期间项目发生变化，请稍后重试以获得一致副本".into());
        }
        let value = Manifest {
            format: 1,
            created_at: storage::now(),
            files,
            directories,
        };
        writer
            .start_file(MANIFEST, options)
            .map_err(|e| e.to_string())?;
        writer
            .write_all(&serde_json::to_vec(&value).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        writer
            .finish()
            .map_err(|e| e.to_string())?
            .sync_all()
            .map_err(|e| e.to_string())?;
        validate_file(
            fs::File::open(output).map_err(|e| e.to_string())?,
            output.to_string_lossy().into_owned(),
        )
    })();
    let _ = fs::remove_file(snapshot);
    if created_output && result.is_err() {
        let _ = fs::remove_file(output);
    }
    result
}
#[tauri::command]
pub async fn backup_project(path: String, directory: String) -> Result<BackupReport, String> {
    tauri::async_runtime::spawn_blocking(move || create(path, directory))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn validate_backup(path: String) -> Result<BackupReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate_file(fs::File::open(&path).map_err(|e| e.to_string())?, path)
    })
    .await
    .map_err(|e| e.to_string())?
}
fn restore(path: String, directory: String) -> Result<BackupReport, String> {
    let parent = PathBuf::from(directory)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let id = storage::new_id();
    let stage = parent.join(format!(".novelforge-restore-{id}"));
    let output = parent.join(format!(
        "NovelForge-restored-{}-{id}",
        Utc::now().format("%Y%m%d")
    ));
    restore_to(&path, &stage, &output)
}
fn restore_to(path: &str, stage: &Path, output: &Path) -> Result<BackupReport, String> {
    let mut archive = open_archive(fs::File::open(path).map_err(|e| e.to_string())?)?;
    let value = manifest(&mut archive)?;
    fs::create_dir(stage).map_err(|e| e.to_string())?;
    let result = (|| {
        extract_and_validate(&mut archive, &value, stage)?;
        if output
            .try_exists()
            .map_err(|e| format!("无法检查恢复目标：{e}"))?
        {
            return Err("恢复目标已存在，请重新选择保存位置".into());
        }
        fs::rename(stage, output).map_err(|e| format!("无法完成项目恢复：{e}"))?;
        Ok(BackupReport {
            path: output.to_string_lossy().into_owned(),
            file_count: value.files.len(),
            total_bytes: value.files.values().map(|e| e.size).sum(),
        })
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(stage);
    }
    result
}
#[tauri::command]
pub async fn restore_backup(path: String, directory: String) -> Result<BackupReport, String> {
    tauri::async_runtime::spawn_blocking(move || restore(path, directory))
        .await
        .map_err(|e| e.to_string())?
}
#[cfg(test)]
mod tests {
    use super::*;
    use tauri::async_runtime::block_on;

    pub(super) fn snapshot(root: &Path) -> BTreeMap<PathBuf, Option<Vec<u8>>> {
        let mut entries = BTreeMap::new();
        for item in fs::read_dir(root).unwrap() {
            let path = item.unwrap().path();
            if path.is_dir() {
                entries.extend(snapshot(&path));
                entries.insert(path, None);
            } else {
                entries.insert(path.clone(), Some(fs::read(path).unwrap()));
            }
        }
        entries
    }

    #[test]
    fn valid_hashes_cannot_make_a_newer_project_openable() {
        let root = std::env::temp_dir().join(format!("nf-versions-{}", storage::new_id()));
        let project = root.join("project");
        let mut data = create_project(ProjectInput {
            path: project.to_string_lossy().into(),
            title: "版本检查".into(),
            author: "".into(),
            genre: "".into(),
            description: "".into(),
            target_words: 1,
        })
        .unwrap();
        let chapter = data.nodes.iter().find(|n| n.kind == "chapter").unwrap();
        let database = ".novelforge/database.sqlite";
        let target = root.join("restore");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("keep.txt"), b"keep").unwrap();
        let existing = snapshot(&target);
        for (format, schema, code) in [(999, 1, "PROJECT_FORMAT:"), (1, 999, "SCHEMA_VERSION:")] {
            data.project.format_version = format;
            let db = Connection::open(project.join(database)).unwrap();
            db.pragma_update(None, "user_version", schema).unwrap();
            drop(db);
            let package = root.join(format!("future-{format}-{schema}.nfbackup"));
            let mut writer = ZipWriter::new(fs::File::create_new(&package).unwrap());
            let mut files = BTreeMap::new();
            for (name, bytes) in [
                ("project.json", serde_json::to_vec(&data.project).unwrap()),
                (database, fs::read(project.join(database)).unwrap()),
                (
                    chapter.file_path.as_str(),
                    fs::read(project.join(&chapter.file_path)).unwrap(),
                ),
            ] {
                writer
                    .start_file(name, SimpleFileOptions::default())
                    .unwrap();
                let item = transfer(&mut bytes.as_slice(), &mut writer, MAX_BYTES).unwrap();
                files.insert(name.to_owned(), item);
            }
            writer
                .start_file(MANIFEST, SimpleFileOptions::default())
                .unwrap();
            serde_json::to_writer(
                &mut writer,
                &Manifest {
                    format: 1,
                    created_at: storage::now(),
                    files,
                    directories: vec![],
                },
            )
            .unwrap();
            writer.finish().unwrap();
            let path = package.to_string_lossy().into_owned();
            for error in [
                block_on(validate_backup(path.clone())).err().unwrap(),
                block_on(restore_backup(path, target.to_string_lossy().into()))
                    .err()
                    .unwrap(),
            ] {
                assert!(error.starts_with(code), "{error}");
            }
            assert_eq!(snapshot(&target), existing);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_creation_keeps_other_writers_files() {
        let root = std::env::temp_dir().join(format!("nf-collision-{}", storage::new_id()));
        let project = root.join("project");
        let path = project.to_string_lossy().into_owned();
        create_project(ProjectInput {
            path: path.clone(),
            title: "备份目标冲突".into(),
            author: "".into(),
            genre: "".into(),
            description: "".into(),
            target_words: 1,
        })
        .unwrap();
        let (project, db) = project_connection(&path).unwrap();
        let output = root.join("occupied.nfbackup");
        let temp = root.join(".novelforge-db-occupied.tmp");
        for occupied in [&output, &temp] {
            fs::write(occupied, b"other writer").unwrap();
            assert!(create_at(&project, &db, &output, &temp).is_err());
            assert!(
                occupied.is_file(),
                "collision removed {}",
                occupied.display()
            );
            assert_eq!(fs::read(occupied).unwrap(), b"other writer");
            assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
            fs::remove_file(occupied).unwrap();
        }
        drop(db);
        guard::release_project(path).unwrap();
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn backup_commands_restore_saved_content_and_leave_failed_targets_intact() {
        let root = std::env::temp_dir().join(format!("nf-roundtrip-{}", storage::new_id()));
        let project = root.join("project");
        let path = project.to_string_lossy().into_owned();
        let target = root.join("restore");
        fs::create_dir_all(&target).unwrap();
        let data = create_project(ProjectInput {
            path: path.clone(),
            title: "合成项目".into(),
            author: "测试".into(),
            genre: "".into(),
            description: "".into(),
            target_words: 1000,
        })
        .unwrap();
        let chapter = data
            .nodes
            .iter()
            .find(|node| node.kind == "chapter")
            .unwrap();
        let body = "第一章\n\n合成正文，保留换行。\n";
        guard::save_document_checked(
            SaveDocumentInput {
                project_path: path.clone(),
                node_id: chapter.id.clone(),
                content: body.into(),
                reason: "备份前保存".into(),
            },
            project::STARTER_BODY.into(),
        )
        .unwrap();
        upsert_entity(EntityInput {
            project_path: path.clone(),
            id: None,
            kind: "world".into(),
            title: "群岛".into(),
            content: serde_json::json!({"summary": "北岛终年有雾", "notes":"灯塔"}),
            tags: vec!["海域".into()],
        })
        .unwrap();
        let source = root.join("海图.bin");
        let bytes = [0, 255, 13, 10, 128, 0, 42];
        fs::write(&source, bytes).unwrap();
        let expected = import_attachment(crate::models::AttachmentInput {
            project_path: path.clone(),
            source_path: source.to_string_lossy().into(),
            description: "航线原图".into(),
        })
        .unwrap();
        guard::release_project(path.clone()).unwrap();
        let before = snapshot(&project);
        let backup = block_on(backup_project(path.clone(), root.to_string_lossy().into())).unwrap();
        guard::release_project(path).unwrap();
        let report = block_on(validate_backup(backup.path.clone())).unwrap();
        assert_eq!(report.file_count, backup.file_count);
        assert_eq!(report.total_bytes, backup.total_bytes);
        let intact = fs::read(&backup.path).unwrap();
        let truncated = root.join("truncated.nfbackup");
        fs::write(&truncated, &intact[..intact.len() / 2]).unwrap();
        let damaged = truncated.to_string_lossy().into_owned();
        fs::write(target.join("keep.txt"), b"existing content").unwrap();
        let existing = snapshot(&target);
        for error in [
            block_on(validate_backup(damaged.clone())).err().unwrap(),
            block_on(restore_backup(damaged, target.to_string_lossy().into()))
                .err()
                .unwrap(),
        ] {
            assert!(error.contains("备份包损坏或格式无效"), "{error}");
            eprintln!("{error}");
        }
        assert_eq!(snapshot(&target), existing);
        assert!(snapshot(&project) == before);

        // The picker selects a parent. Force a collision at the actual generated child.
        let stage = root.join("staging");
        let error = restore_to(&backup.path, &stage, &target).err().unwrap();
        assert!(error.contains("恢复目标已存在"), "{error}");
        eprintln!("{error}");
        assert!(!stage.exists());
        assert_eq!(snapshot(&target), existing);
        assert!(snapshot(&project) == before);

        let empty = root.join("empty");
        fs::create_dir(&empty).unwrap();
        // The output itself must be new, even if an existing directory is empty.
        let error = restore_to(&backup.path, &stage, &empty).err().unwrap();
        assert!(error.contains("恢复目标已存在"), "{error}");
        assert!(!stage.exists());
        assert!(snapshot(&empty).is_empty());
        for parent in [&empty, &target] {
            let restored = block_on(restore_backup(
                backup.path.clone(),
                parent.to_string_lossy().into(),
            ))
            .unwrap();
            let output = Path::new(&restored.path);
            assert_eq!(output.parent().unwrap(), parent.canonicalize().unwrap());
            assert!(output
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("NovelForge-restored-"));
            assert_eq!(
                fs::read(target.join("keep.txt")).unwrap(),
                b"existing content"
            );
            assert_eq!(restored.file_count, report.file_count);
            assert_eq!(restored.total_bytes, report.total_bytes);
            for entry in &expected.entities {
                assert_eq!(
                    fs::read(output.join(&entry.file_path)).unwrap(),
                    fs::read(project.join(&entry.file_path)).unwrap()
                );
                if entry.kind == "attachment" {
                    assert_eq!(fs::read(output.join(&entry.file_path)).unwrap(), bytes);
                    let mirror =
                        format!("{}{}", entry.file_path, entities::ATTACHMENT_MIRROR_SUFFIX);
                    assert_eq!(
                        fs::read(output.join(&mirror)).unwrap(),
                        fs::read(project.join(mirror)).unwrap()
                    );
                }
            }
            let actual = open_project(restored.path.clone()).unwrap();
            assert_eq!(actual.project.id, data.project.id);
            assert_eq!(actual.entities.len(), 2);
            assert_eq!(
                serde_json::to_value(&actual.entities).unwrap(),
                serde_json::to_value(&expected.entities).unwrap()
            );
            let action = crate::models::NodeActionInput {
                project_path: restored.path.clone(),
                node_id: chapter.id.clone(),
            };
            assert_eq!(get_document(action.clone()).unwrap().content, body);
            assert!(!list_history(action).unwrap().is_empty());
            eprintln!(
                "reopened={} chapter, history, world and attachment matched",
                restored.path
            );
            guard::release_project(restored.path).unwrap();
            assert!(snapshot(&project) == before);
            assert_eq!(fs::read(&backup.path).unwrap(), intact);
        }
        assert_eq!(fs::read_dir(&empty).unwrap().count(), 1);
        assert_eq!(fs::read_dir(&target).unwrap().count(), 2);
        if std::env::var_os("NOVELFORGE_KEEP_FIXTURES").is_some() {
            eprintln!(
                "fixture={} files={} bytes={}",
                root.display(),
                report.file_count,
                report.total_bytes
            );
        } else {
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn backup_rejects_missing_history_and_deleted_descendants() {
        for delete_chapter_first in [false, true] {
            let parent =
                std::env::temp_dir().join(format!("novelforge-backup-refs-{}", storage::new_id()));
            let project = parent.join("project");
            fs::create_dir_all(&project).unwrap();
            let project_path = project.to_string_lossy().into_owned();
            let data = create_project(ProjectInput {
                path: project_path.clone(),
                title: "备份引用".into(),
                author: "".into(),
                genre: "".into(),
                description: "".into(),
                target_words: 1000,
            })
            .unwrap();
            let chapter = data
                .nodes
                .iter()
                .find(|node| node.kind == "chapter")
                .unwrap()
                .clone();
            let volume = data
                .nodes
                .iter()
                .find(|node| node.id == chapter.parent_id.clone().unwrap())
                .unwrap()
                .clone();
            let data = create_node(NodeInput {
                project_path: project_path.clone(),
                kind: "section".into(),
                title: "小节".into(),
                parent_id: Some(chapter.id.clone()),
            })
            .unwrap();
            let section = data
                .nodes
                .iter()
                .find(|node| node.kind == "section")
                .unwrap()
                .clone();
            save_document(SaveDocumentInput {
                project_path: project_path.clone(),
                node_id: chapter.id.clone(),
                content: "历史正文".into(),
                reason: "备份测试".into(),
            })
            .unwrap();
            let (_, db) = project_connection(&project_path).unwrap();
            let history: String = db
                .query_row("SELECT file_path FROM revisions LIMIT 1", [], |row| {
                    row.get(0)
                })
                .unwrap();
            let history_path = project.join(&history);
            let bytes = fs::read(&history_path).unwrap();
            fs::remove_file(&history_path).unwrap();
            assert!(
                create(project_path.clone(), parent.to_string_lossy().into_owned())
                    .err()
                    .unwrap()
                    .contains("备份缺失历史版本")
            );
            fs::write(&history_path, bytes).unwrap();
            drop(db);
            if delete_chapter_first {
                delete_node(crate::models::NodeActionInput {
                    project_path: project_path.clone(),
                    node_id: chapter.id.clone(),
                })
                .unwrap();
            }
            delete_node(crate::models::NodeActionInput {
                project_path: project_path.clone(),
                node_id: volume.id.clone(),
            })
            .unwrap();
            let (_, db) = project_connection(&project_path).unwrap();
            validate_references(&project, &db).unwrap();
            let items = storage::trash_items(&db).unwrap();
            let batch = if delete_chapter_first {
                &chapter
            } else {
                &volume
            };
            let item = items.iter().find(|item| item.ref_id == batch.id).unwrap();
            let trash_path = storage::safe_trash_path(&project, &item.trash_path).unwrap();
            let section_path = if delete_chapter_first {
                trash_path
                    .with_extension("")
                    .join(Path::new(&section.file_path).file_name().unwrap())
            } else {
                trash_path.join(
                    Path::new(&section.file_path)
                        .strip_prefix(&volume.file_path)
                        .unwrap(),
                )
            };
            let backup =
                create(project_path.clone(), parent.to_string_lossy().into_owned()).unwrap();
            let restored =
                restore(backup.path.clone(), parent.to_string_lossy().into_owned()).unwrap();
            guard::release_project(restored.path).unwrap();
            // A self-consistent archive still fails if it omits a referenced deleted section.
            let relative = section_path
                .strip_prefix(fs::canonicalize(&project).unwrap())
                .unwrap()
                .to_string_lossy()
                .replace('\\', "/");
            let mut source = ZipArchive::new(fs::File::open(&backup.path).unwrap()).unwrap();
            let mut value = manifest(&mut source).unwrap();
            assert!(value.files.remove(&relative).is_some());
            let invalid = parent.join("missing-section.nfbackup");
            let mut writer = ZipWriter::new(fs::File::create(&invalid).unwrap());
            for name in value.files.keys() {
                writer
                    .start_file(name, SimpleFileOptions::default())
                    .unwrap();
                std::io::copy(&mut source.by_name(name).unwrap(), &mut writer).unwrap();
            }
            writer
                .start_file(MANIFEST, SimpleFileOptions::default())
                .unwrap();
            serde_json::to_writer(&mut writer, &value).unwrap();
            writer.finish().unwrap();
            let mut archive = ZipArchive::new(fs::File::open(&invalid).unwrap()).unwrap();
            assert!(verify_project(&mut archive)
                .err()
                .unwrap()
                .contains("备份缺失回收站正文"));
            assert!(restore(
                invalid.to_string_lossy().into_owned(),
                parent.to_string_lossy().into_owned()
            )
            .err()
            .unwrap()
            .contains("备份缺失回收站正文"));
            drop(archive);
            drop(source);
            fs::remove_file(&section_path).unwrap();
            assert!(
                create(project_path.clone(), parent.to_string_lossy().into_owned())
                    .err()
                    .unwrap()
                    .contains("备份缺失回收站正文")
            );
            fs::create_dir(&section_path).unwrap();
            assert!(validate_references(&project, &db)
                .err()
                .unwrap()
                .contains("备份缺失回收站正文"));
            drop(db);
            guard::release_project(project_path).unwrap();
            fs::remove_dir_all(parent).unwrap();
        }
    }

    #[test]
    fn roundtrip_preserves_database_history_and_binary_attachments() {
        let parent =
            std::env::temp_dir().join(format!("novelforge-backup-test-{}", storage::new_id()));
        fs::create_dir(&parent).unwrap();
        let project = parent.join("project");
        fs::create_dir(&project).unwrap();
        let data = create_project(ProjectInput {
            path: project.to_string_lossy().into_owned(),
            title: "完整备份".into(),
            author: "".into(),
            genre: "".into(),
            description: "".into(),
            target_words: 1000,
        })
        .unwrap();
        let chapter = data.nodes.iter().find(|n| n.kind == "chapter").unwrap();
        save_document(SaveDocumentInput {
            project_path: project.to_string_lossy().into_owned(),
            node_id: chapter.id.clone(),
            content: "已保存正文".into(),
            reason: "备份前历史".into(),
        })
        .unwrap();
        fs::write(project.join("attachments/test.bin"), [0, 255, 1, 128]).unwrap();
        fs::create_dir(project.join("attachments/empty-folder")).unwrap();
        let cache = ".novelforge/cache/nested";
        fs::create_dir(project.join(cache)).unwrap();
        fs::write(project.join(cache).join("excluded.bin"), b"cache").unwrap();
        let backup = create(
            project.to_string_lossy().into_owned(),
            parent.to_string_lossy().into_owned(),
        )
        .unwrap();
        let restored = restore(backup.path.clone(), parent.to_string_lossy().into_owned()).unwrap();
        let restored = PathBuf::from(restored.path);
        assert!(restored.join("attachments/empty-folder").is_dir());
        assert!(restored.join(cache).is_dir());
        assert_eq!(fs::read_dir(restored.join(cache)).unwrap().count(), 0);
        assert_eq!(
            fs::read(restored.join("attachments/test.bin")).unwrap(),
            [0, 255, 1, 128]
        );
        let restored_data = open_project(restored.to_string_lossy().into_owned()).unwrap();
        assert_eq!(restored_data.project.id, data.project.id);
        assert!(get_document(crate::models::NodeActionInput {
            project_path: restored.to_string_lossy().into_owned(),
            node_id: chapter.id.clone()
        })
        .unwrap()
        .content
        .contains("已保存正文"));
        assert!(!list_history(crate::models::NodeActionInput {
            project_path: restored.to_string_lossy().into_owned(),
            node_id: chapter.id.clone()
        })
        .unwrap()
        .is_empty());
        // Rebuild a self-consistent ZIP/manifest that omits a referenced chapter.
        // Hash-only validation used to accept this, while restore rejected it.
        let mut source = ZipArchive::new(fs::File::open(&backup.path).unwrap()).unwrap();
        let mut value = manifest(&mut source).unwrap();
        value.files.remove(&chapter.file_path);
        let invalid = parent.join("missing-chapter.nfbackup");
        let mut writer = ZipWriter::new(fs::File::create(&invalid).unwrap());
        for name in value.files.keys() {
            writer
                .start_file(name, SimpleFileOptions::default())
                .unwrap();
            std::io::copy(&mut source.by_name(name).unwrap(), &mut writer).unwrap();
        }
        writer
            .start_file(MANIFEST, SimpleFileOptions::default())
            .unwrap();
        serde_json::to_writer(&mut writer, &value).unwrap();
        writer.finish().unwrap();
        let mut archive = ZipArchive::new(fs::File::open(&invalid).unwrap()).unwrap();
        verify(&mut archive, &value).unwrap();
        assert!(verify_project(&mut archive)
            .unwrap_err()
            .contains("备份缺失正文"));
        assert!(restore(
            invalid.to_string_lossy().into_owned(),
            parent.to_string_lossy().into_owned()
        )
        .err()
        .unwrap()
        .contains("备份缺失正文"));
        drop(archive);
        drop(source);
        fs::remove_file(project.join(&chapter.file_path)).unwrap();
        let failed = create(
            project.to_string_lossy().into_owned(),
            parent.to_string_lossy().into_owned(),
        );
        assert!(failed.err().unwrap().contains("备份缺失正文"));
        guard::release_project(project.to_string_lossy().into_owned()).unwrap();
        guard::release_project(restored.to_string_lossy().into_owned()).unwrap();
        fs::remove_dir_all(parent).unwrap();
    }
    #[test]
    fn detects_modified_payload_even_when_zip_crc_is_valid() {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let mut files = BTreeMap::new();
        for name in ["project.json", ".novelforge/database.sqlite"] {
            writer
                .start_file(name, SimpleFileOptions::default())
                .unwrap();
            writer.write_all(b"tampered").unwrap();
            files.insert(
                name.into(),
                Entry {
                    size: 8,
                    sha256: format!("{:x}", Sha256::digest(b"original")),
                },
            );
        }
        writer
            .start_file(MANIFEST, SimpleFileOptions::default())
            .unwrap();
        serde_json::to_writer(
            &mut writer,
            &Manifest {
                format: 1,
                created_at: storage::now(),
                files,
                directories: vec![".novelforge".into()],
            },
        )
        .unwrap();
        let mut archive = ZipArchive::new(writer.finish().unwrap()).unwrap();
        let value = manifest(&mut archive).unwrap();
        assert!(verify(&mut archive, &value)
            .unwrap_err()
            .contains("校验失败"));
    }
    #[test]
    fn rejects_traversal_and_windows_aliases() {
        for name in [
            "../escape",
            "/absolute",
            "C:/path",
            "a\\b",
            "a/../b",
            "a//b",
            "CON.txt",
            "file.",
            "file ",
        ] {
            assert!(!safe_name(name), "{name}");
        }
        assert!(safe_name(".novelforge/history/章节.md"));
    }
}
