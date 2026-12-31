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
pub fn resolve(default: &Path) -> PathBuf {
    let config = fs::read(default.join(CONFIG))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Roots>(&bytes).ok());
    if let Some(roots) = config {
        for dir in [roots.root, roots.last_known_good] {
            if dir.is_absolute()
                && !dir.is_symlink()
                && dir.is_dir()
                && fs::read_dir(&dir)
                    .ok()
                    .is_some_and(|mut entries| entries.next().is_some())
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
            && roots.root.is_dir()
            && !roots.root.is_symlink()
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
