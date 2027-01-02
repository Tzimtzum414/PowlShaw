//! E01–E04. Check the imported reader catalog independently of physical spine order.
use anyhow::Result;
use ps_db::{Partition, ReaderTocNode, content::read_chapter_content, read_reader_catalog};
use ps_importer::{Mode, import};
use std::{fs::File, io::Write, path::Path};
use zip::{ZipWriter, write::SimpleFileOptions};

const PROSE: &str = "我们撰写本书，只献给你们——教义与学识的宠儿。请在清晨打开这本书。";

fn epub(path: &Path, pages: &[String], nav: Option<&str>, ncx: Option<&str>) -> Result<()> {
    let mut z = ZipWriter::new(File::create(path)?);
    let opt = SimpleFileOptions::default();
    let mut manifest = String::new();
    let mut spine = String::new();
    z.start_file("META-INF/container.xml", opt)?;
    write!(z, "<container><rootfile full-path='book.opf'/></container>")?;
    for (i, page) in pages.iter().enumerate() {
        let props = if page.contains("epub:type='toc'") {
            " properties='nav'"
        } else {
            ""
        };
        manifest.push_str(&format!(
            "<item id='p{i}' href='p{i}.xhtml' media-type='application/xhtml+xml'{props}/>"
        ));
        spine.push_str(&format!("<itemref idref='p{i}'/>"));
        z.start_file(format!("p{i}.xhtml"), opt)?;
        write!(
            z,
            "<html xmlns='http://www.w3.org/1999/xhtml' xmlns:epub='http://www.idpf.org/2007/ops'><body>{page}</body></html>"
        )?;
    }
    if let Some(items) = nav {
        manifest.push_str(
            "<item id='nav' properties='nav' href='nav.xhtml' media-type='application/xhtml+xml'/>",
        );
        z.start_file("nav.xhtml", opt)?;
        write!(
            z,
            "<html xmlns='http://www.w3.org/1999/xhtml' xmlns:epub='http://www.idpf.org/2007/ops'><body><nav epub:type='toc'><ol>{items}</ol></nav></body></html>"
        )?;
    }
    let toc = if let Some(points) = ncx {
        manifest.push_str("<item id='ncx' media-type='application/x-dtbncx+xml' href='toc.ncx'/>");
        z.start_file("toc.ncx", opt)?;
        write!(
            z,
            "<ncx xmlns='http://www.daisy.org/z3986/2005/ncx/'><navMap>{points}</navMap></ncx>"
        )?;
        " toc='ncx'"
    } else {
        ""
    };
    z.start_file("book.opf", opt)?;
    write!(
        z,
        "<package><manifest>{manifest}</manifest><spine{toc}>{spine}</spine></package>"
    )?;
    z.finish()?;
    Ok(())
}

fn physical_index(n: &ReaderTocNode) -> Option<usize> {
    n.target
        .as_ref()
        .map(|t| usize::try_from(t.chapter_index).expect("negative target"))
}

fn catalog(p: &Partition, book: &str, expected_chapters: usize) -> Result<Vec<ReaderTocNode>> {
    let current = read_reader_catalog(&p.db, book)?.expect("missing catalog");
    assert_eq!(current.version, 1);
    assert_eq!(current.chapter_count, expected_chapters as i64);
    let nodes = current.nodes;
    let count: usize = p.db.query_row(
        "SELECT node_count FROM reader_catalog_state WHERE book_id=?",
        [book],
        |r| r.get(0),
    )?;
    assert_eq!(nodes.len(), count);
    assert_eq!(
        nodes.iter().filter(|n| n.count_as_chapter).count(),
        expected_chapters
    );
    for (i, node) in nodes.iter().enumerate() {
        assert_eq!(node.order, i as i64);
        if let Some(t) = &node.target {
            assert_eq!(t.chapter_key, format!("p{}.xhtml", t.chapter_index));
        }
        if let Some(parent) = &node.parent_id {
            let ancestor = nodes[..i]
                .iter()
                .rev()
                .find(|a| a.depth < node.depth)
                .expect("missing parent");
            assert_eq!(&ancestor.id, parent, "{node:?}");
            assert_eq!(ancestor.depth + 1, node.depth);
        } else {
            assert_eq!(node.depth, 0);
        }
    }
    Ok(nodes)
}

fn item(i: usize, title: &str) -> String {
    format!("<li><a href='p{i}.xhtml'>{title}</a></li>")
}

#[test]
fn e01_printed_contents_are_navigation_and_never_notes() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("print.epub");
    let mut pages = Vec::new();
    let mut print = String::from("<h1>Table of Contents</h1>");
    let mut nav = String::new();
    for (i, title) in ["封面", "关于本书", "声明", "正文", "Table of Contents"]
        .iter()
        .enumerate()
    {
        pages.push(format!("<h1>{title}</h1><p>卷前页{i}</p>"));
        nav.push_str(&item(i, title));
        print.push_str(&format!("<p><a href='p{i}.xhtml'>{title}</a></p>"));
    }
    for n in 1..=26 {
        let i = pages.len();
        let title = format!("第{n}章 山路");
        nav.push_str(&item(i, &title));
        pages.push(format!(
            "<h1 id='top'>{title}</h1><p>行人走到第{n}个路口。</p>"
        ));
        print.push_str(&if n % 2 == 0 {
            format!("<p><span>{n}. </span><a href='p{i}.xhtml#top'>{title}</a></p>")
        } else {
            format!("<div><p><a href='p{i}.xhtml#top'>{n}</a> {title}</p></div>")
        });
    }
    pages[4] = print;
    epub(&path, &pages, Some(&nav), None)?;
    let mut p = Partition::open(dir.path(), "device")?;
    let id = import(&mut p, &path, Mode::Link)?;
    let (annotations, definitions): (usize, usize) = p.db.query_row(
        "SELECT (SELECT count(*) FROM epub_links WHERE book_id=?1 AND channel='annotation'),
                (SELECT count(*) FROM epub_definitions WHERE book_id=?1)",
        [&id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    assert_eq!((annotations, definitions), (0, 0));
    let nodes = catalog(&p, &id, 26)?;
    assert!(
        nodes
            .iter()
            .all(|n| physical_index(n) != Some(4) && n.title != "Table of Contents")
    );
    let front = nodes
        .iter()
        .find(|n| n.kind == "frontmatter")
        .expect("front group");
    assert!(front.default_collapsed);
    for (index, role) in ["cover", "about", "copyright"].into_iter().enumerate() {
        assert!(nodes.iter().any(|n| physical_index(n) == Some(index)
            && n.parent_id.as_ref() == Some(&front.id)
            && n.kind == role));
    }
    let chapters = nodes
        .iter()
        .filter(|n| n.count_as_chapter)
        .collect::<Vec<_>>();
    for (i, node) in chapters.iter().enumerate() {
        assert_eq!(node.title, format!("第{}章 山路", i + 1));
        assert_eq!(physical_index(node), Some(i + 5));
        assert_eq!(
            nodes
                .iter()
                .filter(|n| physical_index(n) == physical_index(node))
                .count(),
            1
        );
    }
    Ok(())
}

#[test]
fn e02_nested_fragment_only_targets_are_positions_in_the_same_document() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("nested.epub");
    let page = "<nav epub:type='toc'><ol><li><a href='#a'>第一章</a><ol>\
        <li><a href='#b'>第一节</a><ol><li><a href='#c'>细目</a></li></ol></li>\
        <li><a href='#d'>第二节</a></li></ol></li></ol></nav>\
        <h1 id='a'>第一章</h1><p>起首</p><h2 id='b'>第一节</h2>\
        <p>𠮷前<span id='c'>细目原文</span></p><h2 id='d'>第二节</h2><p>尾声</p>";
    epub(&path, &[page.into()], None, None)?;
    let mut p = Partition::open(dir.path(), "device")?;
    let book = import(&mut p, &path, Mode::Link)?;
    let nodes = catalog(&p, &book, 1)?;
    assert_eq!(nodes.len(), 4);
    let content = read_chapter_content(&p.db, &format!("{book}-0"))?;
    for (i, (title, fragment, parent, paragraph, offset)) in [
        ("第一章", "a", None, "第一章", 0),
        ("第一节", "b", Some(0usize), "第一节", 0),
        ("细目", "c", Some(1), "𠮷前细目原文", 3),
        ("第二节", "d", Some(0), "第二节", 0),
    ]
    .into_iter()
    .enumerate()
    {
        let node = &nodes[i];
        assert_eq!(node.title, title);
        assert_eq!(node.parent_id.as_ref(), parent.map(|j| &nodes[j].id));
        assert_eq!(physical_index(node), Some(0));
        assert_eq!(node.fragment.as_deref(), Some(fragment));
        let dest = node.target.as_ref().expect("unresolved target");
        let target = usize::try_from(dest.paragraph_index.expect("unresolved fragment"))?;
        assert_eq!(content.paragraphs[target], paragraph);
        assert_eq!(dest.start_utf16.unwrap_or_default(), offset);
        if i > 0 {
            assert!(dest.paragraph_index > nodes[i - 1].target.as_ref().unwrap().paragraph_index);
        }
    }
    Ok(())
}

#[test]
fn e03_expanding_sections_does_not_change_the_125_physical_items() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("split.epub");
    let mut pages = Vec::new();
    let mut nav = String::new();
    for chapter in 1..=25 {
        let i = pages.len();
        let title = format!("第{chapter}章 远行");
        nav.push_str(&format!("<li><a href='p{i}.xhtml'>{title}</a><ol>"));
        pages.push(format!("<h1>{title}</h1><p>启程。</p>"));
        for section in 1..=2 {
            let title = format!("第{section}节");
            nav.push_str(&item(pages.len(), &title));
            pages.push(format!("<h2>{title}</h2><p>山间的小径。</p>"));
            pages.push(format!("<p>{PROSE}</p>"));
        }
        nav.push_str("</ol></li>");
    }
    epub(&path, &pages, Some(&nav), None)?;
    let mut p = Partition::open(dir.path(), "device")?;
    let id = import(&mut p, &path, Mode::Link)?;
    let physical =
        p.db.prepare("SELECT ordinal,href FROM spine_items WHERE book_id=? ORDER BY ordinal")?
            .query_map([&id], |r| {
                Ok((r.get::<_, usize>(0)?, r.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
    assert_eq!(physical.len(), 125);
    for (i, (ordinal, href)) in physical.iter().enumerate() {
        assert_eq!(*ordinal, i);
        assert_eq!(href, &format!("p{i}.xhtml"));
    }
    let expanded = catalog(&p, &id, 25)?;
    let roots = expanded
        .iter()
        .filter(|n| n.parent_id.is_none())
        .collect::<Vec<_>>();
    assert_eq!(roots.len(), 25);
    // Opening a single chapter exposes both subsection destinations and no
    // children of another chapter. Continuation pages need no extra nodes.
    let open = &roots[12].id;
    let visible = expanded
        .iter()
        .filter(|n| n.parent_id.is_none() || n.parent_id.as_ref() == Some(open))
        .filter_map(physical_index)
        .collect::<Vec<_>>();
    assert!(visible.contains(&61) && visible.contains(&63));
    assert!(!visible.contains(&56) && !visible.contains(&66));
    for (chapter, root) in roots.into_iter().enumerate() {
        assert!(root.count_as_chapter, "{root:?}");
        assert_eq!(physical_index(root), Some(chapter * 5));
        let sections = expanded
            .iter()
            .filter(|n| n.parent_id.as_ref() == Some(&root.id) && n.title.ends_with('节'))
            .map(|n| (physical_index(n), n.count_as_chapter))
            .collect::<Vec<_>>();
        assert_eq!(
            sections,
            [
                (Some(chapter * 5 + 1), false),
                (Some(chapter * 5 + 3), false)
            ]
        );
    }
    for n in &expanded {
        assert!(!n.title.contains("我们撰写本书"));
        if n.title_source == "continuation" {
            let parent = expanded
                .iter()
                .find(|p| Some(&p.id) == n.parent_id.as_ref())
                .unwrap();
            assert_eq!(n.title, format!("{}（续）", parent.title));
            assert!(!n.count_as_chapter);
        }
    }
    Ok(())
}

#[test]
fn e03_flat_titles_infer_sections_only_when_chapter_anchors_exist() -> Result<()> {
    for (titles, parents) in [
        (
            vec![
                "第一章 凯特尔",
                "二",
                "第二章 贺克玛",
                "四",
                "五",
                "六",
                "第三章 比纳",
                "八",
            ],
            vec![
                None,
                Some(0usize),
                None,
                Some(2),
                Some(2),
                Some(2),
                None,
                Some(6),
            ],
        ),
        (vec!["一", "二", "三"], vec![None, None, None]),
    ] {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("numbers.epub");
        let pages = titles
            .iter()
            .map(|t| format!("<h1>{t}</h1><p>章节内文。</p>"))
            .collect::<Vec<_>>();
        let nav = titles
            .iter()
            .enumerate()
            .map(|(i, t)| item(i, t))
            .collect::<String>();
        epub(&path, &pages, Some(&nav), None)?;
        let mut p = Partition::open(dir.path(), "device")?;
        let id = import(&mut p, &path, Mode::Link)?;
        let nodes = catalog(&p, &id, 3)?;
        assert_eq!(nodes.len(), titles.len());
        for (i, n) in nodes.iter().enumerate() {
            assert_eq!(n.title, titles[i]);
            assert_eq!(physical_index(n), Some(i));
            assert_eq!(n.parent_id.as_ref(), parents[i].map(|j| &nodes[j].id));
            assert_eq!(n.count_as_chapter, parents[i].is_none());
        }
    }
    Ok(())
}

#[test]
fn e03_incomplete_nav_is_supplemented_by_ncx_without_duplicating_targets() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("partial.epub");
    let titles = ["第一章 东", "第二章 南", "第三章 西"];
    let nav = item(0, titles[0]) + &item(2, titles[2]);
    let ncx=titles.iter().enumerate().map(|(i,t)|format!(
        "<navPoint id='n{i}' playOrder='{}'><navLabel><text>{t}</text></navLabel><content src='p{i}.xhtml'/></navPoint>",i+1
    )).collect::<String>();
    let partial_pages: [String; 3] =
        std::array::from_fn(|_| "<p>未标明章节名的正文。</p>".to_string());
    epub(&path, &partial_pages, Some(&nav), Some(&ncx))?;
    let mut p = Partition::open(dir.path(), "device")?;
    let id = import(&mut p, &path, Mode::Link)?;
    let nodes = catalog(&p, &id, 3)?;
    assert_eq!(nodes.len(), 3);
    for (i, n) in nodes.iter().enumerate() {
        assert_eq!(physical_index(n), Some(i));
        assert_eq!(n.title, titles[i]);
    }
    Ok(())
}

// One uncompressed PalmDOC text record and the end record, following format_mobi.rs.
fn mobi() -> Vec<u8> {
    let html = format!("<html><body><p>{PROSE}</p></body></html>");
    let mut header = [0u8; 248];
    header[1] = 1;
    header[4..8].copy_from_slice(&(html.len() as u32).to_be_bytes());
    header[9] = 1;
    header[10..12].copy_from_slice(&4096u16.to_be_bytes());
    header[16..20].copy_from_slice(b"MOBI");
    header[20..24].copy_from_slice(&228u32.to_be_bytes());
    header[28..32].copy_from_slice(&65001u32.to_be_bytes());
    header[84..88].copy_from_slice(&244u32.to_be_bytes());
    header[88..92].copy_from_slice(&4u32.to_be_bytes());
    header[244..].copy_from_slice(b"Book");
    let mut bytes = vec![0; 78 + 3 * 8];
    bytes[60..68].copy_from_slice(b"BOOKMOBI");
    bytes[77] = 3;
    for (i, record) in [header.as_slice(), html.as_bytes(), &[0; 4]]
        .iter()
        .enumerate()
    {
        let offset = bytes.len() as u32;
        bytes[78 + i * 8..82 + i * 8].copy_from_slice(&offset.to_be_bytes());
        bytes.extend_from_slice(record);
    }
    bytes
}

#[test]
fn e04_unheaded_dedication_keeps_prose_out_of_every_title() -> Result<()> {
    for ext in ["epub", "txt", "md", "mobi"] {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join(format!("volume.{ext}"));
        match ext {
            "epub" => epub(&path, &[format!("<p>{PROSE}</p>")], None, None)?,
            "mobi" => std::fs::write(&path, mobi())?,
            _ => std::fs::write(&path, PROSE)?,
        }
        let mut p = Partition::open(dir.path(), "device")?;
        let id = import(&mut p, &path, Mode::Copy)?;
        let (spine, title, navigation): (String, String, String) = p.db.query_row(
            "SELECT id,title,json_extract(title_meta_json,'$.navigationTitle')
             FROM spine_items WHERE book_id=? AND ordinal=0",
            [&id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        assert!(
            read_chapter_content(&p.db, &spine)?
                .paragraphs
                .join("")
                .contains(PROSE),
            "{ext}"
        );
        let neutral = |title: &str| {
            assert!(
                !title.trim().is_empty() && !title.contains("我们撰写"),
                "{ext}: {title}"
            );
            assert!(
                title
                    .chars()
                    .any(|c| c.is_numeric() || "一二三".contains(c))
                    || title.contains("续页"),
                "{ext}: {title}"
            );
        };
        neutral(&title);
        neutral(&navigation);
        assert_eq!(title, "未命名章节 1", "{ext}");
        assert_eq!(navigation, title, "{ext}");
        let mut stmt =
            p.db.prepare("SELECT title FROM reader_toc_nodes WHERE book_id=?")?;
        for row in stmt.query_map([&id], |r| r.get::<_, String>(0))? {
            neutral(&row?);
        }
    }
    Ok(())
}
