use anyhow::Result;
use ps_db::{ExportCoverSource, Partition};
use std::fs;

fn library(dir: &std::path::Path, scope: &str, kind: &str) -> Result<Partition> {
    let p = Partition::open(dir, scope)?;
    p.db.execute_batch(
        "CREATE TABLE client_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL) STRICT;",
    )?;
    p.db.execute("INSERT INTO local_books(id,source_kind,stable_identity,title,format,created_at,enrolled,cover_asset_id,last_opened_at)
        VALUES('b',?,'b','Book','EPUB',1,1,'cover',1000)",[kind])?;
    p.db.execute_batch("INSERT INTO spine_items(id,book_id,ordinal,kind,href,fts_rowid)
        VALUES('a','b',0,'chapter','a',1),('z','b',1,'chapter','z',2);
        INSERT INTO cover_variants VALUES ('b',240,360,'covers/small'), ('b',480,720,'covers/large');
        INSERT INTO assets(id,book_id,kind,relative_path,size,digest,mime,state)
        VALUES('cover','b','cover','covers/large',5,'digest','image/png','ready');")?;
    fs::write(dir.join("covers/large"), "large")?;
    fs::write(dir.join("covers/small"), "small")?;
    Ok(p)
}

#[test]
fn local_cover_prefers_override_then_largest_and_confines_paths() -> Result<()> {
    let root = tempfile::tempdir()?;
    let p = library(root.path(), "device", "local")?;
    assert!(p.export_cover_source("absent").is_err());
    assert!(
        matches!(p.export_cover_source("b")?,ExportCoverSource::File{path,digest:None} if path.ends_with("large"))
    );
    p.db.execute(
        "INSERT INTO client_settings VALUES('cover:b',json_quote('data:image/png;base64,AA=='))",
        [],
    )?;
    assert!(matches!(
        p.export_cover_source("b")?,
        ExportCoverSource::DataUrl(_)
    ));
    p.db.execute_batch("DELETE FROM client_settings; UPDATE cover_variants SET relative_path='covers/../library.sqlite'")?;
    assert!(p.export_cover_source("b").is_err());
    Ok(())
}

#[test]
fn account_requires_dedicated_cover_and_current_access() -> Result<()> {
    let root = tempfile::tempdir()?;
    let p = library(root.path(), "acct:alice", "reading_book")?;
    p.db.execute(
        "INSERT INTO client_settings VALUES('cover:b',json_quote('data:image/png;base64,AA=='))",
        [],
    )?;
    assert!(p.export_cover_source("b").is_err());
    p.db.execute("UPDATE assets SET origin='coverMediaRef'", [])?;
    assert!(
        matches!(p.export_cover_source("b")?,ExportCoverSource::File{digest:Some(d),..} if d=="digest")
    );
    p.db.execute("UPDATE local_books SET enrolled=0", [])?;
    assert!(p.export_cover_source("b").is_err());
    p.db.execute("UPDATE local_books SET enrolled=1,status='taken_down'", [])?;
    assert!(p.export_cover_source("b").is_err());
    p.db.execute("UPDATE local_books SET status='active'", [])?;
    p.denial_writer()?.record_taken_down("b")?;
    assert!(p.export_cover_source("b").is_err());
    assert!(
        p.db.execute("UPDATE local_books SET source_kind='local'", [])
            .is_err()
    );
    Ok(())
}

#[test]
fn completion_survives_reopening_until_unmarked_or_reset() -> Result<()> {
    let root = tempfile::tempdir()?;
    let p = library(root.path(), "device", "local")?;
    assert!(p.books()?[0].completed_at.is_none());
    p.complete_chapter("b", "a")?;
    assert!(p.books()?[0].completed_at.is_none());
    p.complete_chapter("b", "z")?;
    let when = p.books()?[0].completed_at.clone().unwrap();
    assert!(when.ends_with('Z') && !when.starts_with("1970"));
    drop(p);
    let p = Partition::open(root.path(), "device")?;
    p.mark_finished("b", true)?;
    p.db.execute("UPDATE local_books SET last_opened_at=55555", [])?;
    assert_eq!(p.books()?[0].completed_at.as_deref(), Some(when.as_str()));
    p.mark_finished("b", false)?;
    assert!(p.books()?[0].completed_at.is_none());
    p.mark_finished("b", true)?;
    assert!(p.books()?[0].completed_at.is_some());
    p.next_round("b")?;
    assert!(p.books()?[0].completed_at.is_none());
    p.mark_finished("b", true)?;
    p.clear_progress("b")?;
    assert!(p.books()?[0].completed_at.is_none());
    Ok(())
}
