use super::*;

#[derive(Default)]
struct Totals {
    seconds: u64,
    chars: u64,
    days: BTreeSet<String>,
}

pub(crate) fn stats_archive(
    c: &Client,
    from_day: Option<&str>,
    to_day: Option<&str>,
    book_id: Option<&str>,
) -> Result<V> {
    let mut days = BTreeMap::<String, BTreeMap<String, u64>>::new();
    let mut totals = BTreeMap::<String, Totals>::new();
    let mut books = HashMap::new();
    let mut hourly = [0u64; 24];
    let mut remote = 0;
    let mut notes = 0;
    let today: String = c
        .personal
        .db
        .query_row("SELECT date('now','localtime')", [], |r| r.get(0))?;
    let mut finished = 0;
    for p in c.parts() {
        if p.scope != "device" && from_day.is_none() && to_day.is_none() {
            remote += reading_sync::additional_seconds_for(p, book_id)?;
        }
        if p.scope == "device" && book_id.is_none() {
            notes += p.stats_counts()?.1;
        } else {
            notes += marks(c, p, book_id)?.len();
        }
        let selected = book_id.map(|id| [id.to_owned()]);
        let shelf = p.books_filtered(selected.as_ref().map(|s| s.as_slice()))?;
        let mut details = shelf_details(p, &shelf)?;
        for mut b in shelf {
            if c.denied(p, &b.id)? {
                continue;
            }
            if let Some(detail) = details.remove(&b.id) {
                b.is_finished |= detail["finished"] == true;
                if !b.is_finished {
                    b.completed_at = None;
                }
                b.cover_url = detail["cover"].as_str().map(str::to_owned).or_else(|| {
                    c.sessions
                        .get(&format!("cover:{}", b.id))
                        .filter(|token| c.host.has_session(token))
                        .map(|token| url(token, "cover"))
                });
            }
            finished += usize::from(b.is_finished);
            books.insert(b.id.clone(), b);
        }
        // Filter after splitting. A legacy interval can start the day before the range.
        let mut st = p.db.prepare(
            "SELECT coalesce(book_id,''),started_at,ended_at,
            credited_seconds,coalesce(read_chars,0),utc_offset_min
            FROM reading_sessions WHERE (?1 IS NULL OR book_id=?1) AND credited_seconds>0",
        )?;
        let mut local =
            p.db.prepare("SELECT (unixepoch(?1,'unixepoch','localtime')-?1)*1000")?;
        let mut rows = st.query(params![book_id])?;
        while let Some(row) = rows.next()? {
            let book: String = row.get(0)?;
            let start: i64 = row.get(1)?;
            if !(0..=253402127999999).contains(&start) {
                continue;
            }
            let seconds = row.get::<_, u64>(3)?.min(86400);
            let chars = row.get::<_, i64>(4)?.clamp(0, u32::MAX as i64) as u64;
            let recorded = row
                .get::<_, Option<i64>>(5)?
                .filter(|v| (-840..=840).contains(v));
            // Never traverse more than one day, even for a corrupt end timestamp.
            let span = row.get::<_, i64>(2)?.saturating_sub(start);
            // A valid final segment may carry a fractional second from the previous day.
            let duration = if span > 0 {
                span.min(86_400_000)
            } else {
                seconds as i64 * 1000
            };
            let end = start + duration;
            let mut t = start;
            while t < end {
                // Re-evaluate legacy offsets at hour boundaries across DST transitions.
                let offset = match recorded {
                    Some(minutes) => minutes * 60_000,
                    None => local
                        .query_row([t / 1000], |r| r.get::<_, Option<i64>>(0))?
                        .unwrap_or(0),
                };
                let wall = t + offset;
                let next = end.min(t + 3_600_000 - wall.rem_euclid(3_600_000));
                let day = time::OffsetDateTime::from_unix_timestamp(wall.div_euclid(1000))?
                    .date()
                    .to_string();
                if from_day.is_none_or(|d| day.as_str() >= d)
                    && to_day.is_none_or(|d| day.as_str() <= d)
                {
                    let portion = |n: u64| {
                        let at =
                            |x: i64| u128::from(n) * (x - start) as u128 / (end - start) as u128;
                        (at(next) - at(t)) as u64
                    };
                    let credit = portion(seconds);
                    let total = totals.entry(book.clone()).or_default();
                    total.chars += portion(chars);
                    if credit > 0 {
                        hourly[wall.div_euclid(3600000).rem_euclid(24) as usize] += credit;
                        total.seconds += credit;
                        total.days.insert(day.clone());
                        *days
                            .entry(day)
                            .or_default()
                            .entry(book.clone())
                            .or_default() += credit;
                    }
                }
                t = next;
            }
        }
    }
    let mut longest = 0;
    let mut streak = 0;
    let mut prev: Option<i32> = None;
    let mut months = BTreeMap::<String, u64>::new();
    let mut years = BTreeMap::<String, u64>::new();
    let mut daily = Vec::new();
    let mut today_seconds = 0;
    let day_fmt = time::macros::format_description!("[year]-[month]-[day]");
    let julian = |s: &str| -> Result<i32> { Ok(time::Date::parse(s, day_fmt)?.to_julian_day()) };
    let last = julian(to_day.unwrap_or(&today))?;
    let mut current_streak = 0;
    for (day, by_book) in &days {
        let n = julian(day)?;
        streak = if prev == Some(n - 1) { streak + 1 } else { 1 };
        longest = longest.max(streak);
        prev = Some(n);
        if n == last || n == last - 1 {
            current_streak = streak;
        }
        let seconds = by_book.values().sum::<u64>();
        if *day == today {
            today_seconds = seconds;
        }
        *months.entry(day[..7].into()).or_default() += seconds;
        *years.entry(day[..4].into()).or_default() += seconds;
        daily.push(json!({"date":day,"seconds":seconds,"minutes":seconds/60,"booksRead":by_book.keys().collect::<Vec<_>>(),"bookSeconds":by_book}));
    }
    let stats = totals
        .iter()
        .filter_map(|(id, t)| {
            let b = books.get(id)?;
            Some(json!({
                "bookId":id, "title":b.title, "author":b.author,
                "totalSeconds":t.seconds, "activeDays":t.days.len(), "readChars":t.chars,
                "charsPerMinute":(t.chars>0 && t.seconds>0).then_some(t.chars as f64*60.0/t.seconds.max(1) as f64),
                "isFinished":b.is_finished, "completedAt":b.completed_at, "coverUrl":b.cover_url
            }))
        })
        .collect::<Vec<_>>();
    let total = hourly.iter().sum::<u64>() + remote;
    Ok(
        json!({"totalSeconds":total,"totalMinutes":total/60,"todaySeconds":today_seconds,"monthSeconds":months.get(&today[..7]).copied().unwrap_or(0),"yearSeconds":years.get(&today[..4]).copied().unwrap_or(0),"months":months,"years":years,"days":daily,"activeDays":days.len(),"monthActiveDays":days.keys().filter(|k|k.starts_with(&today[..7])).count(),"finishedCount":finished,"notesCount":notes,"hourlyDistribution":hourly,"streakDays":current_streak,"longestStreakDays":longest,"bookStats":stats,"undatedRemoteSeconds":remote}),
    )
}

#[cfg(all(test, desktop))]
#[test]
fn archive_and_cache_maintenance_preserve_subminute_history() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut c = super::test_client(root.path())?;
    let path = root.path().join("book.txt");
    std::fs::write(&path, "测试正文")?;
    let book = ps_importer::import(&mut c.personal, &path, ps_importer::Mode::Copy)?;
    let input = json!({"chapterIndex":0,"elapsedSeconds":500,"intervals":[{"sessionId":"s","segmentIndex":0,"startedAtMs":57541000,"endedAtMs":57659000,"creditedSeconds":118,"utcOffsetMin":480,"localDay":"1970-01-01","readChars":236}]});
    for _ in 0..2 {
        positions::save(&c.personal, &book, &input)?;
    }
    let v = stats_archive(&c, None, None, None)?;
    assert_eq!(v["totalSeconds"], 118);
    assert_eq!(v["totalMinutes"], 1);
    assert_eq!(v["activeDays"], 2);
    assert_eq!(v["longestStreakDays"], 2);
    assert_eq!(v["hourlyDistribution"][23], 59);
    assert_eq!(v["hourlyDistribution"][0], 59);
    assert_eq!(v["bookStats"][0]["charsPerMinute"], 120.0);
    assert_eq!(
        stats_archive(&c, Some("1970-01-02"), None, Some(&book))?["totalSeconds"],
        59
    );
    let before = storage::book_usage(&c, &book)?;
    assert_eq!(before["originalBytes"], 12);
    assert!(before["indexBytes"].as_u64().unwrap() > 0);
    let u = storage::usage(&c, false, &V::Null, None)?;
    assert!(u["ftsIndexBytes"].as_u64().unwrap() > 0);
    assert!(u["localParsedTextBytes"].as_u64().unwrap() > 0);
    c.personal.db.execute(
        "INSERT INTO marks(id,book_id,kind,note,updated_at) VALUES('m',?,'note','keep',0)",
        [&book],
    )?;
    c.personal.db.execute(
        "INSERT INTO translation_cache VALUES(?,'c',0,'p','zh-CN','h','hello',0)",
        [&book],
    )?;
    c.personal.db.execute("INSERT INTO remote_cache(kind,remote_ref,root_ref,payload_json) VALUES('test','foo',?,'{}')",[&book])?;
    let cleared = storage::usage(&c, true, &json!({"categories":["translationCache"]}), None)?;
    assert!(cleared["totalDiskBytes"].as_u64().unwrap() > 0);
    assert!(c.personal.db.query_row("SELECT (SELECT count(*) FROM remote_cache)=1 AND NOT EXISTS(SELECT 1 FROM translation_cache)",[],|r|r.get::<_,bool>(0))?);
    storage::release_book_cache(&mut c, &book, &["index".into()])?;
    storage::compact_storage(&mut c, "personal", None)?;
    assert_eq!(stats_archive(&c, None, None, None)?["totalSeconds"], 118);
    assert!(
        c.personal
            .db
            .query_row("SELECT note='keep' FROM marks", [], |r| r.get::<_, bool>(0))?
    );
    Ok(())
}

#[cfg(all(test, desktop))]
#[test]
fn legacy_local_time_and_extreme_session_ranges() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut c = super::test_client(root.path())?;
    let path = root.path().join("legacy.txt");
    std::fs::write(&path, "旧版阅读记录")?;
    let book = ps_importer::import(&mut c.personal, &path, ps_importer::Mode::Copy)?;
    let db = &c.personal.db;
    let noon: i64 = db.query_row(
        "SELECT unixepoch('now','localtime','start of day','+12 hours','utc')*1000",
        [],
        |r| r.get(0),
    )?;
    db.execute("INSERT INTO reading_sessions(id,book_id,started_at,ended_at,active_spans_json,credited_seconds,sync_state)
        VALUES('a',?1,?2,?2+9000,'[]',9,'pending'),('b',?1,?2,?2-1,'[]',1,'pending')",params![book,noon])?;
    let stats = stats_archive(&c, None, None, None)?;
    for field in [
        "todaySeconds",
        "monthSeconds",
        "yearSeconds",
        "totalSeconds",
    ] {
        assert_eq!(stats[field], 10);
    }
    assert_eq!(stats["hourlyDistribution"][12], 10);
    assert_eq!(stats["streakDays"], 1);
    assert!(stats["bookStats"][0]["charsPerMinute"].is_null());
    db.execute(
        "UPDATE reading_sessions SET ended_at=? WHERE id='a'",
        [i64::MAX],
    )?;
    let stats = stats_archive(&c, None, None, None)?;
    assert_eq!(stats["totalSeconds"], 10);
    assert!(stats["activeDays"].as_u64().unwrap() <= 2);
    Ok(())
}
