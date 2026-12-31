//! Presentation is a sidecar. Never replace text or recompute mark offsets.
use super::*;
use crate::{archive::Entries, publisher_fonts::Fonts, publisher_styles::Sheet};
use roxmltree::{Document, Node};
use serde_json::{Value as V, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use zip::ZipArchive;

fn viewport(root: Node) -> Option<V> {
    let s = root
        .descendants()
        .find(|n| n.has_tag_name("meta") && n.attribute("name") == Some("viewport"))?
        .attribute("content")?;
    let dimension = |key| {
        s.split([',', ';'])
            .filter_map(|s| s.split_once('='))
            .find(|(k, _)| k.trim() == key)?
            .1
            .trim()
            .parse::<usize>()
            .ok()
            .filter(|n| (64..=8192).contains(n))
    };
    Some(json!({"width":dimension("width")?,"height":dimension("height")?}))
}

pub(super) struct Publisher<'a> {
    fonts: Fonts<'a>,
    sheets: HashSet<&'a str>,
    ids: HashMap<String, String>,
    styles: V,
    css_budget: usize,
    data_budget: usize,
}
impl<'a> Publisher<'a> {
    pub fn new(doc: &Document, opf: &str, entries: &Entries<'a>) -> Self {
        let mut fonts = Fonts::default();
        let mut sheets = HashSet::new();
        for n in doc.descendants().filter(|n| {
            n.has_tag_name("item") && n.parent().is_some_and(|p| p.has_tag_name("manifest"))
        }) {
            let Some(path) = n.attribute("href").and_then(|s| entries.resolve(opf, s)) else {
                continue;
            };
            match n
                .attribute("media-type")
                .unwrap_or_default()
                .to_ascii_lowercase()
                .as_str()
            {
                "text/css" => {
                    sheets.insert(path);
                }
                "font/ttf"
                | "font/otf"
                | "font/woff"
                | "font/woff2"
                | "application/font-sfnt"
                | "application/vnd.ms-opentype"
                | "application/x-font-ttf"
                | "application/x-font-opentype"
                | "application/font-woff"
                | "application/octet-stream" => {
                    fonts.allowed.insert(path);
                }
                _ => {}
            }
        }
        Self {
            fonts,
            sheets,
            ids: HashMap::new(),
            styles: json!({}),
            css_budget: 128 << 20,
            data_budget: 32 << 20,
        }
    }
    fn intern(&mut self, mut style: V) -> Option<String> {
        let obj = style.as_object_mut()?;
        obj.remove("_family");
        obj.remove("_box");
        if obj.is_empty() {
            return None;
        }
        let key = style.to_string();
        if let Some(id) = self.ids.get(&key) {
            return Some(id.clone());
        }
        if self.ids.len() >= 4096 {
            return None;
        }
        let id = format!("s{}", self.ids.len());
        self.ids.insert(key, id.clone());
        self.styles[&id] = style;
        Some(id)
    }
    pub fn chapter(
        &mut self,
        z: &mut ZipArchive<&mut File>,
        entries: &Entries<'a>,
        body: Node,
        key: &str,
        lines: &[String],
        fixed: bool,
    ) -> Option<(String, bool)> {
        let root = body.document().root_element();
        let canvas = fixed.then(|| viewport(root)).flatten();
        if lines.len() > 65536 || body.range().len() > 8 << 20 || self.data_budget == 0 {
            return None;
        }
        let mut sheet = Sheet::load(
            root,
            key,
            entries,
            z,
            &mut self.fonts,
            &self.sheets,
            &mut self.css_budget,
        );
        let mut paragraphs = json!({});
        let mut positions = Positions::default();
        let mut stack = Vec::new();
        // Carry the preceding stored character with each UTF-16 offset.
        // This keeps verse alignment linear even for very long single lines.
        let mut chars = lines.iter().enumerate().flat_map(|(i, line)| {
            let mut offset = 0;
            let mut after_break = false;
            line.chars().filter_map(move |c| {
                let at = offset;
                offset += c.len_utf16();
                let has_break = after_break;
                after_break = c == '\n' || has_break && c.is_whitespace();
                (!c.is_whitespace()).then_some((i, at, c, has_break))
            })
        });
        let mut image = lines.iter().enumerate().filter(|(_, s)| s.is_empty());
        let mut current = None;
        let mut pending = false;
        let mut records = 0usize;
        let mut base = json!({});
        if root != body {
            base = sheet.compute(root, &base)?
        }
        let mut skip = None;
        for n in body.descendants() {
            if skip.is_some_and(|end| n.range().start < end) {
                continue;
            }
            while stack
                .last()
                .is_some_and(|(end, _, _, _)| *end <= n.range().start)
            {
                stack.pop();
            }
            if stack.len() > 64 || records > 32768 {
                return None;
            }
            if n.is_element() {
                let tag = n.tag_name().name();
                if matches!(
                    tag,
                    "script" | "template" | "style" | "rt" | "rp" | "rtc" | "noscript"
                ) {
                    skip = Some(n.range().end);
                    continue;
                }
                let parent = stack.last().map_or(&base, |(_, v, _, _)| v);
                let style = sheet.compute(n, parent)?;
                let id = self.intern(style.clone());
                let block = if matches!(
                    tag,
                    "p" | "div"
                        | "section"
                        | "article"
                        | "blockquote"
                        | "body"
                        | "li"
                        | "h1"
                        | "h2"
                        | "h3"
                        | "h4"
                        | "h5"
                        | "h6"
                        | "pre"
                        | "td"
                        | "th"
                        | "figcaption"
                        | "address"
                        | "img"
                        | "image"
                ) {
                    id.clone()
                } else {
                    stack
                        .last()
                        .and_then(|(_, _, v, _): &(_, _, Option<String>, _)| v.clone())
                };
                if canvas.is_some()
                    && matches!(tag, "img" | "image")
                    && let Some((i, _)) = image.next()
                {
                    positions.record(
                        i,
                        stack
                            .iter()
                            .map(|(end, s, _, _)| (*end, s))
                            .chain([(n.range().end, &style)]),
                    );
                }
                stack.push((n.range().end, style, block, id));
                continue;
            }
            if !n.is_text() {
                continue;
            }
            let (_, style, block, id) = stack.last()?;
            let preserve = matches!(style["whiteSpace"].as_str(), Some("pre-wrap" | "pre-line"));
            let mut run = None;
            let mut recorded = None;
            for c in n.text()?.chars() {
                if c.is_whitespace() {
                    if preserve && c == '\n' {
                        pending = true;
                        run = None
                    }
                    continue;
                }
                let (i, offset, expected, has_break) = chars.next()?;
                if c != expected {
                    return None;
                }
                if canvas.is_some() && recorded != Some(i) {
                    positions.record(i, stack.iter().map(|(end, s, _, _)| (*end, s)));
                    recorded = Some(i);
                }
                if current != Some(i) {
                    current = Some(i);
                    pending = false;
                    run = None;
                    let p = json!({"styleId":block,"runs":[],"breaks":[]});
                    paragraphs[i.to_string()] = p;
                }
                if pending {
                    if !has_break {
                        paragraphs[i.to_string()]["breaks"]
                            .as_array_mut()?
                            .push(json!(offset));
                        records += 1
                    }
                    pending = false;
                }
                if id != block && id.is_some() {
                    let runs = paragraphs[i.to_string()]["runs"].as_array_mut()?;
                    if run.is_none() {
                        if runs.len() >= 2048 {
                            return None;
                        }
                        runs.push(json!({"start":offset,"styleId":id}));
                        records += 1;
                        run = Some(());
                    }
                    runs.last_mut()?["end"] = json!(offset + c.len_utf16());
                }
                if records > 32768 {
                    return None;
                }
            }
        }
        if chars.next().is_some() {
            return None;
        }
        let mut layout = positions.finish(canvas, &mut paragraphs, lines.len());
        paragraphs.as_object_mut()?.retain(|_, v| {
            !v["styleId"].is_null()
                || !v["box"].is_null()
                || ["runs", "breaks"]
                    .iter()
                    .any(|k| v[k].as_array().is_some_and(|a| !a.is_empty()))
        });
        let styled = !paragraphs.as_object()?.is_empty()
            || !layout["fixedFlow"].is_null()
            || !layout["canvas"].is_null();
        layout["paragraphs"] = paragraphs;
        let data = layout.to_string();
        if data.len() > 4 << 20 || data.len() > self.data_budget {
            return None;
        }
        self.data_budget -= data.len();
        Some((data, styled))
    }
    pub fn finish(self, has_styles: bool, incomplete: bool) -> Presentation {
        let fonts: Vec<_> = self
            .fonts
            .resources
            .into_iter()
            .map(|(path, digest)| (path.to_owned(), digest))
            .collect();
        let refs = (0..fonts.len())
            .map(|i| format!("f{i}"))
            .collect::<Vec<_>>();
        let flow = if incomplete {
            "partial_unavailable"
        } else if has_styles {
            "restored"
        } else {
            "no_styles"
        };
        let manifest =
            json!({"_flow":flow,"_inline":2,"version":1,"styles":self.styles,"fontRefs":refs})
                .to_string();
        Presentation { fonts, manifest }
    }
}

pub(super) struct Presentation {
    fonts: Vec<(String, String)>,
    manifest: String,
}
impl Presentation {
    pub fn matches(&self, sink: &Sink) -> Result<bool> {
        Ok(sink.db.query_row("SELECT EXISTS(SELECT 1 FROM publisher_books WHERE book_id=? AND version=1 AND manifest=?)",params![sink.id,self.manifest],|r|r.get(0))?)
    }
    pub fn save(&self, sink: &Sink) -> Result<()> {
        sink.db
            .execute("DELETE FROM publisher_fonts WHERE book_id=?", [sink.id])?;
        for (i, (path, digest)) in self.fonts.iter().enumerate() {
            sink.db.execute(
                "INSERT INTO publisher_fonts VALUES(?,?,?,?)",
                params![sink.id, format!("f{i}"), path, digest],
            )?;
        }
        sink.db.execute(
            "INSERT OR REPLACE INTO publisher_books VALUES(?,1,?)",
            params![sink.id, self.manifest],
        )?;
        Ok(())
    }
}

// A source element owns one rectangle, even when its contents span several
// stored paragraphs. Nested, fragmented or mixed coordinate systems reflow.
#[derive(Default)]
struct Positions {
    owners: BTreeMap<usize, usize>,
    boxes: HashMap<usize, V>,
    complex: bool,
}
impl Positions {
    fn record<'s>(&mut self, index: usize, stack: impl Iterator<Item = (usize, &'s V)>) {
        let mut boxes = stack.filter(|(_, style)| !style["_box"].is_null());
        let (owner, rect) = if let Some((end, style)) = boxes.next() {
            self.complex |= boxes.next().is_some();
            (end, &style["_box"])
        } else {
            (0, &V::Null)
        };
        self.complex |= self
            .owners
            .insert(index, owner)
            .is_some_and(|prev| prev != owner);
        if owner != 0 {
            self.boxes.entry(owner).or_insert_with(|| rect.clone());
        }
    }

    fn finish(self, canvas: Option<V>, paragraphs: &mut V, count: usize) -> V {
        let Some(canvas) = canvas else {
            return json!({});
        };
        if self.complex || self.owners.len() != count || self.owners.values().any(|&v| v == 0) {
            return json!({});
        }
        let mut groups = Vec::<V>::new();
        let mut last = None;
        for (index, owner) in self.owners {
            if last == Some(owner) {
                groups.last_mut().unwrap()["endExclusive"] = json!(index + 1);
            } else {
                groups.push(json!({"start":index,"endExclusive":index+1,"box":self.boxes[&owner]}));
                last = Some(owner);
            }
        }
        if groups.len() != self.boxes.len() {
            return json!({});
        }
        if groups.len() != count {
            // Older readers see plain flow, never an absolute first paragraph
            // superimposed on its unpositioned siblings.
            return json!({"fixedFlow":{"canvas":canvas,"containers":groups}});
        }
        for group in groups {
            paragraphs[group["start"].to_string()]["box"] = group["box"].clone();
        }
        json!({"canvas":canvas})
    }
}
