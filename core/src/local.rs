//! Read-only browsing of this computer's files, for the local side of the
//! SFTP split view.

use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::error::{CoreError, Result};
use crate::i18n::tr;
use crate::sftp::{EntryKind, FileEntry};
use crate::trf;

#[derive(Debug, Clone, Serialize)]
pub struct LocalListing {
    /// Absolute path of the listed folder.
    pub path: String,
    /// `None` at a root.
    pub parent: Option<String>,
    /// Folders first, then by name.
    pub entries: Vec<FileEntry>,
}

/// Where browsing can start from: `/`, or the drives on Windows.
pub fn roots() -> Vec<String> {
    #[cfg(windows)]
    {
        (b'A'..=b'Z')
            .map(|letter| format!("{}:\\", letter as char))
            .filter(|drive| Path::new(drive).exists())
            .collect()
    }
    #[cfg(not(windows))]
    {
        vec!["/".to_string()]
    }
}

pub fn list(path: &str) -> Result<LocalListing> {
    if path.trim().is_empty() {
        return Err(CoreError::Invalid(
            tr("Indica una carpeta", "Enter a folder").into(),
        ));
    }
    let dir = resolve(Path::new(path)).map_err(|e| failure(&e, path))?;
    let shown = dir.to_string_lossy().into_owned();

    let mut entries = Vec::new();
    for item in std::fs::read_dir(&dir).map_err(|e| failure(&e, &shown))? {
        // One unreadable entry must not hide the rest of the folder.
        let Ok(item) = item else { continue };
        let path = item.path();
        // Follows links, so a link to a folder can be opened like one; a
        // dangling link is still listed.
        let (kind, meta) = match std::fs::metadata(&path) {
            Ok(meta) if meta.is_dir() => (EntryKind::Dir, Some(meta)),
            Ok(meta) if meta.is_file() => (EntryKind::File, Some(meta)),
            Ok(meta) => (EntryKind::Other, Some(meta)),
            Err(_) => (EntryKind::Symlink, None),
        };
        entries.push(FileEntry {
            name: item.file_name().to_string_lossy().into_owned(),
            path: path.to_string_lossy().into_owned(),
            kind,
            size: match (&kind, &meta) {
                (EntryKind::File, Some(meta)) => meta.len(),
                _ => 0,
            },
            modified: meta
                .as_ref()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs()),
            permissions: meta.as_ref().and_then(mode),
        });
    }
    entries.sort_by(|a, b| {
        (a.kind != EntryKind::Dir, a.name.to_lowercase(), &a.name).cmp(&(
            b.kind != EntryKind::Dir,
            b.name.to_lowercase(),
            &b.name,
        ))
    });

    Ok(LocalListing {
        parent: dir.parent().map(|p| p.to_string_lossy().into_owned()),
        path: shown,
        entries,
    })
}

/// The absolute form of a folder path. Windows keeps the path as typed
/// (`canonicalize` there returns `\\?\` paths, which confuse users and some
/// programs); elsewhere links and `..` are resolved.
fn resolve(path: &Path) -> std::io::Result<PathBuf> {
    #[cfg(windows)]
    {
        std::path::absolute(path)
    }
    #[cfg(not(windows))]
    {
        path.canonicalize()
    }
}

#[cfg(unix)]
fn mode(meta: &std::fs::Metadata) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    Some(meta.permissions().mode() & 0o7777)
}

#[cfg(not(unix))]
fn mode(_: &std::fs::Metadata) -> Option<u32> {
    None
}

fn failure(error: &std::io::Error, path: &str) -> CoreError {
    use std::io::ErrorKind;
    CoreError::Invalid(match error.kind() {
        ErrorKind::NotFound => trf!("No existe «{path}»", "\"{path}\" does not exist"),
        ErrorKind::PermissionDenied => trf!(
            "Permiso denegado en «{path}»",
            "Permission denied on \"{path}\""
        ),
        ErrorKind::NotADirectory => {
            trf!("«{path}» no es una carpeta", "\"{path}\" is not a folder")
        }
        _ => trf!(
            "No se pudo abrir «{path}»: {error}",
            "Could not open \"{path}\": {error}"
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_folders_first_and_reports_the_parent() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("b.txt"), "hola").unwrap();
        std::fs::write(dir.path().join(".oculto"), "").unwrap();
        std::fs::create_dir(dir.path().join("Zeta")).unwrap();
        std::fs::create_dir(dir.path().join("alfa")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.path().join("nada"), dir.path().join("roto")).unwrap();

        let listing = list(&dir.path().to_string_lossy()).unwrap();
        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        #[cfg(unix)]
        assert_eq!(names, ["alfa", "Zeta", ".oculto", "b.txt", "roto"]);
        #[cfg(not(unix))]
        assert_eq!(names, ["alfa", "Zeta", ".oculto", "b.txt"]);

        let file = listing.entries.iter().find(|e| e.name == "b.txt").unwrap();
        assert_eq!((file.kind, file.size), (EntryKind::File, 4));
        assert!(file.modified.is_some());
        assert!(Path::new(&file.path).is_absolute());
        assert_eq!(
            Path::new(listing.parent.as_deref().unwrap()),
            Path::new(&listing.path).parent().unwrap()
        );

        // Listing the parent leads back here.
        let up = list(listing.parent.as_deref().unwrap()).unwrap();
        assert!(up.entries.iter().any(|e| e.path == listing.path));
    }

    #[test]
    fn roots_have_no_parent_and_errors_are_readable() {
        let roots = roots();
        assert!(!roots.is_empty());
        assert_eq!(list(&roots[0]).unwrap().parent, None);

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("archivo");
        std::fs::write(&file, "").unwrap();
        for bad in [dir.path().join("no-existe"), file] {
            match list(&bad.to_string_lossy()) {
                Err(CoreError::Invalid(message)) => assert!(message.contains('«'), "{message}"),
                other => panic!("unexpected: {other:?}"),
            }
        }
        assert!(list("  ").is_err());
    }
}
