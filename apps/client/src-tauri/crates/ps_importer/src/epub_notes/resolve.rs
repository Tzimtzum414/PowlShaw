use super::*;
#[derive(Default)]
struct Span {
    paragraph: usize,
    bytes: Range<usize>,
    start_utf16: usize,
}
pub(crate) struct Reference<'z> {
    anchor: Range<usize>,
    doc: &'z str,
    fragment: String,
    source: &'z str,
    source_id: Option<String>,
    explicit: Option<&'static str>,
    navigation: Option<&'static str>,
    sup: bool,
    span: Option<Span>,
    image: Option<usize>,
    regions: Vec<usize>,
}
pub(crate) fn references<'z>(
    body: Node,
    source: &'z str,
    entries: &archive::Entries<'z>,
    documents: &HashSet<&str>,
) -> Vec<Reference<'z>> {
    let mut images = HashMap::new();
    for (i, n) in body
        .descendants()
        .filter(|n| matches!(n.tag_name().name(), "image" | "img"))
        .enumerate()
    {
        if let Some(a) = n.ancestors().find(|a| a.has_tag_name("a")) {
            images.insert(a.id(), i);
        }
    }
    body.descendants()
        .filter(|n| n.has_tag_name("a"))
        .filter_map(|a| {
            if a.ancestors().any(excluded) {
                return None;
            }
            let (doc, fragment) = destination(source, a.attribute("href")?, entries)?;
            if !documents.contains(doc)
                || (doc == source
                    && (fragment.is_empty()
                        || a.ancestors().any(|n| identifier(n) == Some(&fragment))))
            {
                return None;
            }
            let explicit = a
                .descendants()
                .chain(a.ancestors())
                .find(|n| noteref(*n))
                .map(|n| kind(n).unwrap_or("footnote"));
            let navigation = a
                .ancestors()
                .find_map(navigation)
                .or_else(|| {
                    a.ancestors()
                        .any(|n| {
                            matches!(n.tag_name().name(), "code" | "pre" | "math")
                                || matches!(role(n), Some("copyright" | "code"))
                        })
                        .then_some("internal_link")
                })
                .or_else(|| reference_id(&fragment).then_some("backlink"));
            let regions = a
                .ancestors()
                .filter(|n| {
                    matches!(
                        n.tag_name().name(),
                        "body"
                            | "div"
                            | "ol"
                            | "ul"
                            | "section"
                            | "nav"
                            | "article"
                            | "table"
                            | "p"
                    )
                })
                .take(16)
                .map(|n| n.range().start)
                .collect();
            Some(Reference {
                anchor: a.range(),
                source,
                source_id: a.ancestors().find_map(identifier).map(str::to_owned),
                explicit,
                navigation,
                doc,
                fragment,
                sup: a
                    .ancestors()
                    .chain(a.descendants())
                    .any(|n| n.has_tag_name("sup")),
                image: images.get(&a.id()).copied(),
                span: None,
                regions,
            })
        })
        .collect()
}
type Position = (usize, usize, usize);
#[derive(Clone)]
pub(super) struct Definition {
    body: String,
    truncated: bool,
    series: String,
    marker: String,
}
impl Definition {
    pub(super) fn new(text: &str, series: String, marker: String) -> Rc<Self> {
        let body: String = text.chars().take(MAX_BODY).collect();
        Rc::new(Self {
            truncated: body.len() < text.len(),
            body,
            series,
            marker,
        })
    }
}
pub(crate) struct Resolved {
    pub chapter: usize,
    pub(crate) paragraph: usize,
    pub(crate) start: usize,
    pub(super) label: String,
    pub(crate) image: Option<usize>,
    pub(crate) point: bool,
    pub(super) kind: &'static str,
    pub(super) doc: String,
    pub(super) fragment: String,
    pub(super) target: Option<Position>,
    pub(super) definition: Option<Rc<Definition>>,
}
impl Resolved {
    pub fn insert(
        &self,
        sink: &Sink,
        spine: &str,
        generation: i64,
        ordinal: usize,
        seen: &mut HashMap<(String, String), String>,
    ) -> Result<()> {
        let book = sink.id;
        let target = self.target.map(|p| p.0);
        let key = target.map(|_| &self.doc);
        let para = self
            .target
            .filter(|_| !self.fragment.is_empty())
            .map(|p| p.1);
        let offset = self.target.filter(|_| para.is_some()).map(|p| p.2);
        let fragment = (!self.fragment.is_empty()).then_some(&self.fragment);
        let mut id = None;
        let mut series = None;
        let mut channel = "navigation";
        let mut presentation = None;
        let source = if self.image.is_some() {
            "image"
        } else if self.point {
            "point"
        } else {
            "text"
        };
        if let Some(def) = &self.definition {
            channel = "annotation";
            presentation = Some(if self.image.is_some() {
                "icon"
            } else if self.kind == "glossary" {
                "term"
            } else if self.label.chars().count() > 12 {
                "phrase"
            } else {
                "marker"
            });
            series = Some(&def.series);
            let identity = (self.doc.clone(), self.fragment.clone());
            if !seen.contains_key(&identity) {
                let name = format!("d{}", seen.len());
                sink.db.prepare_cached("INSERT INTO epub_definitions(book_id,generation,definition_id,document_key,fragment,kind,series_key,normalized_marker,body_text,truncated,target_chapter_key,target_chapter,target_paragraph,target_offset_utf16) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")?.execute(params![book,generation,name,self.doc,fragment,self.kind,series,def.marker,def.body,def.truncated,key,target,para,offset])?;
                seen.insert(identity.clone(), name);
            }
            id = seen.get(&identity);
        }
        sink.db.prepare_cached("INSERT INTO epub_links(book_id,generation,link_id,spine_id,chapter_index,paragraph_index,ordinal,channel,kind,series_key,definition_id,source_kind,start_utf16,end_utf16,image_occurrence,label,presentation,target_document_key,target_fragment,target_chapter_key,target_chapter,target_paragraph,target_offset_utf16) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")?.execute(params![book,generation,format!("l{}-{ordinal}",self.chapter),spine,self.chapter,self.paragraph,ordinal,channel,self.kind,series,id,source,self.start,(!self.point).then(||self.start+self.label.encode_utf16().count()),self.image,self.label,presentation,self.doc,fragment,key,target,para,offset])?;
        Ok(())
    }
}
struct Pending<'z> {
    link: Reference<'z>,
    result: Resolved,
    landing: bool,
}
#[derive(Default)]
pub(crate) struct Notes<'z> {
    pending: Vec<Pending<'z>>,
    markers: markers::Index,
    positions: HashMap<usize, BTreeMap<usize, (usize, usize)>>,
    toc: HashSet<usize>,
    copyright: HashSet<usize>,
    failed: bool,
}
impl<'z> Notes<'z> {
    pub(crate) fn mark_toc(&mut self, chapter: usize) {
        self.toc.insert(chapter);
    }
    pub(crate) fn collect(
        &mut self,
        chapter: usize,
        body: Node,
        mut links: Vec<Reference<'z>>,
        lines: &[String],
        slots: &[ps_reader_host::ImageSlot],
        title: &str,
    ) {
        let mut positions = BTreeMap::new();
        let mut ranges = markers::Ranges::default();
        let mut aligned = false;
        for skip in [true, false] {
            positions.clear();
            ranges = Default::default();
            for l in &mut links {
                l.span = None;
            }
            let mut iter = links.iter_mut().peekable();
            let mut last = None;
            aligned = walk_text(
                body,
                lines,
                skip,
                |node, paragraph, byte, start_utf16, len| {
                    let pos = node.range().start;
                    if last != Some((pos, paragraph)) {
                        positions.insert(pos, (paragraph, start_utf16));
                        ranges.record(node, paragraph, byte);
                        last = Some((pos, paragraph));
                    }
                    while iter.peek().is_some_and(|l| l.anchor.end <= pos) {
                        iter.next();
                    }
                    if let Some(l) = iter.peek_mut().filter(|l| l.anchor.contains(&pos)) {
                        let span = l.span.get_or_insert(Span {
                            paragraph,
                            bytes: byte..byte,
                            start_utf16,
                        });
                        if span.paragraph == paragraph {
                            span.bytes.end = byte + len;
                        }
                    }
                },
            );
            if aligned {
                break;
            }
        }
        if !aligned {
            self.failed = true;
            return;
        }
        let is_toc = |s: &str| {
            let s = s.trim().to_ascii_lowercase();
            matches!(
                s.as_str(),
                "toc"
                    | "目录"
                    | "目錄"
                    | "目次"
                    | "contents"
                    | "table of contents"
                    | "总目录"
                    | "總目錄"
            )
        };
        let copyright = |s: &str| {
            matches!(
                s.trim().to_ascii_lowercase().as_str(),
                "版权页"
                    | "版权"
                    | "版权信息"
                    | "版權頁"
                    | "版權資訊"
                    | "copyright"
                    | "copyright page"
            )
        };
        if copyright(title)
            || lines.first().is_some_and(|s| copyright(s))
            || role(body) == Some("copyright")
        {
            self.copyright.insert(chapter);
        }
        if is_toc(title)
            || lines.first().is_some_and(|s| is_toc(s))
            || body
                .descendants()
                .any(|n| heading_level(n).is_some() && n.text().is_some_and(is_toc))
        {
            self.toc.insert(chapter);
        }
        if !self.copyright.contains(&chapter) && !self.toc.contains(&chapter) {
            self.markers.collect(chapter, title, lines, ranges);
        }
        for mut link in links {
            let (paragraph, start, label, image, point) = if let Some(span) = link.span.take() {
                (
                    span.paragraph,
                    span.start_utf16,
                    lines[span.paragraph][span.bytes].to_owned(),
                    None,
                    false,
                )
            } else if let Some(slot) = link.image.and_then(|i| slots.get(i)) {
                (
                    slot.paragraph,
                    slot.offset_utf16.unwrap_or(0),
                    "※".into(),
                    Some(slot.occurrence),
                    true,
                )
            } else if link.image.is_some() || link.explicit.is_some() {
                let (p, o) = positions
                    .range(link.anchor.end..)
                    .next()
                    .map(|(_, p)| *p)
                    .or_else(|| {
                        lines
                            .last()
                            .map(|s| (lines.len() - 1, s.encode_utf16().count()))
                    })
                    .unwrap_or_default();
                (p, o, "※".into(), None, true)
            } else {
                continue;
            };
            let result = Resolved {
                chapter,
                paragraph,
                start,
                label,
                image,
                point,
                kind: "internal_link",
                doc: link.doc.into(),
                fragment: link.fragment.clone(),
                target: None,
                definition: None,
            };
            self.pending.push(Pending {
                link,
                result,
                landing: false,
            });
        }
        self.positions.insert(chapter, positions);
    }
    pub(crate) fn resolve(
        mut self,
        zip: &mut ZipArchive<&mut File>,
        entries: &archive::Entries<'z>,
        chapters: &HashMap<&str, (usize, &[String])>,
    ) -> Result<(Vec<Resolved>, bool)> {
        let mut wanted: HashMap<&str, HashMap<String, Vec<usize>>> = HashMap::new();
        for (i, p) in self.pending.iter().enumerate() {
            wanted
                .entry(p.link.doc)
                .or_default()
                .entry(p.link.fragment.clone())
                .or_default()
                .push(i);
        }
        let mut valid = HashSet::new();
        for (path, targets) in wanted {
            let Ok(raw) = archive::read(zip, path).and_then(archive::page_xml) else {
                continue;
            };
            let mut repaired = String::new();
            let Ok(doc) = archive::parse_page(&raw, &mut repaired) else {
                continue;
            };
            let body = doc
                .descendants()
                .find(|n| n.has_tag_name("body"))
                .unwrap_or(doc.root_element());
            let mut ids = HashMap::new();
            ids.insert("", Some(body));
            for n in body.descendants().filter(|n| n.is_element()) {
                if let Some(id) = identifier(n).filter(|id| !id.is_empty()) {
                    ids.entry(id).and_modify(|v| *v = None).or_insert(Some(n));
                }
            }
            for (id, refs) in targets {
                let Some(&Some(node)) = ids.get(id.as_str()) else {
                    continue;
                };
                if node.ancestors().any(excluded) {
                    continue;
                }
                let position = chapters.get(path).and_then(|&(c, lines)| {
                    if id.is_empty() {
                        return Some((c, 0, 0));
                    }
                    let pos = self
                        .positions
                        .get(&c)?
                        .range(node.range().start..)
                        .next()
                        .map(|(_, p)| *p)
                        .or_else(|| {
                            lines
                                .last()
                                .map(|s| (lines.len() - 1, s.encode_utf16().count()))
                        })?;
                    Some((c, pos.0, pos.1))
                });
                let heading = heading_level(node).is_some()
                    || node.ancestors().any(|n| heading_level(n).is_some())
                    || node
                        .first_element_child()
                        .is_some_and(|n| heading_level(n).is_some());
                let landing = position.is_some_and(|(_, p, o)| heading || p == 0 && o == 0);
                let auxiliary = id.is_empty() && !chapters.contains_key(path);
                let semantic = node
                    .ancestors()
                    .find_map(kind)
                    .or_else(|| conventional(&id))
                    .or_else(|| {
                        if !auxiliary {
                            return None;
                        }
                        let mut items = body.descendants().filter(|n| {
                            matches!(n.tag_name().name(), "aside" | "li") || kind(*n).is_some()
                        });
                        let item = items.next()?;
                        if items.next().is_none() {
                            kind(item).or(Some("footnote"))
                        } else {
                            None
                        }
                    });
                let blocked = node.ancestors().any(|n| {
                    matches!(n.tag_name().name(), "pre" | "code" | "math")
                        || matches!(role(n), Some("code" | "toc" | "copyright"))
                }) || position
                    .is_some_and(|(c, _, _)| self.toc.contains(&c) || self.copyright.contains(&c));
                let origins: HashSet<_> = refs
                    .iter()
                    .filter_map(|i| {
                        let l = &self.pending[*i].link;
                        Some((l.source, l.source_id.clone()?))
                    })
                    .collect();
                let mut definition = None;
                for i in refs {
                    let p = &mut self.pending[i];
                    let r = &mut p.result;
                    let l = &p.link;
                    r.target = position;
                    p.landing = landing;
                    valid.insert(i);
                    if let Some(k) = l
                        .navigation
                        .or_else(|| backlink(&r.label).then_some("backlink"))
                    {
                        r.kind = k;
                        continue;
                    }
                    if self.toc.contains(&r.chapter)
                        || self.copyright.contains(&r.chapter)
                        || blocked
                        || (id.is_empty() && position.is_some() && l.explicit.is_none())
                        || (heading && !auxiliary)
                        || node.has_attribute("href")
                        || r.label.starts_with("参见")
                        || r.label.starts_with("另见")
                    {
                        continue;
                    }
                    let corroborated = l.sup
                        && (matches!(node.tag_name().name(), "aside" | "li")
                            || node.descendants().any(|a| {
                                a.attribute("href")
                                    .and_then(|h| destination(path, h, entries))
                                    .is_some_and(|d| origins.contains(&d))
                            }));
                    let k = l.explicit.or(semantic).or_else(|| {
                        (corroborated
                            || r.label.contains(['注', '註'])
                                && r.label.chars().any(|c| c.is_ascii_digit()))
                        .then_some("footnote")
                    });
                    let Some(k) = k else { continue };
                    if definition.is_none() {
                        let mut target = node;
                        let mut follow = false;
                        if matches!(node.tag_name().name(), "a" | "span")
                            && !node.has_attribute("href")
                        {
                            let parent = node.ancestors().skip(1).find(|n| {
                                matches!(n.tag_name().name(), "p" | "li" | "aside" | "dd")
                            });
                            target = parent.unwrap_or(node);
                            follow = !target.descendants().any(|n| {
                                n.is_text() && !n.text().unwrap_or_default().trim().is_empty()
                            });
                        }
                        let mut text =
                            note_text(target, path, entries, &origins).unwrap_or_default();
                        if follow {
                            for next in target.next_siblings().skip(1).filter(|n| n.is_element()) {
                                if heading_level(next).is_some()
                                    || identifier(next).is_some()
                                    || !matches!(
                                        next.tag_name().name(),
                                        "p" | "blockquote" | "div" | "dd" | "aside" | "li"
                                    )
                                    || next.descendants().any(|n| {
                                        identifier(n).is_some_and(|id| conventional(id).is_some())
                                    })
                                {
                                    break;
                                }
                                if let Some(s) = note_text(next, path, entries, &origins) {
                                    if !text.is_empty() {
                                        text.push_str("\n\n");
                                    }
                                    text.push_str(&s);
                                }
                                if text.len() > MAX_BODY * 4 {
                                    break;
                                }
                            }
                        }
                        if !text.is_empty() {
                            definition = Some(Definition::new(
                                &text,
                                format!("{path}:{k}"),
                                r.label.clone(),
                            ));
                        }
                    }
                    if let Some(def) = &definition {
                        r.definition = Some(def.clone());
                        r.kind = k;
                    }
                }
            }
        }
        let mut stats = HashMap::<(usize, usize), (usize, HashSet<usize>)>::new();
        let mut chapter_totals = HashMap::<usize, usize>::new();
        for &i in &valid {
            let p = &self.pending[i];
            *chapter_totals.entry(p.result.chapter).or_default() += 1;
            for &region in &p.link.regions {
                let (total, distinct) = stats.entry((p.result.chapter, region)).or_default();
                *total += 1;
                if p.landing
                    && let Some((chapter, _, _)) = p.result.target
                {
                    distinct.insert(chapter);
                }
            }
        }
        // Keep inferred TOC scoped to the actual navigation region so mixed
        // chapters with an embedded nav block never swallow prose footnotes.
        let toc_regions: HashSet<(usize, usize)> = stats
            .iter()
            .filter_map(|(&(chapter, region), (n, unique))| {
                (*n >= 4 && unique.len() * 10 >= n * 7).then_some((chapter, region))
            })
            .collect();
        // Only classify the entire chapter as TOC when a single TOC region covers
        // at least 80% of all links in the chapter (pure TOC pages).
        self.toc
            .extend(stats.iter().filter_map(|(&(chapter, region), (n, _))| {
                let all = chapter_totals.get(&chapter).copied().unwrap_or(0);
                (toc_regions.contains(&(chapter, region)) && all > 0 && n * 10 >= all * 8)
                    .then_some(chapter)
            }));
        let mut resolved = vec![];
        let mut counts = HashMap::<(usize, bool), usize>::new();
        for (i, p) in self.pending.into_iter().enumerate() {
            if !valid.contains(&i) {
                continue;
            }
            let in_toc_region = p
                .link
                .regions
                .iter()
                .any(|&region| toc_regions.contains(&(p.result.chapter, region)));
            let mut r = p.result;
            let explicit_note_outside_toc =
                p.link.explicit.is_some() && r.definition.is_some() && !in_toc_region;
            if (in_toc_region || self.toc.contains(&r.chapter)) && !explicit_note_outside_toc {
                if r.kind != "page_reference" && r.kind != "index_reference" {
                    r.kind = "toc";
                }
                r.definition = None;
            }
            let count = counts
                .entry((r.chapter, r.definition.is_some()))
                .or_default();
            if *count < MAX_REFERENCES {
                *count += 1;
                resolved.push(r);
            }
        }
        self.markers.resolve(chapters, &self.toc, &mut resolved);
        resolved.sort_by_key(|r| (r.chapter, r.paragraph, r.start));
        Ok((resolved, !self.failed))
    }
}
