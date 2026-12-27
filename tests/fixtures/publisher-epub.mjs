// Local QA fixture. Build from the same open fonts as the app, without
// checking a second copy of any font or a binary EPUB into the repository.
import { createRequire } from "node:module";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const web = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const { zipSync, strToU8 } = web("fflate");
const output = process.argv[2] ?? ".scratch/wp-03";
const page = (title, body, head = "") =>
  strToU8(`<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh" xml:lang="zh">
<head><title>${title}</title><link rel="stylesheet" type="text/css" href="style.css"/>${head}</head><body>${body}</body></html>`);
const sample = zipSync(
  {
    mimetype: [strToU8("application/epub+zip"), { level: 0 }],
    "META-INF/container.xml": strToU8(
      '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
    "book.opf":
      strToU8(`<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>海上的信</dc:title><dc:identifier id="book">urn:uuid:bbb07348-56dc-49c2-b24b-99a894691114</dc:identifier><dc:language>zh</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="toc" properties="nav" href="toc.xhtml" media-type="application/xhtml+xml"/>
    <item id="letter" href="letter.xhtml" media-type="application/xhtml+xml"/>
    <item id="map" href="map.xhtml" media-type="application/xhtml+xml"/>
    <item id="sheet" href="style.css" media-type="text/css"/>
    <item id="news" href="news.ttf" media-type="font/ttf"/>
    <item id="mono" href="mono.ttf" media-type="font/ttf"/>
  </manifest>
  <spine><itemref idref="letter"/><itemref idref="map" properties="rendition:layout-pre-paginated"/></spine></package>`),
    "toc.xhtml": page(
      "目录",
      '<nav epub:type="toc"><ol><li><a href="letter.xhtml">海上的信</a></li><li><a href="map.xhtml">航程</a></li></ol></nav>',
    ),
    "letter.xhtml": page(
      "海上的信",
      `<h1>海上的信</h1><p>The tide turns at noon. 退潮时，码头的钟慢了两分钟。</p>
    <div class="letter"><p>Dear Lin,</p><p>Look for the light at <span>17:23</span>.</p></div>
    <blockquote><p class="verse">岸边的灯火
逐一落入海面</p></blockquote>
    <p class="monologue" style="font-style:italic">我记得那盏灯。</p><p style="writing-mode:vertical-rl"><ruby>舟<rt>zhōu</rt></ruby>行海上</p>`,
    ),
    "map.xhtml": page(
      "航程",
      '<p style="position:absolute;left:100px;top:120px;width:500px;font-size:2em">出发 08:12</p><p style="position:absolute;left:300px;top:600px;width:450px;font-size:2em">抵达 17:23</p>',
      '<meta name="viewport" content="width=800,height=1000"/>',
    ),
    "style.css": strToU8(`@font-face{font-family:News;src:url(news.ttf)}
    @font-face{font-family:Mono;src:url(mono.ttf)}
    body{font-family:News,serif}
    .letter p{font-family:Mono,monospace;margin:1em 0}
    .letter span{font-family:News,serif;text-emphasis:dot}
    .verse{text-align:center;white-space:pre-wrap}
    .monologue{font-family:cursive}`),
    "news.ttf": readFileSync(
      new URL("../../apps/web/assets/fonts-source/Newsreader-Variable.ttf", import.meta.url),
    ),
    "mono.ttf": readFileSync(
      new URL("../../apps/web/assets/fonts-source/JetBrainsMono-Variable.ttf", import.meta.url),
    ),
  },
  { mtime: new Date(2026, 0, 1) },
);
mkdirSync(output, { recursive: true });
writeFileSync(join(output, "publisher.epub"), sample);
