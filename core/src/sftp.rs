//! SFTP: remote file browsing, transfers and text editing.
//!
//! An SFTP session is a [`crate::session`] of kind `sftp`: it connects and
//! authenticates exactly like a terminal, then opens the `sftp` subsystem
//! instead of a shell. This module is what runs on top of that channel.
//! The protocol with the UI is in `docs/ipc.md`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use russh_sftp::client::error::Error as SftpError;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileType, OpenFlags, StatusCode};
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::error::{CoreError, Result};
use crate::i18n::tr;
use crate::session::{Emit, SessionEvent};
use crate::trf;

/// Largest file the text editor opens.
pub const MAX_TEXT_BYTES: u64 = 2 * 1024 * 1024;
const CONCURRENT_TRANSFERS: usize = 2;
const CHUNK: usize = 256 * 1024;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(150);
/// Guards against directory loops (symlinks) and absurd trees.
const MAX_DEPTH: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    File,
    Dir,
    Symlink,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub kind: EntryKind,
    pub size: u64,
    /// Unix seconds.
    pub modified: Option<u64>,
    /// Unix mode bits (permission part only).
    pub permissions: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Listing {
    /// Canonical path of the listed directory.
    pub path: String,
    pub entries: Vec<FileEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TextFile {
    pub content: String,
    pub size: u64,
    pub modified: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Direction {
    Upload,
    Download,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferState {
    Queued,
    Running,
    Done,
    Error,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Transfer {
    pub id: Uuid,
    pub direction: Direction,
    pub name: String,
    pub local_path: String,
    pub remote_path: String,
    pub state: TransferState,
    pub transferred: u64,
    pub total: u64,
    pub error: Option<String>,
}

/// The SFTP side of one session.
pub struct Sftp {
    session: SftpSession,
    emit: Emit,
    /// Cancellation flags of the transfers that have not finished.
    transfers: Mutex<HashMap<Uuid, Arc<AtomicBool>>>,
    permits: Arc<Semaphore>,
}

impl Sftp {
    pub(crate) fn new(session: SftpSession, emit: Emit) -> Arc<Self> {
        Arc::new(Self {
            session,
            emit,
            transfers: Mutex::new(HashMap::new()),
            permits: Arc::new(Semaphore::new(CONCURRENT_TRANSFERS)),
        })
    }

    /// The directory a new browser starts in.
    pub async fn home(&self) -> String {
        match self.session.canonicalize(".").await {
            Ok(path) => path.to_string(),
            Err(_) => "/".to_string(),
        }
    }

    pub async fn list(&self, path: &str) -> Result<Listing> {
        let path = self
            .session
            .canonicalize(path)
            .await
            .map_err(|e| failure(e, path))?
            .to_string();
        let dir = self
            .session
            .read_dir(path.as_str())
            .await
            .map_err(|e| failure(e, &path))?;

        let mut entries = Vec::new();
        for entry in dir {
            let name = entry.file_name().to_string();
            let full = join(&path, &name);
            let mut meta = entry.metadata();
            let mut kind = kind_of(meta.file_type());
            if kind == EntryKind::Symlink {
                // Show a link as what it points to, so that a linked folder
                // can be entered; a broken link stays a link.
                if let Ok(target) = self.session.metadata(full.as_str()).await {
                    kind = kind_of(target.file_type());
                    meta = target;
                }
            }
            entries.push(FileEntry {
                name,
                path: full,
                kind,
                size: meta.size.unwrap_or(0),
                modified: meta.mtime.map(u64::from),
                permissions: meta.permissions.map(|mode| mode & 0o7777),
            });
        }
        entries.sort_by(|a, b| {
            (a.kind != EntryKind::Dir, a.name.to_lowercase())
                .cmp(&(b.kind != EntryKind::Dir, b.name.to_lowercase()))
        });
        Ok(Listing { path, entries })
    }

    pub async fn mkdir(&self, path: &str) -> Result<()> {
        self.session
            .create_dir(path)
            .await
            .map_err(|e| failure(e, path))
    }

    pub async fn rename(&self, from: &str, to: &str) -> Result<()> {
        if self.session.try_exists(to).await.unwrap_or(false) {
            return Err(CoreError::Sftp(trf!(
                "Ya existe «{to}»",
                "\"{to}\" already exists"
            )));
        }
        self.session
            .rename(from, to)
            .await
            .map_err(|e| failure(e, from))
    }

    /// Deletes a file, or a directory with everything inside it.
    pub async fn delete(&self, path: &str) -> Result<()> {
        self.delete_at(path.to_string(), 0).await
    }

    fn delete_at(
        &self,
        path: String,
        depth: usize,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<()>> + Send + '_>> {
        Box::pin(async move {
            if depth > MAX_DEPTH {
                return Err(CoreError::Sftp(
                    tr(
                        "La carpeta es demasiado profunda",
                        "The folder is nested too deeply",
                    )
                    .to_string(),
                ));
            }
            // Not following links: deleting a link must not delete its target.
            let meta = self
                .session
                .symlink_metadata(path.as_str())
                .await
                .map_err(|e| failure(e, &path))?;
            if !meta.file_type().is_dir() {
                return self
                    .session
                    .remove_file(path.as_str())
                    .await
                    .map_err(|e| failure(e, &path));
            }
            let children = self
                .session
                .read_dir(path.as_str())
                .await
                .map_err(|e| failure(e, &path))?;
            for child in children {
                let name = child.file_name().to_string();
                self.delete_at(join(&path, &name), depth + 1).await?;
            }
            self.session
                .remove_dir(path.as_str())
                .await
                .map_err(|e| failure(e, &path))
        })
    }

    pub async fn read_text(&self, path: &str) -> Result<TextFile> {
        let meta = self
            .session
            .metadata(path)
            .await
            .map_err(|e| failure(e, path))?;
        if meta.file_type().is_dir() {
            return Err(CoreError::Sftp(
                tr(
                    "Es una carpeta, no un archivo",
                    "It is a folder, not a file",
                )
                .to_string(),
            ));
        }
        let size = meta.size.unwrap_or(0);
        if size > MAX_TEXT_BYTES {
            return Err(CoreError::Sftp(trf!(
                "El archivo es demasiado grande para el editor ({} MiB como máximo)",
                "The file is too large for the editor ({} MiB at most)",
                MAX_TEXT_BYTES / (1024 * 1024)
            )));
        }
        // Read through a bounded reader: the size above is only what the
        // server claimed.
        let file = self
            .session
            .open(path)
            .await
            .map_err(|e| failure(e, path))?;
        let mut bytes = Vec::new();
        file.take(MAX_TEXT_BYTES + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|e| {
                CoreError::Sftp(trf!(
                    "No se pudo leer el archivo: {e}",
                    "Could not read the file: {e}"
                ))
            })?;
        if bytes.len() as u64 > MAX_TEXT_BYTES {
            return Err(CoreError::Sftp(
                tr(
                    "El archivo es demasiado grande para el editor",
                    "The file is too large for the editor",
                )
                .to_string(),
            ));
        }
        let content = String::from_utf8(bytes).map_err(|_| {
            CoreError::Sftp(
                tr(
                    "El archivo no es texto (UTF-8): no se puede editar",
                    "The file is not text (UTF-8): it cannot be edited",
                )
                .to_string(),
            )
        })?;
        Ok(TextFile {
            content,
            size,
            modified: meta.mtime.map(u64::from),
        })
    }

    /// Creates or overwrites a text file. An existing file keeps its
    /// permissions and owner, because it is rewritten in place.
    pub async fn write_text(&self, path: &str, content: &str) -> Result<()> {
        let mut file = self
            .session
            .open_with_flags(
                path,
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE,
            )
            .await
            .map_err(|e| failure(e, path))?;
        let io = |e: std::io::Error| {
            CoreError::Sftp(trf!(
                "No se pudo guardar el archivo: {e}",
                "Could not save the file: {e}"
            ))
        };
        file.write_all(content.as_bytes()).await.map_err(io)?;
        file.shutdown().await.map_err(io)
    }

    // ----- transfers -----------------------------------------------------

    /// Queues one upload per local path into `remote_dir`.
    pub fn upload(self: &Arc<Self>, local_paths: Vec<PathBuf>, remote_dir: &str) -> Vec<Uuid> {
        local_paths
            .into_iter()
            .filter_map(|local| {
                let name = local.file_name()?.to_string_lossy().into_owned();
                let remote = join(remote_dir, &name);
                Some(self.start(
                    Transfer {
                        id: Uuid::now_v7(),
                        direction: Direction::Upload,
                        name,
                        local_path: local.to_string_lossy().into_owned(),
                        remote_path: remote.clone(),
                        state: TransferState::Queued,
                        transferred: 0,
                        total: 0,
                        error: None,
                    },
                    Job::Upload { local, remote },
                ))
            })
            .collect()
    }

    /// Queues one download per remote path into `local_dir`. Existing local
    /// files are never overwritten: a numbered name is used instead.
    pub fn download(self: &Arc<Self>, remote_paths: Vec<String>, local_dir: &Path) -> Vec<Uuid> {
        remote_paths
            .into_iter()
            .filter_map(|remote| {
                let name = remote.trim_end_matches('/').rsplit('/').next()?.to_string();
                if !safe_name(&name) {
                    return None;
                }
                Some(self.start(
                    Transfer {
                        id: Uuid::now_v7(),
                        direction: Direction::Download,
                        name: name.clone(),
                        local_path: local_dir.join(&name).to_string_lossy().into_owned(),
                        remote_path: remote.clone(),
                        state: TransferState::Queued,
                        transferred: 0,
                        total: 0,
                        error: None,
                    },
                    Job::Download {
                        remote,
                        local_dir: local_dir.to_path_buf(),
                        name,
                    },
                ))
            })
            .collect()
    }

    pub fn cancel(&self, transfer_id: Uuid) {
        if let Some(flag) = lock(&self.transfers).get(&transfer_id) {
            flag.store(true, Ordering::SeqCst);
        }
    }

    /// Cancels everything; called when the session ends.
    pub(crate) fn shutdown(&self) {
        for flag in lock(&self.transfers).values() {
            flag.store(true, Ordering::SeqCst);
        }
    }

    fn start(self: &Arc<Self>, transfer: Transfer, job: Job) -> Uuid {
        let id = transfer.id;
        let cancelled = Arc::new(AtomicBool::new(false));
        lock(&self.transfers).insert(id, cancelled.clone());
        let mut progress = Progress {
            transfer,
            cancelled,
            emit: self.emit.clone(),
            last: Instant::now(),
        };
        progress.publish();

        let sftp = self.clone();
        tokio::spawn(async move {
            let outcome = async {
                let _permit = sftp
                    .permits
                    .acquire()
                    .await
                    .map_err(|_| CoreError::Cancelled)?;
                progress.check()?;
                progress.transfer.state = TransferState::Running;
                progress.publish();
                match job {
                    Job::Upload { local, remote } => {
                        sftp.upload_tree(&local, &remote, &mut progress).await
                    }
                    Job::Download {
                        remote,
                        local_dir,
                        name,
                    } => {
                        sftp.download_tree(&remote, &local_dir, &name, &mut progress)
                            .await
                    }
                }
            }
            .await;
            lock(&sftp.transfers).remove(&id);
            match outcome {
                Ok(()) => {
                    progress.transfer.state = TransferState::Done;
                    progress.transfer.transferred = progress.transfer.total;
                }
                Err(CoreError::Cancelled) => progress.transfer.state = TransferState::Cancelled,
                Err(e) => {
                    progress.transfer.state = TransferState::Error;
                    progress.transfer.error = Some(e.to_string());
                }
            }
            progress.publish();
        });
        id
    }

    async fn upload_tree(&self, local: &Path, remote: &str, progress: &mut Progress) -> Result<()> {
        let root = local.to_path_buf();
        let plan = tokio::task::spawn_blocking(move || walk_local(&root))
            .await
            .map_err(|_| CoreError::Cancelled)??;
        progress.transfer.total = plan.files.iter().map(|f| f.size).sum();
        progress.publish();

        for dir in &plan.dirs {
            progress.check()?;
            let path = join_rel(remote, dir);
            if self.session.create_dir(path.as_str()).await.is_err() {
                // Fine if it is already there as a directory.
                let exists = self
                    .session
                    .metadata(path.as_str())
                    .await
                    .is_ok_and(|m| m.file_type().is_dir());
                if !exists {
                    return Err(CoreError::Sftp(trf!(
                        "No se pudo crear la carpeta «{path}»",
                        "Could not create the folder \"{path}\""
                    )));
                }
            }
        }
        for file in &plan.files {
            progress.check()?;
            let target = join_rel(remote, &file.relative);
            self.upload_file(&file.path, &target, progress).await?;
        }
        Ok(())
    }

    async fn upload_file(&self, local: &Path, remote: &str, progress: &mut Progress) -> Result<()> {
        let mut source = tokio::fs::File::open(local).await.map_err(|e| {
            CoreError::Sftp(trf!(
                "No se pudo leer «{}»: {e}",
                "Could not read \"{}\": {e}",
                local.display()
            ))
        })?;
        let mut target = self
            .session
            .open_with_flags(
                remote,
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::TRUNCATE,
            )
            .await
            .map_err(|e| failure(e, remote))?;
        let io = |e: std::io::Error| {
            CoreError::Sftp(trf!(
                "Error al subir «{remote}»: {e}",
                "Error uploading \"{remote}\": {e}"
            ))
        };

        let mut buffer = vec![0u8; CHUNK];
        loop {
            progress.check()?;
            let n = source.read(&mut buffer).await.map_err(io)?;
            if n == 0 {
                break;
            }
            target.write_all(&buffer[..n]).await.map_err(io)?;
            progress.add(n as u64);
        }
        // Waits for the server to acknowledge every write.
        target.shutdown().await.map_err(io)
    }

    async fn download_tree(
        &self,
        remote: &str,
        local_dir: &Path,
        name: &str,
        progress: &mut Progress,
    ) -> Result<()> {
        let meta = self
            .session
            .metadata(remote)
            .await
            .map_err(|e| failure(e, remote))?;
        let target = unique_path(local_dir, name);
        progress.transfer.local_path = target.to_string_lossy().into_owned();

        if !meta.file_type().is_dir() {
            progress.transfer.total = meta.size.unwrap_or(0);
            progress.publish();
            return self.download_file(remote, &target, progress).await;
        }

        let mut plan = RemotePlan::default();
        self.walk_remote(remote.to_string(), PathBuf::new(), 0, &mut plan)
            .await?;
        progress.transfer.total = plan.files.iter().map(|f| f.2).sum();
        progress.publish();

        let io = |e: std::io::Error| {
            CoreError::Sftp(trf!(
                "No se pudo crear la carpeta: {e}",
                "Could not create the folder: {e}"
            ))
        };
        tokio::fs::create_dir_all(&target).await.map_err(io)?;
        for dir in &plan.dirs {
            tokio::fs::create_dir_all(target.join(dir))
                .await
                .map_err(io)?;
        }
        for (remote_file, relative, _) in &plan.files {
            progress.check()?;
            self.download_file(remote_file, &target.join(relative), progress)
                .await?;
        }
        Ok(())
    }

    /// Lists a remote tree. Names come from the server, so each one is
    /// checked before it becomes part of a local path.
    fn walk_remote<'a>(
        &'a self,
        remote: String,
        relative: PathBuf,
        depth: usize,
        plan: &'a mut RemotePlan,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
            if depth > MAX_DEPTH {
                return Err(CoreError::Sftp(
                    tr(
                        "La carpeta es demasiado profunda",
                        "The folder is nested too deeply",
                    )
                    .to_string(),
                ));
            }
            let entries = self
                .session
                .read_dir(remote.as_str())
                .await
                .map_err(|e| failure(e, &remote))?;
            for entry in entries {
                let name = entry.file_name().to_string();
                if !safe_name(&name) {
                    continue;
                }
                let meta = entry.metadata();
                let child = join(&remote, &name);
                let child_relative = relative.join(&name);
                match meta.file_type() {
                    FileType::Dir => {
                        plan.dirs.push(child_relative.clone());
                        self.walk_remote(child, child_relative, depth + 1, plan)
                            .await?;
                    }
                    FileType::File => {
                        plan.files
                            .push((child, child_relative, meta.size.unwrap_or(0)));
                    }
                    // Links and devices are not copied.
                    _ => {}
                }
            }
            Ok(())
        })
    }

    async fn download_file(
        &self,
        remote: &str,
        local: &Path,
        progress: &mut Progress,
    ) -> Result<()> {
        let mut source = self
            .session
            .open(remote)
            .await
            .map_err(|e| failure(e, remote))?;
        let io = |e: std::io::Error| {
            CoreError::Sftp(trf!(
                "Error al descargar «{remote}»: {e}",
                "Error downloading \"{remote}\": {e}"
            ))
        };
        let mut target = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(local)
            .await
            .map_err(io)?;

        let mut buffer = vec![0u8; CHUNK];
        let copied: Result<()> = async {
            loop {
                progress.check()?;
                let n = source.read(&mut buffer).await.map_err(io)?;
                if n == 0 {
                    break;
                }
                target.write_all(&buffer[..n]).await.map_err(io)?;
                progress.add(n as u64);
            }
            target.flush().await.map_err(io)
        }
        .await;
        if copied.is_err() {
            // Do not leave half a file behind.
            drop(target);
            let _ = tokio::fs::remove_file(local).await;
        }
        copied
    }
}

enum Job {
    Upload {
        local: PathBuf,
        remote: String,
    },
    Download {
        remote: String,
        local_dir: PathBuf,
        name: String,
    },
}

/// A transfer's live state and how it reaches the UI.
struct Progress {
    transfer: Transfer,
    cancelled: Arc<AtomicBool>,
    emit: Emit,
    last: Instant,
}

impl Progress {
    fn publish(&mut self) {
        self.last = Instant::now();
        (self.emit)(SessionEvent::Transfer {
            transfer: self.transfer.clone(),
        });
    }

    fn add(&mut self, bytes: u64) {
        self.transfer.transferred += bytes;
        if self.last.elapsed() >= PROGRESS_INTERVAL {
            self.publish();
        }
    }

    fn check(&self) -> Result<()> {
        if self.cancelled.load(Ordering::SeqCst) {
            Err(CoreError::Cancelled)
        } else {
            Ok(())
        }
    }
}

struct LocalFile {
    path: PathBuf,
    /// Path below the uploaded root, as components.
    relative: Vec<String>,
    size: u64,
}

#[derive(Default)]
struct LocalPlan {
    /// Directories to create, parents first; the root is the empty path.
    dirs: Vec<Vec<String>>,
    files: Vec<LocalFile>,
}

#[derive(Default)]
struct RemotePlan {
    dirs: Vec<PathBuf>,
    /// Remote path, path below the root, size.
    files: Vec<(String, PathBuf, u64)>,
}

/// Everything under `root` to upload. Symbolic links inside a folder are
/// skipped (they could loop or point outside what the user chose).
fn walk_local(root: &Path) -> Result<LocalPlan> {
    let unreadable = |e: std::io::Error| {
        CoreError::Sftp(trf!(
            "No se pudo leer «{}»: {e}",
            "Could not read \"{}\": {e}",
            root.display()
        ))
    };
    let mut plan = LocalPlan::default();
    let meta = std::fs::metadata(root).map_err(unreadable)?;
    if meta.is_file() {
        plan.files.push(LocalFile {
            path: root.to_path_buf(),
            relative: Vec::new(),
            size: meta.len(),
        });
        return Ok(plan);
    }
    let mut pending = vec![(root.to_path_buf(), Vec::<String>::new())];
    while let Some((dir, relative)) = pending.pop() {
        if relative.len() > MAX_DEPTH {
            return Err(CoreError::Sftp(
                tr(
                    "La carpeta es demasiado profunda",
                    "The folder is nested too deeply",
                )
                .to_string(),
            ));
        }
        plan.dirs.push(relative.clone());
        for entry in std::fs::read_dir(&dir).map_err(unreadable)? {
            let entry = entry.map_err(unreadable)?;
            let kind = entry.file_type().map_err(unreadable)?;
            let mut child = relative.clone();
            child.push(entry.file_name().to_string_lossy().into_owned());
            if kind.is_dir() {
                pending.push((entry.path(), child));
            } else if kind.is_file() {
                plan.files.push(LocalFile {
                    path: entry.path(),
                    relative: child,
                    size: entry.metadata().map_err(unreadable)?.len(),
                });
            }
        }
    }
    // Parents before children.
    plan.dirs.sort_by_key(Vec::len);
    Ok(plan)
}

/// A name that is safe to use as one component of a local path.
fn safe_name(name: &str) -> bool {
    !(name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0'))
}

/// `dir/name`, or `dir/name (1)`… if that already exists.
fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, extension) = match name.rfind('.') {
        Some(dot) if dot > 0 => (&name[..dot], &name[dot..]),
        _ => (name, ""),
    };
    (1..)
        .map(|n| dir.join(format!("{stem} ({n}){extension}")))
        .find(|candidate| !candidate.exists())
        .unwrap_or(first)
}

fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

fn join_rel(base: &str, relative: &[String]) -> String {
    relative
        .iter()
        .fold(base.to_string(), |path, part| join(&path, part))
}

fn kind_of(file_type: FileType) -> EntryKind {
    match file_type {
        FileType::Dir => EntryKind::Dir,
        FileType::File => EntryKind::File,
        FileType::Symlink => EntryKind::Symlink,
        FileType::Other => EntryKind::Other,
    }
}

/// A readable message for a failed operation on `path`.
fn failure(error: SftpError, path: &str) -> CoreError {
    let reason = match &error {
        SftpError::Status(status) => match status.status_code {
            StatusCode::NoSuchFile => tr("no existe", "does not exist").to_string(),
            StatusCode::PermissionDenied => tr("permiso denegado", "permission denied").to_string(),
            StatusCode::OpUnsupported => tr(
                "el servidor no admite esta operación",
                "the server does not support this operation",
            )
            .to_string(),
            _ if status.error_message.is_empty() => tr(
                "el servidor rechazó la operación",
                "the server rejected the operation",
            )
            .to_string(),
            _ => status.error_message.clone(),
        },
        SftpError::Timeout => {
            tr("el servidor no responde", "the server is not responding").to_string()
        }
        other => other.to_string(),
    };
    CoreError::Sftp(trf!("«{path}»: {reason}", "\"{path}\": {reason}"))
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_names_cannot_escape_the_download_folder() {
        for bad in ["", ".", "..", "a/b", "..\\x", "a\0b"] {
            assert!(!safe_name(bad), "{bad:?}");
        }
        for good in ["notas.txt", ".bashrc", "con espacios", "..."] {
            assert!(safe_name(good), "{good:?}");
        }
    }

    #[test]
    fn downloads_never_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(unique_path(dir.path(), "a.txt"), dir.path().join("a.txt"));
        std::fs::write(dir.path().join("a.txt"), "x").unwrap();
        assert_eq!(
            unique_path(dir.path(), "a.txt"),
            dir.path().join("a (1).txt")
        );
        std::fs::write(dir.path().join("a (1).txt"), "x").unwrap();
        assert_eq!(
            unique_path(dir.path(), "a.txt"),
            dir.path().join("a (2).txt")
        );
        std::fs::write(dir.path().join(".env"), "x").unwrap();
        assert_eq!(unique_path(dir.path(), ".env"), dir.path().join(".env (1)"));
    }

    #[test]
    fn remote_paths_join_cleanly() {
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(join("/home/ana", "a.txt"), "/home/ana/a.txt");
        assert_eq!(
            join_rel("/srv", &["a".to_string(), "b.txt".to_string()]),
            "/srv/a/b.txt"
        );
        assert_eq!(join_rel("/srv", &[]), "/srv");
    }
}
