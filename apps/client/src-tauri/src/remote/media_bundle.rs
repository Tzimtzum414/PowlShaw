use super::*;
use serde::Deserialize;
use std::io::Write;

const MAX_BYTES: usize = 3_400_000;
#[derive(Deserialize)]
struct Manifest {
    items: Vec<Item>,
    missing: Vec<String>,
    remaining: Vec<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    media_ref: String,
    mime: String,
    offset: usize,
    length: usize,
    sha256: String,
}

fn parse<'a>(bytes: &'a [u8], refs: &[&str]) -> Result<(Manifest, &'a [u8])> {
    ensure!((4..=MAX_BYTES).contains(&bytes.len()));
    let len = u32::from_be_bytes(bytes[..4].try_into()?) as usize;
    let (json, data) = bytes[4..]
        .split_at_checked(len)
        .context("manifest length")?;
    let manifest: Manifest = serde_json::from_slice(json)?;
    let mut pending: HashSet<_> = refs.iter().copied().collect();
    let mut offset = 0;
    for item in &manifest.items {
        ensure!(
            pending.remove(item.media_ref.as_str())
                && item.mime == "image/webp"
                && item.offset == offset
                && item.length > 0
        );
        let end = item
            .offset
            .checked_add(item.length)
            .context("media length")?;
        let page = data.get(offset..end).context("media bounds")?;
        ensure!(
            sha256_hex(page) == item.sha256
                && image::guess_format(page)? == image::ImageFormat::WebP,
            "media integrity"
        );
        offset = end;
    }
    for key in manifest.missing.iter().chain(&manifest.remaining) {
        ensure!(pending.remove(key.as_str()));
    }
    ensure!(pending.is_empty() && offset == data.len());
    Ok((manifest, data))
}

fn cached(dir: &Path, job: &MediaJob) -> Option<MediaArtifact> {
    let key = media_key(&job.media_ref);
    let path = dir.join(format!("media-{key}.bin"));
    let meta: V =
        serde_json::from_slice(&std::fs::read(dir.join(format!("media-{key}.json"))).ok()?).ok()?;
    let len = path.metadata().ok()?.len();
    if meta["mediaRef"] != job.media_ref || !(1..=32 << 20).contains(&len) || meta["length"] != len
    {
        return None;
    }
    let digest = sha256_hex(&std::fs::read(&path).ok()?);
    if meta["digest"] != digest {
        return None;
    }
    Some(MediaArtifact {
        job: job.clone(),
        path,
        len: len as usize,
        digest,
        mime: meta["mime"].as_str()?.to_owned(),
    })
}

fn save(
    dir: &Path,
    job: MediaJob,
    mime: String,
    bytes: &[u8],
    digest: String,
) -> Result<MediaArtifact> {
    let key = media_key(&job.media_ref);
    let path = dir.join(format!("media-{key}.bin"));
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(bytes)?;
    tmp.persist(&path)?;
    // Never recreate a resume directory purged by a concurrent takedown.
    let mut meta = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(
        &mut meta,
        &json!({"mediaRef":job.media_ref,"mime":mime,"length":bytes.len(),"digest":digest}),
    )?;
    meta.persist(dir.join(format!("media-{key}.json")))?;
    Ok(MediaArtifact {
        job,
        path,
        mime,
        len: bytes.len(),
        digest,
    })
}

fn retry<T>(stage: &DownloadStage, mut read: impl FnMut() -> Result<T>) -> Result<T> {
    for delay in [0, 250, 750] {
        if delay > 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
        stage.check()?;
        match read() {
            Err(err)
                if delay < 750
                    && fatal_media_code(&err).is_none()
                    && transient_download_error(&err) =>
            {
                continue;
            }
            result => return result,
        }
    }
    unreachable!()
}

fn single(
    api: &ApiClient,
    stage: &DownloadStage,
    dir: &Path,
    slug: &str,
    job: MediaJob,
) -> Result<MediaArtifact> {
    retry(stage, || {
        let response = api
            .request("GET", "/api/mobile/reading/media")?
            .timeout(Duration::from_secs(15))
            .query(&[("bookSlug", slug), ("mediaRef", job.media_ref.as_str())])
            .send()
            .map_err(reqwest::Error::without_url)?;
        let mut response = checked_response(response)?;
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .context("mime")?
            .to_owned();
        ensure!(matches!(
            mime.as_str(),
            "image/png" | "image/gif" | "image/jpeg" | "image/webp"
        ));
        let mut bytes = Vec::new();
        stage.copy(&mut response, &mut bytes, 32 << 20)?;
        ensure!(!bytes.is_empty());
        stage.check()?;
        save(dir, job.clone(), mime, &bytes, sha256_hex(&bytes))
    })
}

fn bundle(api: &ApiClient, stage: &DownloadStage, slug: &str, refs: &[&str]) -> Result<Vec<u8>> {
    retry(stage, || {
        let response = api
            .request("POST", "/api/mobile/reading/media-bundle")?
            .header("X-PowlShaw-Client-Api", "v3")
            .timeout(Duration::from_secs(30))
            .json(&json!({"bookSlug":slug,"mediaRefs":refs,"maxBytes":MAX_BYTES}))
            .send()
            .map_err(reqwest::Error::without_url)?;
        let mut bytes = Vec::new();
        stage.copy(checked_response(response)?, &mut bytes, MAX_BYTES)?;
        Ok(bytes)
    })
}

pub(super) fn fetch(
    api: &ApiClient,
    stage: &DownloadStage,
    dir: &Path,
    slug: &str,
    jobs: Vec<MediaJob>,
    mut progress: impl FnMut() -> Result<()>,
) -> Result<Vec<MediaArtifact>> {
    let mut artifacts = Vec::with_capacity(jobs.len());
    let mut enabled = true;
    for batch in jobs.chunks(32) {
        let mut pending = Vec::new();
        for job in batch {
            stage.check()?;
            if let Some(hit) = cached(dir, job) {
                artifacts.push(hit);
                progress()?;
            } else {
                pending.push(job);
            }
        }
        while !pending.is_empty() {
            let mut singles = HashSet::new();
            let mut covered = HashSet::new();
            if enabled {
                let mut seen = HashSet::new();
                let refs: Vec<_> = pending
                    .iter()
                    .map(|job| job.media_ref.as_str())
                    .filter(|key| seen.insert(*key))
                    .collect();
                match bundle(api, stage, slug, &refs) {
                    Ok(bytes) => {
                        let (manifest, data) = parse(&bytes, &refs)?;
                        singles.extend(manifest.missing);
                        for item in manifest.items {
                            stage.check()?;
                            let job = pending
                                .iter()
                                .find(|j| j.media_ref == item.media_ref)
                                .context("media job")?;
                            let bytes = &data[item.offset..item.offset + item.length];
                            artifacts.push(save(
                                dir,
                                (*job).clone(),
                                item.mime,
                                bytes,
                                item.sha256,
                            )?);
                            covered.insert(item.media_ref);
                            progress()?;
                        }
                        // No item fit in a fresh response. These must travel individually.
                        if covered.is_empty() {
                            singles.extend(manifest.remaining);
                        }
                    }
                    Err(err) if fatal_media_code(&err).is_some() => return Err(err),
                    Err(err)
                        if err
                            .downcast_ref::<HttpFailure>()
                            .is_some_and(|e| matches!(e.status.as_u16(), 404 | 405 | 501)) =>
                    {
                        enabled = false
                    }
                    Err(err)
                        if err
                            .downcast_ref::<HttpFailure>()
                            .is_some_and(|e| e.status.as_u16() == 413) =>
                    {
                        singles.extend(refs.into_iter().map(str::to_owned))
                    }
                    Err(err) => return Err(err),
                }
            }
            let mut remaining = Vec::new();
            for job in pending {
                stage.check()?;
                if covered.remove(&job.media_ref) {
                    continue;
                }
                if let Some(hit) = cached(dir, job) {
                    artifacts.push(hit);
                } else if !enabled || singles.contains(&job.media_ref) {
                    artifacts.push(single(api, stage, dir, slug, job.clone())?);
                } else {
                    remaining.push(job);
                    continue;
                }
                progress()?;
            }
            pending = remaining;
        }
    }
    Ok(artifacts)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_bundle_then_rechecks_resumed_bytes() -> Result<()> {
        let mut image = std::io::Cursor::new(Vec::new());
        image::RgbImage::new(2, 2).write_to(&mut image, image::ImageFormat::WebP)?;
        let bytes = image.into_inner();
        let digest = sha256_hex(&bytes);
        let manifest = serde_json::to_vec(
            &json!({"items":[{"mediaRef":"a","mime":"image/webp","offset":0,"length":bytes.len(),"sha256":digest}],"missing":["b"],"remaining":["c"]}),
        )?;
        let mut body = (manifest.len() as u32).to_be_bytes().to_vec();
        body.extend(manifest);
        body.extend(&bytes);
        let refs = ["a", "b", "c"];
        assert_eq!(parse(&body, &refs)?.1, bytes);
        assert!(parse(&body, &["a", "b", "d"]).is_err());
        assert!(parse(&body[..body.len() - 1], &refs).is_err());
        *body.last_mut().unwrap() ^= 1;
        assert!(parse(&body, &refs).is_err());
        assert!(parse(&[255; 4], &refs).is_err());
        let dir = tempfile::tempdir()?;
        let job = MediaJob {
            chapter: Some(1),
            image_index: 0,
            media_ref: "a".into(),
            cover: false,
        };
        let saved = save(dir.path(), job.clone(), "image/webp".into(), &bytes, digest)?;
        assert!(cached(dir.path(), &job).is_some());
        std::fs::write(saved.path, vec![0; bytes.len()])?;
        assert!(cached(dir.path(), &job).is_none());
        Ok(())
    }
}
