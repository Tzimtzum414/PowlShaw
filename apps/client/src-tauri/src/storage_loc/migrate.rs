//! Caller must quiesce partition writers and close SQLite connections before migration.
use super::bootstrap::{self, Roots};
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
static MIGRATION: Mutex<()> = Mutex::new(());
#[derive(Debug)]
pub struct Report {
    pub files: usize,
    pub bytes: u64,
    pub old_removed: bool,
}
#[cfg(windows)]
fn available(path: &Path) -> Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(
            dir: *const u16,
            free: *mut u64,
            total: *mut u64,
            volume_free: *mut u64,
        ) -> i32;
    }
    let name: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0;
    // SAFETY: name is NUL-terminated and the only output points to a live u64.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            name.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(free)
}
#[cfg(not(windows))]
fn available(path: &Path) -> Result<u64> {
    let out = std::process::Command::new("df")
        .arg("-Pk")
        .arg(path)
        .env("LC_ALL", "C")
        .output()?;
    ensure!(out.status.success(), "space_check_failed");
    let blocks = std::str::from_utf8(&out.stdout)?
        .lines()
        .nth(1)
        .and_then(|s| s.split_whitespace().nth(3))
        .context("space_check_failed")?
        .parse::<u64>()?;
    Ok(blocks.saturating_mul(1024))
}
fn check(cancel: &AtomicBool) -> Result<()> {
    ensure!(!cancel.load(Ordering::Acquire), "cancelled");
    Ok(())
}
fn inventory(dir: &Path, rel: &Path, items: &mut Vec<(PathBuf, Option<u64>)>) -> Result<()> {
    for child in fs::read_dir(dir.join(rel))? {
        let child = child?;
        let path = rel.join(child.file_name());
        if path == Path::new(bootstrap::CONFIG) {
            continue;
        }
        let kind = child.file_type()?;
        ensure!(
            !kind.is_symlink() && (kind.is_file() || kind.is_dir()),
            "unsafe_source"
        );
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure!(
                child.metadata()?.file_attributes() & 0x400 == 0,
                "unsafe_source"
            );
        }
        if kind.is_dir() {
            items.push((path.clone(), None));
            inventory(dir, &path, items)?;
        } else {
            items.push((path, Some(child.metadata()?.len())));
        }
    }
    Ok(())
}
fn digest(
    path: &Path,
    mut dest: Option<&mut File>,
    cancel: &AtomicBool,
    mut chunk: impl FnMut(u64),
) -> Result<(u64, [u8; 32])> {
    let mut f = File::open(path)?;
    let mut hash = Sha256::new();
    let mut buf = vec![0; 256 * 1024];
    let mut n = 0;
    loop {
        check(cancel)?;
        let count = f.read(&mut buf)?;
        if count == 0 {
            break;
        }
        if let Some(ref mut d) = dest {
            d.write_all(&buf[..count])?;
        }
        hash.update(&buf[..count]);
        n += count as u64;
        chunk(count as u64);
    }
    Ok((n, hash.finalize().into()))
}
pub fn migrate(
    default: &Path,
    source: &Path,
    target: &Path,
    cleanup: bool,
    cancel: &AtomicBool,
    progress: impl FnMut(&str, u64, u64),
) -> Result<Report> {
    transfer(
        default, source, target, cleanup, cancel, progress, available,
    )
}
fn transfer(
    default: &Path,
    source: &Path,
    target: &Path,
    cleanup: bool,
    cancel: &AtomicBool,
    mut progress: impl FnMut(&str, u64, u64),
    space: impl FnOnce(&Path) -> Result<u64>,
) -> Result<Report> {
    let _guard = MIGRATION
        .try_lock()
        .map_err(|_| anyhow::anyhow!("migration_busy"))?;
    check(cancel)?;
    ensure!(
        target.is_absolute()
            && !target.is_symlink()
            && bootstrap::plain_directory(source)
            && !target
                .components()
                .any(|part| part == std::path::Component::ParentDir),
        "invalid_target"
    );
    let source = source.canonicalize()?;
    ensure!(
        source.parent().is_some() && source == bootstrap::resolve(default).canonicalize()?,
        "invalid_source"
    );
    let parent = target.parent().context("invalid_target")?.canonicalize()?;
    let target = parent.join(target.file_name().context("invalid_target")?);
    let existed = target.try_exists()?;
    if existed {
        ensure!(
            bootstrap::plain_directory(&target) && fs::read_dir(&target)?.next().is_none(),
            "target_not_empty"
        );
    }
    let path = if existed {
        target.canonicalize()?
    } else {
        target.clone()
    };
    ensure!(
        !path.starts_with(&source) && !source.starts_with(&path),
        "invalid_target"
    );
    let mut items = Vec::new();
    inventory(&source, Path::new(""), &mut items)?;
    ensure!(!items.is_empty(), "invalid_source");
    items.sort();
    let total = items
        .iter()
        .filter_map(|v| v.1)
        .try_fold(0u64, |s, n| s.checked_add(n))
        .context("size_overflow")?;
    ensure!(
        space(&parent)? >= total.saturating_add(1024 * 1024),
        "insufficient_space"
    );
    if existed {
        tempfile::NamedTempFile::new_in(&target)?;
    }
    // Only rename within the destination volume. The source may be on a different drive.
    let staging = tempfile::tempdir_in(&parent)?;
    let mut manifest = Vec::new();
    let mut done = 0;
    for (rel, len) in &items {
        check(cancel)?;
        let dest = staging.path().join(rel);
        if let Some(size) = len {
            let mut out = File::create_new(dest)?;
            let entry = digest(&source.join(rel), Some(&mut out), cancel, |n| {
                done += n;
                progress("copy", done, total);
            })?;
            ensure!(entry.0 == *size, "source_changed");
            out.sync_all()?;
            manifest.push((rel, entry));
        } else {
            fs::create_dir(dest)?;
        }
    }
    done = 0;
    for (rel, expected) in &manifest {
        ensure!(
            digest(&staging.path().join(rel), None, cancel, |n| {
                done += n;
                progress("verify", done, total);
            })? == *expected,
            "verification_failed"
        );
        ensure!(
            digest(&source.join(rel), None, cancel, |_| {})? == *expected,
            "source_changed"
        );
    }
    let mut after = vec![];
    inventory(&source, Path::new(""), &mut after)?;
    after.sort();
    ensure!(after == items, "source_changed");
    check(cancel)?;
    if existed {
        fs::remove_dir(&target)?;
    }
    if let Err(err) = fs::rename(staging.path(), &target) {
        if existed {
            let _ = fs::create_dir(&target);
        }
        return Err(err.into());
    }
    let roots = Roots {
        root: target.clone(),
        last_known_good: source.clone(),
    };
    if let Err(error) = check(cancel).and_then(|_| bootstrap::save(default, &roots)) {
        fs::rename(&target, staging.path())?;
        if existed {
            fs::create_dir(&target)?;
        }
        return Err(error);
    }
    // After commit, cleanup is best effort. Never recursively erase unverified files.
    let mut removed = cleanup;
    if cleanup {
        for (rel, expected) in &manifest {
            let path = source.join(rel);
            if !digest(&path, None, cancel, |_| {}).is_ok_and(|v| v == *expected)
                || fs::remove_file(path).is_err()
            {
                removed = false;
            }
        }
        for (rel, len) in items.iter().rev() {
            if len.is_none() && fs::remove_dir(source.join(rel)).is_err() {
                removed = false;
            }
        }
    }
    Ok(Report {
        files: manifest.len(),
        bytes: total,
        old_removed: removed,
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preflight_rollback_and_switch() -> Result<()> {
        let base = tempfile::tempdir()?;
        let src = base.path().join("original");
        let other = base.path().join("other");
        fs::create_dir(&other)?;
        let dest = other.join("copy");
        fs::create_dir_all(src.join("books"))?;
        let file = src.join("books/test");
        fs::write(&file, vec![42; 300000])?;
        let cancel = AtomicBool::new(false);
        let run = |target: &Path, space| {
            transfer(
                &src,
                &src,
                target,
                false,
                &cancel,
                |_, _, _| {},
                |_| Ok(space),
            )
        };
        assert!(run(&src, u64::MAX).is_err());
        assert!(run(&src.join("child"), u64::MAX).is_err());
        assert!(run(&src.join("books/child"), u64::MAX).is_err());
        assert!(run(&src.join("books/../../escape"), u64::MAX).is_err());
        assert!(file.is_file());
        assert_eq!(run(&dest, 0).unwrap_err().to_string(), "insufficient_space");
        fs::create_dir(&dest)?;
        fs::write(dest.join("conflict"), "x")?;
        assert!(run(&dest, u64::MAX).is_err());
        fs::remove_file(dest.join("conflict"))?;
        assert!(
            migrate(&src, &src, &dest, true, &cancel, |_, _, _| cancel
                .store(true, Ordering::Release))
            .is_err()
        );
        assert!(file.is_file() && fs::read_dir(&dest)?.next().is_none());
        assert_eq!(bootstrap::resolve(&src), src);
        cancel.store(false, Ordering::Release);
        let mut changed = false;
        let error = migrate(&src, &src, &dest, true, &cancel, |phase, _, _| {
            if phase == "verify" && !changed {
                fs::write(&file, vec![9; 300000]).unwrap();
                changed = true;
            }
        })
        .unwrap_err();
        assert_eq!(error.to_string(), "source_changed");
        assert_eq!(fs::read(&file)?, vec![9; 300000]);
        assert!(fs::read_dir(&dest)?.next().is_none());
        assert!(!src.join(bootstrap::CONFIG).exists());
        // A failed pointer replacement must undo even the final directory rename.
        fs::create_dir(src.join(bootstrap::CONFIG))?;
        assert!(migrate(&src, &src, &dest, true, &cancel, |_, _, _| {}).is_err());
        assert!(file.is_file() && fs::read_dir(&dest)?.next().is_none());
        fs::remove_dir(src.join(bootstrap::CONFIG))?;
        let report = migrate(&src, &src, &dest, false, &cancel, |_, _, _| {})?;
        assert_eq!(report.bytes, 300000);
        assert_eq!(
            bootstrap::resolve(&src).canonicalize()?,
            dest.canonicalize()?
        );
        assert_eq!(fs::read(&file)?, fs::read(dest.join("books/test"))?);
        fs::remove_dir_all(&dest)?;
        assert_eq!(
            bootstrap::resolve(&src).canonicalize()?,
            src.canonicalize()?
        );
        let report = migrate(&src, &src, &dest, true, &cancel, |_, _, _| {})?;
        assert!(report.old_removed && !file.exists());
        assert_eq!(fs::read(dest.join("books/test"))?, vec![9; 300000]);
        assert_eq!(
            bootstrap::resolve(&src).canonicalize()?,
            dest.canonicalize()?
        );
        Ok(())
    }
}
