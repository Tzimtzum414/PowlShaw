use super::*;
use crate::jobs::{JOBS, Job};
use std::sync::mpsc;
use tauri::{AppHandle, Emitter};
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Paragraph {
    pub paragraph_index: u32,
    pub text: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub generation: u64,
    pub mode: String,
    pub book_id: String,
    pub chapter_key: String,
    pub target_language: String,
    pub paragraphs: Vec<Paragraph>,
}
pub fn start(app: Option<AppHandle>, scope: &str, r: &Request) -> Result<Job> {
    JOBS.start(
        app,
        &r.mode,
        r.paragraphs.len() as u64,
        Some((
            format!(
                "translation:{scope}:{}:{}:{}",
                r.book_id,
                r.chapter_key,
                r.mode == "selection"
            ),
            r.generation,
        )),
    )
}
pub fn run(
    db: &Connection,
    store: &impl KeyStore,
    p: &Profile,
    r: &Request,
    job: &Job,
    app: &AppHandle,
) -> Result<()> {
    run_guarded(db, store, p, r, job, app, || Ok(()))
}

pub fn run_guarded(
    db: &Connection,
    store: &impl KeyStore,
    p: &Profile,
    r: &Request,
    job: &Job,
    app: &AppHandle,
    allow: impl Fn() -> Result<()> + Sync,
) -> Result<()> {
    let outcome = dispatch_guarded(
        db,
        p,
        r,
        job,
        60,
        &allow,
        || provider::connect(p, store),
        |event| {
            if allow().is_ok() {
                let _ = app.emit("ps-translation-delta", event);
            }
        },
    );
    let code = outcome
        .as_ref()
        .err()
        .and_then(|e| crate::safe_api_code(&e.to_string()));
    job.finish(
        outcome
            .as_ref()
            .map(|_| Value::Null)
            .map_err(|_| code.as_deref().unwrap_or("translation_failed")),
    );
    outcome
}

pub(super) fn dispatch<T: provider::Transport>(
    db: &Connection,
    p: &Profile,
    r: &Request,
    job: &Job,
    connect: impl FnOnce() -> Result<T>,
    emit: impl FnMut(Value),
) -> Result<()> {
    dispatch_guarded(db, p, r, job, 0, &|| Ok(()), connect, emit)
}

#[allow(clippy::too_many_arguments)]
fn dispatch_guarded<T: provider::Transport>(
    db: &Connection,
    p: &Profile,
    r: &Request,
    job: &Job,
    batch_ms: u64,
    allow: &(impl Fn() -> Result<()> + Sync),
    connect: impl FnOnce() -> Result<T>,
    mut emit: impl FnMut(Value),
) -> Result<()> {
    p.endpoint()?;
    ensure!(
        matches!(r.mode.as_str(), "selection" | "visible" | "retry")
            && valid_language(&r.target_language)
            && r.paragraphs.len() <= 512,
        "invalid_request"
    );
    let check = || -> Result<()> {
        ensure!(!job.cancelled(), "cancelled");
        allow()?;
        cache::guard(db, &r.book_id)
    };
    check()?;
    let mut pending = Vec::new();
    let mut done = 0;
    let mut failure = None;
    let mut deliver = |key: &cache::Key<'_>,
                       translated: Result<String>,
                       cached: bool,
                       final_chunk: bool|
     -> Result<()> {
        check()?;
        let mut delta = json!({"jobId":job.id,"mode":r.mode,"generation":r.generation,"bookId":r.book_id,"chapterKey":r.chapter_key,
            "paragraphIndex":key.paragraph.paragraph_index,"text":"","done":final_chunk,"cached":cached});
        match translated {
            Ok(text) => {
                if !cached && final_chunk {
                    key.write(db, &text)?;
                }
                delta["text"] = json!(text);
            }
            Err(err) => {
                let code = crate::safe_api_code(&err.to_string())
                    .unwrap_or_else(|| "translation_failed".into());
                delta["error"] = json!(code);
                failure = Some(code);
            }
        }
        check()?;
        emit(delta);
        if final_chunk {
            done += 1;
            job.progress(&r.mode, done, r.paragraphs.len() as u64);
        }
        Ok(())
    };
    for paragraph in &r.paragraphs {
        check()?;
        ensure!(paragraph.text.len() <= 131072, "paragraph_too_long");
        let hash = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(p, &paragraph.text))?)
        );
        let key = cache::Key {
            request: r,
            profile: p,
            paragraph,
            hash,
        };
        if let Some(text) = key.read(db)? {
            deliver(&key, Ok(text), true, true)?
        } else {
            pending.push(key)
        }
    }
    if pending.is_empty() {
        return Ok(());
    }
    let transport = connect()?;
    // Keep sqlite on the calling thread. Only release one bounded wave to workers.
    for wave in pending.chunks(p.concurrency) {
        check()?;
        std::thread::scope(|scope| -> Result<()> {
            let (tx, rx) = mpsc::sync_channel(32);
            for key in wave {
                check()?;
                let tx = tx.clone();
                let http = &transport;
                scope.spawn(move || {
                    if !job.cancelled() && allow().is_ok() {
                        let mut buf = String::new();
                        let mut last_flush = std::time::Instant::now();
                        let flush_interval = std::time::Duration::from_millis(batch_ms);
                        let res = provider::translate_checked(
                            http,
                            p,
                            &key.paragraph.text,
                            &r.target_language,
                            Some(&mut |piece| {
                                ensure!(!job.cancelled(), "cancelled");
                                allow()?;
                                if batch_ms == 0 {
                                    tx.send((key, Ok(piece.to_owned()), false))
                                        .map_err(|_| anyhow!("cancelled"))
                                } else {
                                    buf.push_str(piece);
                                    if last_flush.elapsed() >= flush_interval || buf.len() >= 64 {
                                        let chunk = std::mem::take(&mut buf);
                                        last_flush = std::time::Instant::now();
                                        tx.send((key, Ok(chunk), false))
                                            .map_err(|_| anyhow!("cancelled"))?;
                                    }
                                    Ok(())
                                }
                            }),
                            || {
                                ensure!(!job.cancelled(), "cancelled");
                                allow()
                            },
                        );
                        if !buf.is_empty() && res.is_ok() && !job.cancelled() && allow().is_ok() {
                            let _ = tx.send((key, Ok(buf), false));
                        }
                        let _ = tx.send((key, res, true));
                    }
                });
            }
            drop(tx);
            for (key, res, final_chunk) in rx {
                deliver(key, res, false, final_chunk)?;
            }
            check()
        })?;
    }
    if let Some(code) = failure {
        bail!(code)
    }
    Ok(())
}
