use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};
pub(super) const CONFIG: &str = "storage-root.json";
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Roots {
    pub root: PathBuf,
    pub last_known_good: PathBuf,
}
pub(super) fn plain_directory(dir: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(dir) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    meta.is_dir() && !meta.is_symlink()
}

pub fn resolve(default: &Path) -> PathBuf {
    let config = fs::read(default.join(CONFIG))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Roots>(&bytes).ok());
    if let Some(roots) = config {
        for dir in [roots.root, roots.last_known_good] {
            if dir.is_absolute()
                && plain_directory(&dir)
                && fs::read_dir(&dir).ok().is_some_and(|entries| {
                    entries.flatten().any(|entry| entry.file_name() != CONFIG)
                })
            {
                return dir;
            }
        }
    }
    default.to_owned()
}
pub fn save(default: &Path, roots: &Roots) -> Result<()> {
    ensure!(
        roots.root.is_absolute()
            && plain_directory(&roots.root)
            && roots.last_known_good.is_absolute(),
        "invalid_storage_root"
    );
    fs::create_dir_all(default)?;
    let mut tmp = tempfile::NamedTempFile::new_in(default)?;
    serde_json::to_writer(&mut tmp, roots)?;
    tmp.as_file().sync_all()?;
    tmp.persist(default.join(CONFIG))?;
    Ok(())
}
