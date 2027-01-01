use super::*;

// The caller holds a read snapshot covering both the spine and the published
// generation. Only the requested chapters' definitions cross the IPC boundary.
pub(super) fn attach(p: &Partition, book: &str, generation: u64, chapters: &mut [V]) -> Result<()> {
    let mut links=p.db.prepare_cached("SELECT link_id,paragraph_index,channel,kind,series_key,definition_id,source_kind,start_utf16,end_utf16,image_occurrence,label,presentation,group_id,target_document_key,target_fragment,target_chapter_key,target_chapter,target_paragraph,target_offset_utf16
 FROM epub_links WHERE book_id=? AND generation=? AND chapter_index=? ORDER BY paragraph_index,ordinal")?;
    let mut body=p.db.prepare_cached("SELECT body_text,truncated FROM epub_definitions WHERE book_id=? AND generation=? AND definition_id=?")?;
    for ch in chapters {
        let index = ch["index"].as_u64().context("chapter index")?;
        ch["semanticGeneration"] = json!(generation);
        let mut bodies = json!({});
        let paragraphs = ch["paragraphs"].as_array_mut().context("paragraphs")?;
        for para in paragraphs.iter_mut() {
            para["inlineRefs"] = json!([]);
        }
        let mut rows = links.query(params![book, generation, index])?;
        while let Some(row) = rows.next()? {
            let Some(para) = paragraphs.get_mut(row.get::<_, usize>(1)?) else {
                continue;
            };
            let s = |i| row.get::<_, String>(i);
            let opt = |i| row.get::<_, Option<String>>(i);
            let number = |i| row.get::<_, Option<usize>>(i);
            let start = number(7)?.unwrap_or_default();
            let label = s(10)?;
            let anchor = match s(6)?.as_str() {
                "image" => {
                    json!({"type":"image","label":label,"occurrence":row.get::<_,usize>(9)?,"offsetUtf16":start})
                }
                "point" => json!({"type":"point","label":label,"offsetUtf16":start}),
                "text" => {
                    let Some(end) = number(8)? else { continue };
                    if !matches_label(
                        para["text"].as_str().unwrap_or_default(),
                        start,
                        end,
                        &label,
                    ) {
                        continue;
                    }
                    json!({"type":"text","startUtf16":start,"endUtf16":end,"label":label})
                }
                _ => continue,
            };
            let target = if let (Some(key), Some(i)) = (opt(15)?, number(16)?) {
                if let Some(paragraph) = number(17)? {
                    json!({"type":"text","chapterKey":key,"chapterIndex":i,"paragraphIndex":paragraph,"startUtf16":number(18)?.unwrap_or_default()})
                } else {
                    json!({"type":"chapter","chapterKey":key,"chapterIndex":i})
                }
            } else {
                json!({"type":"auxiliary","documentKey":s(13)?,"fragment":opt(14)?})
            };
            let mut reference = json!({"id":s(0)?,"generation":generation,"channel":s(2)?,"kind":s(3)?,"anchor":anchor,"target":target});
            if let Some(group) = opt(12)? {
                reference["groupId"] = json!(group);
            }
            if let Some(id) = opt(5)? {
                if bodies.get(&id).is_none() {
                    let (text, truncated): (String, bool) = body
                        .query_row(params![book, generation, id], |r| {
                            Ok((r.get(0)?, r.get(1)?))
                        })?;
                    bodies[&id] =
                        json!({"id":id,"body":text,"truncated":truncated,"target":target});
                }
                reference["definitionId"] = json!(id);
                if let Some(series) = opt(4)? {
                    reference["seriesKey"] = json!(series);
                }
                if let Some(presentation) = opt(11)? {
                    reference["presentation"] = json!(presentation);
                }
            }
            para["inlineRefs"].as_array_mut().unwrap().push(reference);
        }
        ch["annotationBodies"] = bodies;
    }
    Ok(())
}

#[cfg(all(test, desktop))]
#[test]
fn published_window_keeps_groups_ruby_and_deduplicated_references() -> Result<()> {
    use std::io::Write;
    let root = tempfile::tempdir()?;
    let mut client = test_client(root.path())?;
    let path = root.path().join("style.epub");
    let mut z = zip::ZipWriter::new(File::create(&path)?);
    for (name, bytes) in [
        (
            "book.opf",
            r#"<package><manifest><item id="a" href="a.xhtml"/><item id="b" href="b.xhtml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>"#,
        ),
        (
            "a.xhtml",
            r##"<html><head><style>
 section.letter > blockquote:first-child { margin-left:3em;margin:1em 5% 2em 7%;padding:1em 2em 3em 4em;padding-right:1em;border:2px dashed #123;border-left:solid 4px;break-inside:avoid;page-break-before:always;break-after:column }
 p[data-x="ok"] {word-spacing:.3em;text-decoration:underline;text-indent:15%;line-height:150%}
 ol{list-style-type:lower-roman} ruby {vertical-align:middle}
 </style></head><body><section class="letter"><blockquote><p data-x="ok">甲<ruby>春<rt>chun</rt></ruby><a href="#fn1">①</a>乙<a href="#fn1">①</a><a href="b.xhtml">下章</a></p><p>第二段</p></blockquote><ol><li>项目</li></ol></section><aside id="fn1">注解</aside></body></html>"##,
        ),
        (
            "b.xhtml",
            "<html><body><p>秘密开头，直到很长很长一段话写完之后再放一个黑幕标签[黑幕]</p></body></html>",
        ),
    ] {
        z.start_file(name, zip::write::SimpleFileOptions::default())?;
        z.write_all(bytes.as_bytes())?;
    }
    z.finish()?;
    let book = ps_importer::import(&mut client.personal, &path, ps_importer::Mode::Link)?;
    let result = client.load_window(&book, &json!({"mode":"open","chapterIndex":0}))?;
    let chapter = &result["chapters"][0];
    let publisher = &chapter["publisher"];

    let groups = &publisher["layout"]["groups"];
    let styles = &publisher["manifest"]["styles"];
    let paragraphs = &publisher["layout"]["paragraphs"];
    assert_eq!(groups[1]["parentId"], groups[0]["id"]);
    assert_eq!(groups[1]["kind"], "quote");
    assert_eq!(groups[1]["endExclusive"], 2);
    let g = &styles[groups[1]["styleId"].as_str().unwrap()];
    for (key, val) in [
        ("marginLeftPercent", 7.),
        ("marginRightPercent", 5.),
        ("paddingLeft", 4.),
        ("paddingRight", 1.),
        ("paddingTop", 1.),
        ("paddingBottom", 3.),
    ] {
        assert_eq!(g[key].as_f64(), Some(val), "{key}");
    }
    assert_eq!(g["borderLeft"]["style"], "solid");
    assert_eq!(g["borderRight"]["style"], "dashed");
    assert_eq!(g["breakBefore"], "page");
    assert_eq!(g["breakAfter"], "column");
    assert_eq!(g["breakInside"], "avoid");
    assert_eq!(
        styles[groups[2]["styleId"].as_str().unwrap()]["listStyleType"],
        "lower-roman"
    );
    let style = &styles[paragraphs["0"]["styleId"].as_str().unwrap()];
    assert_eq!(style["textDecoration"], "underline");
    assert_eq!(style["wordSpacing"], 0.3);
    assert_eq!(style["textIndentPercent"], 15.);
    assert_eq!(style["relativeLineHeight"], 1.5);
    let ruby = &styles[paragraphs["0"]["runs"][0]["styleId"].as_str().unwrap()];
    assert_eq!(ruby["semanticRole"], "ruby");
    assert_eq!(ruby["verticalAlign"], "middle");
    assert_eq!(chapter["titleMetadata"]["display"], "none");
    assert_eq!(chapter["contentVersion"], 3);
    assert_eq!(chapter["semanticGeneration"], 1);
    let refs = &chapter["paragraphs"][0]["inlineRefs"];
    assert_eq!(refs[0]["channel"], "annotation");
    assert_eq!(refs[0]["definitionId"], refs[1]["definitionId"]);
    assert_eq!(refs[2]["target"]["type"], "chapter");
    assert_eq!(chapter["annotationBodies"].as_object().unwrap().len(), 1);
    assert_eq!(result["toc"][1]["title"], "第 2 章");
    assert!(!result["toc"].to_string().contains("秘密"));
    illustrations::wait_for_upgrade(&client.personal, &book);
    let hidden = client.load_window(&book, &json!({"mode":"chapter","chapterIndex":1}))?;
    assert_eq!(
        hidden["chapters"][0]["titleMetadata"]["source"],
        "generated"
    );
    assert_eq!(hidden["chapters"][0]["paragraphs"][0]["hasHeimu"], true);
    Ok(())
}
