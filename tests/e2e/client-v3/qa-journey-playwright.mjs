/**
 * Run after serving apps/client/dist:
 * node tests/e2e/client-v3/qa-journey-playwright.mjs --url <origin> --out-dir <directory>
 * No account or external services required. Never submit, restore or export real data.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const web = createRequire(new URL("../../../apps/web/package.json", import.meta.url));
const { chromium } = web("@playwright/test");
const { wcagContrast } = web("culori/require");
const { values } = parseArgs({
  options: {
    url: { type: "string" },
    "out-dir": { type: "string" },
    "library-only": { type: "boolean" },
    "reader-only": { type: "boolean" },
  },
});
const target = new URL(values.url ?? process.env.CLIENT_URL ?? "about:blank");
if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
  throw new Error("Provide a served client URL via --url or CLIENT_URL without credentials.");
}
const output = resolve(values["out-dir"] ?? "client-v3-qa");
const dimensions = [
  [390, 844],
  [360, 800],
  [834, 1194],
  [1024, 768],
  [1280, 800],
  [1440, 900],
];
const fixtures = [
  { title: "潮汐手记", ext: "txt", mimeType: "text/plain", quote: "灯塔映在安静的海面上" },
  { title: "林间来信", ext: "md", mimeType: "text/markdown", quote: "晨光落在山间的小路上" },
];

// Independent expectations from the locked Proposal B paper palettes. Do not import client tokens.
const papers = {
  light: [
    ["washi", "暖白", "#f5f4f0", "#fcfbf8"],
    ["porcelain", "浅米", "#efebe3", "#f8f5ef"],
    ["dawn", "冷白", "#eef2f6", "#f8fafc"],
    ["gallery", "纯白", "#f4f4f5", "#ffffff"],
  ],
  dark: [
    ["washi", "暖灰", "#181716", "#222120"],
    ["porcelain", "深灰", "#141416", "#1e1e21"],
    ["dawn", "冷灰", "#13171c", "#1c2128"],
    ["gallery", "纯黑", "#0b0b0c", "#161618"],
  ],
};
const readingPapers = {
  light: {
    暖白: "#faf8f4",
    浅米: "#f2ede4",
    冷白: "#f1f4f8",
    素白: "#ffffff",
    米黄: "#f4ebd5",
    浅棕: "#eae0d1",
    浅绿: "#e9f2ec",
    浅灰: "#e9ecef",
  },
  dark: {
    暖灰: "#1a1816",
    深灰: "#141415",
    冷灰: "#14181d",
    纯黑: "#0b0b0c",
    炭灰: "#202124",
    暖褐: "#221e1a",
    墨绿: "#19201d",
    深蓝: "#171c24",
  },
};
const rgb = (hex) =>
  "rgb(" +
  hex
    .slice(1)
    .match(/../g)
    .map((v) => parseInt(v, 16))
    .join(", ") +
  ")";
const normalizeHex = (value) => {
  const raw = value?.trim().toLowerCase() ?? "";
  if (/^#[0-9a-f]{3}$/.test(raw)) {
    return "#" + raw[1] + raw[1] + raw[2] + raw[2] + raw[3] + raw[3];
  }
  return raw;
};
const matchesColor = (value, hex) =>
  normalizeHex(value) === normalizeHex(hex) || (/^#[0-9a-f]{6}$/i.test(hex) && value === rgb(hex));
function contrast(foreground, background) {
  const ratio = wcagContrast(foreground, background);
  return Number.isFinite(ratio) ? ratio : NaN;
}
const catalog = [
  {
    slug: "mist",
    title: "雾里的灯",
    penName: "沈岚",
    wordCount: 1860,
    curatorNote: "从雾中亮起的第一盏灯读起。",
  },
  {
    slug: "tide",
    title: "候潮小记",
    penName: "林舟",
    wordCount: 3284,
    curatorNote: "留意第三声钟响。",
  },
  {
    slug: "sails",
    title: "归帆",
    penName: "夏川",
    wordCount: 920,
    curatorNote: "换到船上的视角。",
  },
  {
    slug: "pier",
    title: "最后一班渡轮与写给港口的信 TheLastFerryAcrossTheHarbour",
    penName: "陈渡 HarborCorrespondent",
    wordCount: 0,
    curatorNote: "最后回到岸边。",
  },
];

function files(longChapter = false) {
  return fixtures.map(({ title, ext, mimeType, quote }) => ({
    name: title + "." + ext,
    mimeType,
    buffer: Buffer.from(
      ["初见", "再访", "归途"]
        .map((heading, i) =>
          [
            ext === "md" ? "# " + heading : "第" + (i + 1) + "章 " + heading,
            quote + "，远处传来一声汽笛。",
            "我们沿着旧路慢慢往前走。",
            "风从窗外吹进来，翻动了桌上的书页。",
            ...(longChapter && i === 1
              ? Array.from(
                  { length: 52 },
                  (_, n) => "第" + (n + 1) + "日，海风吹过旧码头，白帆渐渐消失在天边。",
                )
              : []),
          ].join("\n"),
        )
        .join("\n"),
      "utf8",
    ),
  }));
}

// The browser port intentionally returns no Library works and has no native file
// picker cancellation. Use a separate context at the Tauri boundary for those flows.
// Keep fixtures at the port boundary. The IME test below simulates only the OS inset.
function installIpc({ appearance, typography, catalog, member }) {
  const passage = "旧港的钟声响过，渔船沿着防波堤缓缓驶出。";
  const edition = {
    id: "edition",
    slug: "spring",
    title: "春季正赛",
    kind: "contest",
    theme: "春天",
    editionNumber: "1",
    workCount: catalog.length,
  };
  const works = catalog.map(({ slug, title, penName, wordCount }, index) => ({
    id: "work-" + slug,
    slug,
    title,
    penName,
    wordCount,
    editionSlug: edition.slug,
    ordinal: String(index + 1),
    trackLabel: index === 3 ? "" : "短篇",
  }));
  const work = works[1];
  const content = {
    ...work,
    penNames: [work.penName],
    editionTitle: edition.title,
    allowBookshelf: false,
    sanitizedHtml: "<p>" + passage + "</p><p>春<strong>风</strong>吹过。</p>",
    paragraphs: [{ id: "tide-0", index: 0, text: passage }],
    comments: [],
    toc: [],
    currentChapter: null,
    chapterSlug: null,
    sidenotes: [],
    backlinks: [],
    adjacent: { prev: null, next: null },
  };
  const linkedWorks = catalog.map(({ slug, title, penName, curatorNote }) => ({
    slug,
    title,
    penName,
    curatorNote,
  }));
  const posts = [
    {
      kind: "folio",
      folioType: "official_work",
      pinned: true,
      title: "雾里的灯",
      workSlug: "mist",
      authorName: "沈岚",
      summary: "雾把海岸折起来\n\n灯塔还留着一角\n\n一只白鸟\n\n在天亮之前\n\n替我们翻页",
    },
    {
      kind: "folio",
      folioType: "official_work",
      workSlug: "tide",
      title: "候潮小记",
      summary: "外公说，潮水从不看表。那年春天，我在渡口等了一整个下午。",
    },
    {
      kind: "folio",
      folioType: "personal_collection",
      title: "春日短篇集",
      summary: "沿着春潮走一趟海岸。",
      linkedWorks,
      entryCount: 4,
    },
    {
      kind: "note",
      title: "钟声之后",
      authorName: "陈渡",
      summary: "读第二遍才发现，船离开时，岸上的人才刚刚到达。",
      quoteText: passage,
      sourceWork: {
        slug: work.slug,
        title: work.title,
        penName: work.penName,
        visibility: "published",
        isPublic: true,
      },
    },
    {
      kind: "thread",
      categoryLabel: "文章单",
      title: "四种写海的方法",
      authorName: "夏川",
      summary: "从岸上到船上，你最喜欢哪一种视角？",
      linkedWorks,
    },
  ].map((post, i) => ({
    id: post.kind + "-" + i,
    authorName: work.penName,
    authorAvatarUrl: null,
    categoryLabel: "",
    body: post.summary,
    likeCount: 12 - i,
    replyCount: 0,
    viewerLiked: false,
    createdAt: "2026-03-0" + (8 - i) + "T08:00:00Z",
    lastReplyAt: null,
    replies: [],
    ...post,
  }));
  const account = member
    ? {
        authenticated: true,
        userId: "qa-reader",
        accountScope: "qa-reader",
        username: "reader",
        displayName: "小满",
        bio: "",
        avatarUrl: null,
        role: "member",
        primaryPenName: "小满",
      }
    : null;
  const lobbyBook = {
    id: "qa-harbor",
    slug: "harbor",
    editionNo: "1",
    title: "港口来信",
    author: "沈岚",
    description: "海港小镇的四季。",
    coverUrl: null,
    status: "active",
    enrolled: true,
    enrolledCount: 8,
    bubbleCount: 0,
    essayCount: 0,
    totalChapters: 3,
    viewerCompletedChapters: 0,
    viewerCurrentChapter: 0,
    offlineCached: false,
  };
  let seq = 0;
  let drivePending = false;
  const callbacks = new Map();
  const audit = (window.qaIpc = {
    cancelled: 0,
    unknown: 0,
    workReads: 0,
    detailReads: 0,
    driveExchanges: 0,
    downloads: 0,
    appearanceWrites: 0,
    chrome: null,
    paperWrites: 0,
  });
  const empty = new Set([
    "library_list_groups",
    "library_list_watch_roots",
    "reader_list_marks",
    "reader_list_bookmarks",
    "wishlist_list",
    "fonts_list_custom",
    "reading_list_matrix",
    "reading_list_essays",
    "auth_list_devices",
    "inbox_list",
    "powlshaw_list_bulletins",
  ]);
  const responses = {
    prefs_get_appearance: appearance,
    prefs_get_typography: typography,
    auth_get_cached_session: account,
    auth_get_session: account,
    api_origin_get: { origin: location.origin, defaultOrigin: location.origin, isCustom: false },
    applock_get_config: {
      enabled: false,
      hasPin: false,
      biometricEnabled: false,
      idleLockSeconds: 300,
      privacyMaskOnBackground: false,
      hideTitleInShortcuts: false,
    },
    stats_get_summary: {
      totalMinutes: 0,
      monthActiveDays: 0,
      finishedCount: 0,
      notesCount: 0,
      days: [],
    },
    storage_get_usage: {
      localBooksBytes: 0,
      coReadingCacheBytes: 0,
      coverThumbnailsBytes: 0,
      ftsIndexBytes: 0,
    },
    byos_get_status: {
      available: true,
      connected: false,
      provider: null,
      endpointLabel: "",
      syncBookFiles: false,
      autoSyncOnLaunch: false,
      lastSyncAt: null,
      pendingOps: 0,
      conflicts: [],
    },
    circle_list_feed: { items: [], hasMore: false },
    reading_get_download_states: {},
    powlshaw_list_library_editions: [edition],
    // Keep one duplicate slug in the response to verify catalog deduplication.
    powlshaw_list_library_works: [...works, { ...work, id: "work-duplicate" }],
    app_check_update: {
      status: "current",
      hasUpdate: false,
      currentVersion: "3.0.5",
      latestVersion: "3.0.5",
      tagName: "app-v3.0.5",
      title: "破晓",
      notesSummary: [],
      publishedAt: null,
      downloadUrl: null,
      releaseUrl: "",
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main", windowLabel: "main" },
    },
    transformCallback(fn) {
      callbacks.set(++seq, fn);
      return seq;
    },
    unregisterCallback(id) {
      callbacks.delete(id);
    },
    async invoke(cmd, args = {}) {
      if (empty.has(cmd)) return [];
      if (Object.hasOwn(responses, cmd)) return structuredClone(responses[cmd]);
      switch (cmd) {
        case "plugin:event|listen":
          return ++seq;
        case "plugin:event|unlisten":
        case "back_intercept_set":
        case "selection_menu_set":
        case "volume_turn_set":
          return;
        case "app_open_external_url":
          audit.externalUrl = args.url;
          return;
        case "chrome_status":
          return false;
        case "chrome_apply":
          audit.chrome = args.state.surfaceHex.toLowerCase();
          return;
        case "prefs_save_typography":
          audit.paperWrites++;
          return;
        case "prefs_save_appearance":
          responses.prefs_get_appearance = structuredClone(args.prefs);
          audit.appearanceWrites++;
          return;
        case "powlshaw_list_salon":
          return structuredClone({
            items: posts.filter((post) => post.kind === args.kind),
            hasMore: false,
          });
        case "powlshaw_get_salon_detail":
          audit.detailReads++;
          return structuredClone(posts.find((post) => post.id === args.postId) ?? null);
        case "powlshaw_load_library_work": {
          const index = works.findIndex((item) => item.slug === args.workSlug);
          if (index < 0) return null;
          const selected = works[index];
          audit.workReads++;
          return structuredClone({
            ...content,
            ...selected,
            penNames: [selected.penName],
            adjacent: {
              prev: index > 0 && index < 3 ? works[index - 1] : null,
              next: index < 2 ? works[index + 1] : null,
            },
          });
        }
        case "reading_list_lobby":
          return member ? [structuredClone(lobbyBook)] : [];
        case "library_list_shelf":
          return lobbyBook.offlineCached
            ? [
                {
                  id: "local-harbor",
                  coReadingBookId: lobbyBook.id,
                  coReadingSlug: lobbyBook.slug,
                  origin: "coreading",
                  stableIdentity: lobbyBook.slug,
                  title: lobbyBook.title,
                  author: lobbyBook.author,
                  format: "COREADING",
                  coverUrl:
                    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
                  groupIds: [],
                  storageMode: "copy",
                  bindingStatus: "ready",
                  currentChapterIndex: 0,
                  currentChapterTitle: "早春",
                  totalChapters: 3,
                  completedChapterKeys: [],
                  progressPercent: 0,
                  isFinished: false,
                  importedAt: "2026-03-08T08:00:00Z",
                  fileSizeBytes: 12000,
                  offlineReady: true,
                },
              ]
            : [];
        case "reading_download_offline":
          if (!member || args.bookId !== lobbyBook.id) throw new Error("Unexpected book");
          if (++audit.downloads === 1) throw new Error("network_error");
          lobbyBook.offlineCached = true;
          return;
        case "byos_gdrive_start_auth":
          drivePending = true;
          return { started: true, nonce: "qa-only", expiresAtMs: Date.now() + 60000 };
        case "byos_gdrive_take_pending_callback":
          if (!drivePending) return { url: null };
          drivePending = false;
          return { url: "powlshaw://qa?nonce=qa-only&code=fixture" };
        case "byos_gdrive_cancel_auth":
          drivePending = false;
          return;
        case "byos_gdrive_finish_auth":
          audit.driveExchanges++;
          // Exercise both public configuration errors without starting a real authorization.
          throw new Error(
            appearance.themePreference === "dark"
              ? "gdrive_secret_invalid"
              : "gdrive_client_mismatch",
          );
        case "backup_export_local":
          if (typeof args.includeOriginals !== "boolean") throw new Error("Missing backup scope");
          audit.cancelled++;
          return { status: "cancelled" };
        default:
          audit.unknown++;
          throw new Error("Unmapped QA command");
      }
    },
  };
}

const visible = (scope, selector) => scope.locator(selector).filter({ visible: true });
const exact = (scope, text) =>
  scope.getByText(text, { exact: true }).filter({ visible: true }).first();
const nav = (page) => visible(page, '[aria-label="主导航"]');
const modal = (page) => visible(page, "dialog[open]").last();
const go = (page, label) => nav(page).getByRole("button", { name: label, exact: true }).click();
async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  });
}
async function dismiss(page) {
  const dialogs = visible(page, "dialog[open]");
  const dialog = dialogs.nth((await dialogs.count()) - 1);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
}
async function background(locator) {
  return locator.evaluate((element) => {
    for (let item = element; item; item = item.parentElement) {
      const color = getComputedStyle(item).backgroundColor;
      if (color !== "rgba(0, 0, 0, 0)" && color !== "transparent") return color;
    }
    return "transparent";
  });
}

async function journeys(browser, width, height, dark) {
  const mobile = width < 640;
  const touch = width < 1024;
  const theme = dark ? "dk2" : "day";
  const key = width + "x" + height + "-" + theme;
  const result = { key, passed: 0, failures: [], screenshots: [], measurements: {} };
  let stage = "start",
    consoleErrors = 0,
    pageErrors = 0,
    external = 0;
  const check = (name, ok, actual) => {
    if (ok) result.passed++;
    else result.failures.push({ stage, name, ...(actual !== undefined && { actual }) });
  };
  async function assertShelfHasNoFocusOutlines(page) {
    const outlines = await page.evaluate(() => {
      const main = document.querySelector("main");
      const books = [...document.querySelectorAll("[data-shelf-book]")];
      const shelfAncestors = [...document.querySelectorAll('[tabindex="-1"]')].filter((element) =>
        books.some((book) => element.contains(book)),
      );
      const describe = (element) => {
        if (!element) return { found: false };
        const style = getComputedStyle(element);
        return {
          found: true,
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          outlineColor: style.outlineColor,
        };
      };
      return {
        main: describe(main),
        shelfAncestors: shelfAncestors.map(describe),
      };
    });
    check(
      "main has no focus rectangle",
      outlines.main.found && outlines.main.outlineStyle === "none",
      outlines.main,
    );
    check(
      "bookshelf focus ancestors have no focus rectangles",
      outlines.shelfAncestors.every((outline) => outline.outlineStyle === "none"),
      outlines.shelfAncestors,
    );
  }
  const appearance = {
    themePreference: dark ? "dark" : "light",
    interfacePaper: "gallery",
    paperMist: false,
    largeText: false,
  };
  const typography = {
    dayPaper: "default",
    nightPaper: "obsidian",
    extraDim: 0,
    pageTurnMode: "scroll",
    fontSizePx: 18,
    lineHeight: 1.85,
    marginPreset: "standard",
    fontKey: "default",
    usePublisherStyles: false,
    writingDirection: "horizontal",
    twoColumnDesktop: false,
    oneHandNextOnly: false,
    // Exercise immersive reading. User-enabled running titles are independent of the HUD.
    showHeaderFooterMeta: false,
    immersiveHideStatusBar: false,
    volumeKeyTurn: false,
    defaultHighlightStyle: "fill",
  };
  const mode = appearance.themePreference;
  const [, , shellColor, sheetColor] = papers[mode].at(-1);
  const readerColor = dark ? readingPapers.dark.纯黑 : readingPapers.light.素白;
  const contextOptions = {
    viewport: { width, height },
    hasTouch: touch,
    isMobile: mobile,
    deviceScaleFactor: 2,
    locale: "zh-CN",
    reducedMotion: "reduce",
    colorScheme: dark ? "dark" : "light",
    serviceWorkers: "block",
  };
  async function capture(page, name, failed = false) {
    await settle(page);
    const quality = await page.evaluate(
      ({ coarse }) => {
        const roots = [
          document.documentElement,
          document.body,
          ...document.querySelectorAll("main,dialog[open],dialog[open] .ps-drawer-scroll"),
        ];
        const overflow = Math.max(0, ...roots.map((root) => root.scrollWidth - root.clientWidth));
        const visible = (element) => {
          const style = getComputedStyle(element);
          return (
            Boolean(element.getClientRects().length) &&
            style.display !== "none" &&
            style.visibility !== "hidden"
          );
        };
        const controls = [
          ...document.querySelectorAll(
            "button,a[href],input,select,textarea,[role=button],[role=checkbox],[role=radio],[role=switch],[role=tab]",
          ),
        ].filter(visible);
        const smallTargets = controls.filter((element) => {
          if (element instanceof HTMLInputElement && /^(checkbox|radio)$/.test(element.type)) {
            const label = element.closest("label");
            if (
              label &&
              Math.min(label.getBoundingClientRect().width, label.getBoundingClientRect().height) >=
                44
            )
              return false;
          }
          const box = element.getBoundingClientRect();
          if (box.width >= 44 && element.matches(".reader-finis button")) {
            // The compact footer extends its hit area upwards without resizing the frame.
            return ![box.left + 1, box.right - 1].every((x) =>
              element.contains(document.elementFromPoint(x, box.bottom - 43)),
            );
          }
          return box.width < 44 || box.height < 44;
        });
        const alpha = (color) => {
          const canvas = document.createElement("canvas");
          canvas.width = 1;
          canvas.height = 1;
          const context = canvas.getContext("2d");
          if (!context) return 0;
          context.clearRect(0, 0, 1, 1);
          context.fillStyle = color || "transparent";
          context.fillRect(0, 0, 1, 1);
          return context.getImageData(0, 0, 1, 1).data[3] / 255;
        };
        const dialogs = [...document.querySelectorAll("dialog[open]")].map((dialog) => {
          const panel = dialog.querySelector(".ps-sheet-panel,.ps-dialog-panel") || dialog;
          const style = getComputedStyle(panel);
          return alpha(style.backgroundColor) * Number(style.opacity || 1);
        });
        return {
          overflow,
          smallTargets: coarse ? smallTargets.length : 0,
          smallTargetSamples: coarse
            ? smallTargets.slice(0, 5).map((element) => ({
                tag: element.tagName.toLowerCase(),
                role: element.getAttribute("role"),
                label: element.getAttribute("aria-label"),
              }))
            : [],
          transparentDialogs: dialogs.filter((value) => value < 0.99).length,
          dialogAlphas: dialogs,
        };
      },
      { coarse: mobile },
    );
    result.measurements.maxHorizontalOverflow = Math.max(
      result.measurements.maxHorizontalOverflow ?? 0,
      quality.overflow,
    );
    check(name + " horizontal overflow", quality.overflow === 0, quality.overflow);
    if (mobile)
      check(
        name + " coarse targets >=44x44",
        quality.smallTargets === 0,
        quality.smallTargetSamples,
      );
    check(name + " open dialogs opaque", quality.transparentDialogs === 0, quality.dialogAlphas);
    const filename = key + "-" + name + (failed ? "-failure" : "") + ".png";
    await page.screenshot({
      path: join(output, filename),
      animations: "disabled",
      caret: "hide",
      type: "png",
      scale: "device",
    });
    result.screenshots.push(filename);
  }
  async function step(page, name, action) {
    stage = name;
    try {
      await action();
      check(name + " completed", true);
    } catch (error) {
      // Never include browser output, page markup or URLs in the report.
      check(
        name + " completed",
        false,
        error?.name === "TimeoutError" ? "timeout" : "interaction failed",
      );
      await capture(page, name, true).catch(() => check("failure screenshot", false));
      await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    }
  }
  async function session(native, run, { member = false, prefs = typography } = {}) {
    stage = native ? "ipc-start" : "browser-start";
    const context = await browser.newContext(contextOptions);
    try {
      await context.route("**/*", (route) => {
        if (new URL(route.request().url()).origin === target.origin) return route.continue();
        external++;
        return route.abort();
      });
      if (native)
        await context.addInitScript(installIpc, {
          appearance,
          member,
          catalog,
          typography,
        });
      else
        await context.addInitScript(
          ({ appearance, typography }) => {
            localStorage.setItem("ps_v3_color_scheme", appearance.themePreference);
            localStorage.setItem("ps_v3_appearance", JSON.stringify(appearance));
            localStorage.setItem("ps_v3_typography", JSON.stringify(typography));
          },
          { appearance, typography: prefs },
        );
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      page.setDefaultNavigationTimeout(15000);
      page.on("console", (message) => {
        if (message.type() === "error") consoleErrors++;
      });
      page.on("pageerror", () => pageErrors++);
      await page.goto(target.href, { waitUntil: "domcontentloaded" });
      await nav(page).waitFor();
      await page
        .locator('html[data-paper="gallery"][data-theme="' + appearance.themePreference + '"]')
        .waitFor({ state: "attached" });
      const shell = await page.evaluate(() => ({
        page: getComputedStyle(document.documentElement)
          .getPropertyValue("--bg-page")
          .trim()
          .toLowerCase(),
        coarse: matchMedia("(pointer: coarse)").matches,
      }));
      check("effective shell color", matchesColor(shell.page, shellColor), shell.page);
      check("pointer mode", shell.coarse === touch);
      await run(page);
      if (native) {
        const unknown = await page.evaluate(() => window.qaIpc.unknown);
        check("no unmapped IPC commands", unknown === 0, unknown);
      }
    } catch (error) {
      check("session", false, error?.name === "TimeoutError" ? "timeout" : "failed");
      const page = context.pages()[0];
      if (page) await capture(page, stage, true).catch(() => check("session screenshot", false));
    } finally {
      await context.close();
    }
  }

  async function inspectShelf(page, name) {
    const shelf = page.getByRole("region", { name: "书架", exact: true });
    await shelf.waitFor();
    const metrics = await shelf.evaluate((root) => {
      const nodes = [
        ...root.querySelectorAll(
          "button, [role=button], a[href], .ps-book-tile, [data-shelf-book], [data-shelf-book] img, section",
        ),
      ].filter((n) => n.getClientRects().length);
      const controls = nodes.filter((n) => n.matches("button,[role=button],a[href]"));
      const maxRadius = Math.max(
        0,
        ...nodes.flatMap((n) => {
          const s = getComputedStyle(n);
          return [
            s.borderTopLeftRadius,
            s.borderTopRightRadius,
            s.borderBottomLeftRadius,
            s.borderBottomRightRadius,
          ].map(parseFloat);
        }),
      );
      return {
        controls: controls.length,
        maxRadius,
        small: controls.filter((n) => {
          const r = n.getBoundingClientRect();
          return r.width < 44 || r.height < 44;
        }).length,
        hero: [...root.querySelectorAll("section svg")].filter(
          (n) => !n.closest("button,a,[data-shelf-book]"),
        ).length,
        slogan: root.textContent.includes("让第一本书留下第一道光"),
      };
    });
    check("no decorative hero or slogan", !metrics.hero && !metrics.slogan, metrics.hero);
    check(
      "publication controls use <=6px corners",
      metrics.controls > 0 && metrics.maxRadius <= 6,
      metrics.maxRadius,
    );
    if (mobile) check("coarse targets >=44x44", metrics.small === 0, metrics.small);
    await capture(page, name);
  }
  async function inspectModal(page) {
    const box = modal(page);
    await box.waitFor();
    await settle(page);
    const info = await box.evaluate((dialog) => {
      const panel = dialog.querySelector(".ps-sheet-panel,.ps-dialog-panel");
      const scrim = dialog.querySelector(".ps-sheet-scrim");
      const alpha = (css) => {
        const ctx = document.createElement("canvas").getContext("2d");
        ctx.fillStyle = css.backgroundColor;
        ctx.fillRect(0, 0, 1, 1);
        return (ctx.getImageData(0, 0, 1, 1).data[3] / 255) * Number(css.opacity);
      };
      const panelAlpha = panel ? alpha(getComputedStyle(panel)) : 0;
      const backdropAlpha = alpha(getComputedStyle(dialog, "::backdrop"));
      const sheetScrimAlpha = scrim ? alpha(getComputedStyle(scrim)) : 0;
      return {
        panelAlpha,
        backdropAlpha,
        sheetScrimAlpha,
        jargon: /\b(?:BYOS|SQLite|Tauri|PKCE|FTS5|SQLCipher)\b|[{}]/i.test(dialog.innerText),
      };
    });
    check("opaque modal surface", info.panelAlpha >= 0.99, info.panelAlpha);
    const effectiveScrimAlpha = Math.max(info.backdropAlpha, info.sheetScrimAlpha);
    check("D-002 backdrop opacity", effectiveScrimAlpha >= 0.35 && effectiveScrimAlpha <= 0.85, {
      effectiveScrimAlpha,
      backdropAlpha: info.backdropAlpha,
      sheetScrimAlpha: info.sheetScrimAlpha,
    });
    check("plain language", !info.jargon);
    return box;
  }

  async function inspectReaderDrawers(page, root, toggle) {
    await toggle(true);
    await root.getByRole("button", { name: "目录", exact: true }).click();
    const drawer = modal(page);
    const panel = drawer.locator(".ps-sheet-panel");
    await drawer.getByRole("tab", { name: /章节\s*·\s*3/ }).waitFor();
    check(
      "TOC uses the browsing sheet",
      (await panel.getAttribute("data-mobile-height")) === "browse",
    );
    await drawer.getByText(/再访/).first().waitFor();
    await settle(page);
    const chapterHeight = (await panel.boundingBox()).height;
    await capture(page, "reader-toc");
    await drawer.getByRole("tab", { name: /书签\s*·\s*0/ }).click();
    await exact(drawer, "还没有书签").waitFor();
    await settle(page);
    const emptyHeight = (await panel.boundingBox()).height;
    result.measurements.drawers = { chapterHeight, emptyHeight };
    if (mobile) {
      check(
        "TOC and empty bookmarks remain stable",
        Math.min(chapterHeight, emptyHeight) >= height * 0.56 - 1 &&
          Math.abs(chapterHeight - emptyHeight) <= 2,
        result.measurements.drawers,
      );
    }
    await capture(page, "reader-bookmarks-empty");
    await dismiss(page);
    await toggle(true);
    await root.getByRole("button", { name: "搜索", exact: true }).click();
    const search = drawer.getByRole("searchbox", { name: "书内关键词" });
    await search.waitFor();
    await search.focus();
    const originalBottom = await panel.evaluate((el) => el.getBoundingClientRect().bottom);
    await capture(page, "reader-search");
    const inset = Math.round(height * 0.38);
    // Android can report the same obstruction through both the IME and visualViewport.
    // Give each source the larger value once, and check the resolved drawer padding.
    const previous = await page.evaluate(() => {
      const style = document.documentElement.style;
      return ["--ps-ime-bottom", "--ps-viewport-occlusion"].map((key) => [
        key,
        style.getPropertyValue(key),
      ]);
    });
    async function checkObstruction(ime, viewport, shot) {
      await page.evaluate(
        ({ ime, viewport }) => {
          const style = document.documentElement.style;
          style.setProperty("--ps-ime-bottom", ime + "px");
          style.setProperty("--ps-viewport-occlusion", viewport + "px");
        },
        { ime, viewport },
      );
      await settle(page);
      const geometry = await search.evaluate((input) => {
        const box = input.getBoundingClientRect();
        const sheet = input.closest(".ps-sheet-panel");
        const panel = sheet.getBoundingClientRect();
        const overlay = getComputedStyle(input.closest("dialog"));
        return {
          browse: sheet.dataset.mobileHeight === "browse",
          sticky: getComputedStyle(input.closest(".reader-search-sticky")).position === "sticky",
          obstruction: parseFloat(overlay.paddingBottom),
          available:
            innerHeight - parseFloat(overlay.paddingTop) - parseFloat(overlay.paddingBottom),
          panelHeight: panel.height,
          top: box.top,
          bottom: box.bottom,
          panelTop: panel.top,
          panelBottom: panel.bottom,
          inset: parseFloat(getComputedStyle(input).getPropertyValue("--ps-ime-bottom")),
          focused: input === document.activeElement,
          unobscured: [box.top + 2, box.bottom - 2].every(
            (y) => document.elementFromPoint(box.left + box.width / 2, y) === input,
          ),
        };
      });
      result.measurements[shot] = geometry;
      check(
        shot + " clears the larger obstruction",
        geometry.browse &&
          geometry.sticky &&
          geometry.inset === ime &&
          Math.abs(geometry.obstruction - Math.max(ime, viewport)) <= 1 &&
          geometry.panelHeight <= geometry.available + 1 &&
          geometry.focused &&
          geometry.unobscured &&
          geometry.top >= Math.max(0, geometry.panelTop) &&
          geometry.bottom <= geometry.panelBottom &&
          geometry.panelBottom <= height - inset + 1,
        geometry,
      );
      await capture(page, shot);
    }
    try {
      const smaller = Math.round(inset / 2);
      await checkObstruction(inset, smaller, "reader-search-ime");
      await checkObstruction(smaller, inset, "reader-search-viewport");
    } finally {
      await page.evaluate((original) => {
        const style = document.documentElement.style;
        for (const [key, value] of original) {
          if (value) style.setProperty(key, value);
          else style.removeProperty(key);
        }
      }, previous);
    }
    await settle(page);
    const restoredBottom = await panel.evaluate((el) => el.getBoundingClientRect().bottom);
    check("search panel returns when IME closes", Math.abs(originalBottom - restoredBottom) <= 1, {
      originalBottom,
      restoredBottom,
    });
    await dismiss(page);
  }

  async function inspectFinis(page, root, name, next) {
    const marker = root.locator(
      '.reader-canvas[data-reader-ready="true"] .reader-finis[data-visible="true"]',
    );
    await marker.waitFor();
    await settle(page);
    const metrics = await marker.evaluate((el) => {
      const canvas = el.closest(".reader-canvas");
      const box = el.getBoundingClientRect();
      const frame = canvas.querySelector(".reader-frame").getBoundingClientRect();
      const action = el.querySelector("button:last-child");
      const button = action.getBoundingClientRect();
      const title = action.querySelector(".reader-finis-title");
      return {
        outside:
          !el.closest(".reader-track") && !canvas.querySelector(".reader-track .reader-finis"),
        label: action.getAttribute("aria-label"),
        title: title.innerText.trim(),
        graphics: action.querySelectorAll("svg").length,
        single:
          getComputedStyle(title).whiteSpace === "nowrap" &&
          action.innerText.trim() === title.innerText.trim(),
        aligned:
          Math.abs(button.right - box.right) <= 1 && Math.abs(button.bottom - box.bottom) <= 1,
        right: button.right,
        bottom: button.bottom,
        top: button.top,
        frameBottom: frame.bottom,
        frameRatio: frame.height / innerHeight,
        folio: !!canvas.querySelector(".reader-folio"),
      };
    });
    result.measurements[name] = metrics;
    check(
      "single line chapter marker outside reader track",
      metrics.outside &&
        metrics.graphics === 1 &&
        metrics.single &&
        !metrics.folio &&
        metrics.title === (next ? "下一章" : "读完") &&
        metrics.label.includes(next || "生成藏书票"),
      metrics,
    );
    check(
      "bottom-right action clears text and preserves reading area",
      metrics.aligned &&
        metrics.right > width * 0.65 &&
        metrics.right <= width &&
        metrics.bottom > height * 0.8 &&
        metrics.bottom <= height &&
        metrics.frameRatio >= 0.86 &&
        metrics.top >= metrics.frameBottom - 2.5,
      metrics,
    );
    await capture(page, name);
  }

  async function read(page, book, layout) {
    const prefix = book.ext + "-";
    await page.locator("[data-shelf-book]").filter({ hasText: book.title }).first().click();
    const root = visible(page, ".ps-reader-root");
    const line = visible(root, "[data-para-index]").filter({ hasText: book.quote }).first();
    await line.waitFor();
    const hud = root.locator(".reader-top");
    async function togglePoint() {
      const point = await line.evaluate((paragraph) => {
        const canvas = paragraph.closest(".reader-canvas");
        const stage = paragraph.closest(".reader-stage");
        if (!canvas || !stage) return null;
        const canvasBox = canvas.getBoundingClientRect();
        const paragraphBox = paragraph.getBoundingClientRect();
        const marker = canvas
          .querySelector('.reader-finis[data-visible="true"] button')
          ?.getBoundingClientRect();
        const x = Math.min(innerWidth - 1, Math.max(1, innerWidth / 2));
        const candidates = [
          paragraphBox.top + paragraphBox.height / 2,
          canvasBox.top + canvasBox.height * 0.28,
          canvasBox.top + canvasBox.height * 0.2,
          canvasBox.top + canvasBox.height * 0.36,
        ];
        for (const candidate of candidates) {
          const y = Math.min(
            innerHeight - 1,
            canvasBox.bottom - 1,
            Math.max(canvasBox.top + 1, candidate),
          );
          if (
            y <= canvasBox.top ||
            (marker &&
              x >= marker.left &&
              x <= marker.right &&
              y >= marker.top &&
              y <= marker.bottom)
          )
            continue;
          const target = document.elementFromPoint(x, y);
          if (
            !target ||
            !stage.contains(target) ||
            target.closest(
              "a,button,[role='button'],input,select,textarea,[contenteditable='true']",
            )
          )
            continue;
          return { x, y };
        }
        return null;
      });
      if (!point) throw new Error("No safe reader HUD toggle point");
      return point;
    }
    async function toggle(show) {
      if ((await hud.isVisible()) === show) return;
      const point = await togglePoint();
      if (mobile) await page.touchscreen.tap(point.x, point.y);
      else await page.mouse.click(point.x, point.y);
      await hud.waitFor({ state: show ? "visible" : "hidden" });
    }
    await toggle(false);
    await settle(page);
    if (layout) {
      const prefix = "reader-" + layout;
      const frame = root.locator(".reader-frame");
      const marker = root.locator(".reader-finis");
      await inspectFinis(page, root, prefix + "-next", "再访");
      await marker.locator("button").click();
      await root.locator(".reader-chapter-title").filter({ hasText: "再访" }).waitFor();
      await toggle(false);
      await settle(page);
      const paged = layout === "paged" || layout === "spread";
      check(
        "actual " + layout + " layout",
        (await frame.getAttribute("data-mode")) === (paged ? "paged" : layout) &&
          ((await frame.getAttribute("data-spread")) === "true") === (layout === "spread"),
      );
      check(
        "non-terminal page leaves marker inert",
        !(await marker.isVisible()) &&
          (await marker.evaluate((el) => el.inert && el.getAttribute("aria-hidden") === "true")),
      );
      await capture(page, prefix + "-body");
      if (paged) {
        // The long fixture must overflow before spread is enabled. Use the actual turn handler.
        for (let turn = 0; turn < 16 && !(await marker.isVisible()); turn++) {
          await page.keyboard.press("PageDown");
          await settle(page);
        }
      } else {
        await frame.evaluate((el) =>
          el.scrollTo({ left: -el.scrollWidth, top: el.scrollHeight, behavior: "instant" }),
        );
      }
      await inspectFinis(page, root, prefix + "-chapter-end", "归途");
      await marker.locator("button").click();
      await root.locator(".reader-chapter-title").filter({ hasText: "归途" }).waitFor();
      await toggle(false);
      await inspectFinis(page, root, prefix + "-book-end", null);
      await marker.locator("button").click();
      await modal(page).locator(".reader-bookplate").waitFor();
      await capture(page, prefix + "-bookplate");
      return;
    }
    const painted = await line.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const css = getComputedStyle(el);
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.top < innerHeight &&
        r.bottom > 0 &&
        css.color !== "transparent" &&
        Number(css.opacity) > 0 &&
        el.innerText.trim().length > 0
      );
    });
    check("nonblank reader", painted);
    const ghosts = await root
      .locator(
        ".reader-hud,.reader-scrubber,.reader-running,.reader-folio,.reader-ghost,.ps-hud-top,.ps-hud-bottom",
      )
      .count();
    check("hidden HUD leaves no ghost elements", ghosts === 0, ghosts);
    check(
      "one optional quiet progress line",
      (await root.locator(".reader-filament").count()) <= 1,
    );
    await inspectFinis(page, root, prefix + "reader", "再访");
    await toggle(true);
    const buttons = root.locator(".reader-scrubber-step");
    await buttons.first().waitFor();
    const symmetry = await buttons.evaluateAll((nodes) => {
      if (nodes.length !== 2) return false;
      const [left, right] = nodes;
      const a = left.getBoundingClientRect(),
        b = right.getBoundingClientRect();
      const start = left.innerText.trim(),
        end = right.innerText.trim();
      const arrow = (node, first) => {
        const icon = first ? node.firstElementChild : node.lastElementChild;
        if (!icon?.matches("svg") || !icon.getBoundingClientRect().width) return false;
        const range = new Range();
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        for (let text = walker.nextNode(); text; text = walker.nextNode()) {
          if (!text.textContent.includes("章")) continue;
          range.selectNodeContents(text);
          const r = range.getBoundingClientRect(),
            x = icon.getBoundingClientRect();
          return first ? x.right <= r.left + 1 : x.left >= r.right - 1;
        }
        return false;
      };
      return (
        Math.abs(a.width - b.width) < 1 &&
        a.height === b.height &&
        a.y === b.y &&
        ((start === "上一章" && arrow(left, true)) || /^‹\s*上一章$/.test(start)) &&
        ((end === "下一章" && arrow(right, false)) || /^下一章\s*›$/.test(end))
      );
    });
    check("symmetric previous and next chapter controls", symmetry);
    await capture(page, prefix + "hud");
    if (book.ext === "txt") await inspectReaderDrawers(page, root, toggle);
    await toggle(false);
    // Use Chromium's actual Selection and Range. The reader observes selectionchange
    // and computes its own UTF-16 spans and dock placement, including on touch.
    const selected = await line.evaluate((el, quote) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let text = walker.nextNode(); text; text = walker.nextNode()) {
        const start = text.data.indexOf(quote);
        if (start < 0) continue;
        const selection = window.getSelection();
        selection.setBaseAndExtent(text, start, text, start + quote.length);
        return selection.toString() === quote;
      }
      return false;
    }, book.quote);
    check("select exact passage", selected);
    const dock = visible(page, '.reader-selection[aria-label="选区操作"]');
    await dock.waitFor();
    await settle(page);
    const dockMetrics = await dock.evaluate((element) => {
      const capsule = element.querySelector(".ps-dock-capsule");
      const dots = [...element.querySelectorAll(".ps-ink-dot")];
      const radius = capsule ? parseFloat(getComputedStyle(capsule).borderTopLeftRadius) : 0;
      return {
        radius,
        dots: dots.map((dot) => {
          const box = dot.getBoundingClientRect();
          const style = getComputedStyle(dot);
          return {
            width: box.width,
            height: box.height,
            radius: parseFloat(style.borderTopLeftRadius),
          };
        }),
      };
    });
    check(
      "SelectionDock uses a rounded floating island",
      dockMetrics.radius >= 10,
      dockMetrics.radius,
    );
    check(
      "SelectionDock ink dots are circular",
      dockMetrics.dots.length > 0 &&
        dockMetrics.dots.every(
          (dot) => Math.abs(dot.width - dot.height) < 0.5 && dot.radius >= dot.width / 2 - 0.5,
        ),
      dockMetrics.dots,
    );
    const free = await dock.evaluate((el) => {
      const selection = getSelection();
      if (!selection?.rangeCount || selection.isCollapsed) return false;
      const r = el.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.left >= 0 &&
        r.top >= 0 &&
        r.right <= innerWidth &&
        r.bottom <= innerHeight &&
        [...selection.getRangeAt(0).getClientRects()].every(
          (s) => r.right <= s.left || r.left >= s.right || r.bottom <= s.top || r.top >= s.bottom,
        )
      );
    });
    check("SelectionDock clear of selected text and viewport edges", free);
    await capture(page, prefix + "selection");
    await exact(dock, "书摘图").click();
    const dialog = await inspectModal(page);
    const actions = ["分享图片", "复制图片", "保存图片"];
    await dialog.locator("img, canvas").first().waitFor();
    await dialog.locator("button:enabled").filter({ hasText: "保存图片" }).waitFor();
    for (const label of actions) {
      const action = dialog.getByRole("button", { name: label, exact: true });
      check(label, (await action.isVisible()) && (await action.isEnabled()));
    }
    const paperLabels = ["素白", "暖纸", "墨黑", "浅青"];
    check(
      "excerpt paper palette uses the four named surfaces",
      (await dialog.getByRole("group", { name: "纸色", exact: true }).count()) === 1 &&
        (
          await Promise.all(
            paperLabels.map(async (label) =>
              dialog.getByRole("button", { name: label, exact: true }).isVisible(),
            ),
          )
        ).every(Boolean),
    );
    check(
      "excerpt dialog uses one scroll container with no nested scroll trap",
      await dialog.evaluate((el) => {
        const body = el.querySelector(".ps-drawer-scroll");
        if (!body) return false;
        const nested = [...body.querySelectorAll("*")].filter((node) => {
          const style = getComputedStyle(node);
          return (
            (style.overflowY === "auto" || style.overflowY === "scroll") &&
            node.scrollHeight > node.clientHeight + 2 &&
            node.tagName !== "TEXTAREA"
          );
        });
        return nested.length === 0;
      }),
    );
    await capture(page, prefix + "excerpt");
    await dismiss(page);
    await toggle(true);
    await root.getByRole("button", { name: "更多阅读选项", exact: true }).click();
    await root.getByRole("button", { name: "生成藏书票", exact: true }).click();
    const finisDialog = await inspectModal(page);
    const bookplate = finisDialog.locator("img.reader-bookplate");
    await bookplate.waitFor();
    const bookplateMetrics = await bookplate.evaluate((img) => ({
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      width: img.getBoundingClientRect().width,
      height: img.getBoundingClientRect().height,
    }));
    check(
      "finish bookplate renders a 3:4 PNG preview",
      bookplateMetrics.naturalWidth === 1080 &&
        bookplateMetrics.naturalHeight === 1440 &&
        bookplateMetrics.width > 0 &&
        bookplateMetrics.height > 0,
      bookplateMetrics,
    );
    check(
      "finish bookplate keeps the four paper surfaces",
      (
        await Promise.all(
          ["素白", "暖纸", "墨黑", "浅青"].map(async (label) =>
            finisDialog.getByRole("button", { name: label, exact: true }).isVisible(),
          ),
        )
      ).every(Boolean),
    );
    await capture(page, prefix + "finis");
    await dismiss(page);
    await toggle(true);
    await root.getByRole("button", { name: "排版", exact: true }).click();
    const typoDialog = page.locator("dialog.ps-drawer[open]").last();
    await typoDialog.waitFor();
    const scopeBtn = typoDialog.locator(".reader-scope").first();
    if (await scopeBtn.count()) {
      const scopePad = await scopeBtn.evaluate((el) => {
        const s = getComputedStyle(el);
        return Math.min(parseFloat(s.paddingLeft), parseFloat(s.paddingRight));
      });
      check(
        "reader-scope keeps >= 10px inline padding for capsule breathing room",
        scopePad >= 10,
        scopePad,
      );
    }
    const typoPanel = typoDialog.locator(".ps-sheet-panel.reader-drawer").first();
    await typoPanel.waitFor();
    const typoRadius = await typoPanel.evaluate((element) =>
      parseFloat(getComputedStyle(element).borderTopLeftRadius),
    );
    check("typography drawer has an 18px mobile sheet", !mobile || typoRadius >= 17.5, typoRadius);
    const paperSwatches = typoDialog.getByRole("group", { name: "纸色选项", exact: true });
    await paperSwatches.scrollIntoViewIfNeeded();
    check(
      "typography drawer exposes 8-paper 4x2 swatches",
      (await paperSwatches.isVisible()) && (await paperSwatches.getByRole("button").count()) === 8,
    );
    for (const [name, color] of Object.entries(readingPapers[mode])) {
      const swatch = paperSwatches.getByRole("button", {
        name: new RegExp("^" + name + "(?:（应用底色）)?$"),
      });
      check(
        name + " reading paper",
        (await swatch.isVisible()) &&
          (await swatch.evaluate((el) => getComputedStyle(el).backgroundColor)) === rgb(color) &&
          (await swatch.getAttribute("aria-pressed")) === String(color === readerColor),
      );
    }
    await capture(page, prefix + "typo");
    await typoDialog.getByRole("button", { name: "关闭排版与纸色", exact: true }).click();
    const returnToShelf = root.getByRole("button", { name: "返回书架" });
    if (!(await returnToShelf.isVisible())) await toggle(true);
    await returnToShelf.click();
    await nav(page).waitFor();
    await assertShelfHasNoFocusOutlines(page);
  }

  async function circle(page) {
    await go(page, "共读");
    const switcher = visible(page, '[aria-label="共读分区"]');
    const strip = page.locator('[aria-label="筛选动态"]');
    async function geometry() {
      await settle(page);
      return switcher.evaluate((node) => {
        const header = node.closest("header");
        return [header, header.querySelector("h1"), node].map((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.x, w: r.width };
        });
      });
    }
    await switcher.waitFor();
    const room = await geometry();
    await capture(page, "room");
    await exact(switcher, "书友圈").click();
    await strip.waitFor();
    const feed = await geometry();
    check(
      "书单 filter label",
      (await exact(strip, "书单").isVisible()) && !(await exact(strip, "精选书单").count()),
    );
    const before = await strip.evaluate((el) => {
      const max = el.scrollWidth - el.clientWidth;
      el.scrollLeft = Math.min(61, max);
      return { max, left: el.scrollLeft };
    });
    if (before.max > 0) check("filter actually scrolled", before.left > 0);
    await capture(page, "circle");
    await exact(switcher, "共读室").click();
    await strip.waitFor({ state: "hidden" });
    const again = await geometry();
    await exact(switcher, "书友圈").click();
    await strip.waitFor();
    const back = await geometry();
    const left = await strip.evaluate((el) => el.scrollLeft);
    const delta = (field) =>
      Math.max(
        ...[feed, again, back].flatMap((row) =>
          row.map((b, i) => Math.abs(b[field] - room[i][field])),
        ),
      );
    const dx = delta("x"),
      dw = delta("w");
    result.measurements.circle = {
      dx,
      dw,
      scrollMax: before.max,
      leftBefore: before.left,
      leftAfter: left,
    };
    check("dx === 0", dx === 0, dx);
    check("no width squeeze", dw === 0, dw);
    check("filter scrollLeft restored", left === before.left, left);
    await capture(page, "circle-return");
  }

  async function salon(page) {
    await go(page, "破晓");
    const sections = page.locator('[aria-label="展厅分类"]');
    await exact(sections, "合集").click();
    const filter = page.locator('select[aria-label="筛选合集"]');
    await filter.waitFor();
    const rows = page.locator(".ps-salon-entry[data-preview]");
    const kickers = rows.locator(".ps-salon-kicker");
    await rows.nth(2).waitFor();
    await settle(page);
    const filterOptions = await filter.locator("option").allTextContents();
    check(
      "collection filter options",
      ["全部", "个人发布", "个人合集"].every((label) => filterOptions.includes(label)),
      filterOptions,
    );
    check("个人发布", await exact(kickers, "个人发布").isVisible());
    check("个人合集", await exact(kickers, "个人合集").isVisible());
    check("no official picks", (await page.getByText("官方精选").count()) === 0);
    check("no essay composer on collections", (await exact(page, "写随笔").count()) === 0);
    const separation = await rows.evaluateAll((nodes) => {
      const boxes = nodes.map((node) => node.getBoundingClientRect());
      const gaps = [];
      for (const box of boxes) {
        const below = boxes.find(
          (other) => other.top > box.top && Math.abs(other.left - box.left) <= 1,
        );
        const beside = boxes.find(
          (other) => other.left > box.left && Math.abs(other.top - box.top) <= 1,
        );
        if (below) gaps.push(below.top - box.bottom);
        if (beside) gaps.push(beside.left - box.right);
      }
      return {
        gaps,
        heights: boxes.map((box) => box.height),
        visible: nodes.filter((node, i) => {
          const { top, bottom, left, width } = boxes[i];
          return [top + 3, bottom - 3].every((y) =>
            node.contains(document.elementFromPoint(left + width / 2, y)),
          );
        }).length,
        cards: nodes.map((node) => {
          const style = getComputedStyle(node);
          const prose = node.querySelector(".ps-salon-prose");
          return {
            color: style.backgroundColor,
            accent: style.getPropertyValue("--zone-salon-accent").trim(),
            edge: style.borderLeftColor,
            rim:
              style.borderRightWidth === "1px" &&
              style.borderRightStyle === "solid" &&
              style.borderRightColor !== "rgba(0, 0, 0, 0)" &&
              style.boxShadow !== "none",
            width: parseFloat(style.borderLeftWidth),
            title: getComputedStyle(node.querySelector("h2")).fontSize,
            ink: getComputedStyle(node.querySelector("h2")).color,
            date: node.querySelector("time")?.innerText.trim(),
            lines: prose
              ? prose.getBoundingClientRect().height /
                parseFloat(getComputedStyle(prose).lineHeight)
              : 0,
            footer: node.querySelector("footer")?.getBoundingClientRect().height,
          };
        }),
      };
    });
    result.measurements.salon = separation;
    check(
      "separate entries with accent edge",
      separation.gaps.length >= 2 &&
        separation.gaps.every((gap) => Math.abs(gap - 10) <= 1) &&
        separation.cards.every(
          (card) =>
            card.width >= 2 &&
            card.rim &&
            card.color === rgb(sheetColor) &&
            card.color !== rgb(shellColor) &&
            contrast(card.ink, card.color) >= 4.5 &&
            matchesColor(card.edge, card.accent),
        ),
      separation,
    );
    check(
      "compact title, date, two-line preview and footer",
      separation.cards.every(
        (card) =>
          card.title === "17px" &&
          /^\d\d-\d\d$/.test(card.date) &&
          card.lines > 0 &&
          card.lines <= 2.05 &&
          card.footer > 0 &&
          card.footer < 60,
      ),
      separation.cards,
    );
    if (mobile)
      check(
        "three complete mobile Salon cards fit above navigation",
        separation.visible >= 3 && separation.heights.every((h) => h <= height / 3),
        separation,
      );
    check(
      "pinned poem preview",
      await rows.filter({ hasText: "雾把海岸折起来" }).getByText(/置顶/).isVisible(),
    );
    await capture(page, "salon");
    await filter.selectOption({ label: "个人合集" });
    await rows.nth(1).waitFor({ state: "detached" });
    check(
      "collection filter",
      (await filter.inputValue()) === "personal_collection" &&
        (await rows.count()) === 1 &&
        (await exact(kickers, "个人合集").isVisible()),
    );
    await capture(page, "salon-collections");
    async function linkedList(kind, title) {
      const row = rows.filter({ hasText: title });
      const strip = row.locator(".ps-salon-inclusions-preview");
      await strip.waitFor();
      const preview = await strip.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return {
          titles: [...el.children]
            .filter((child) => child.getClientRects().length)
            .map((child) => child.innerText),
          singleLine:
            box.height <= parseFloat(getComputedStyle(el).lineHeight) + 1 &&
            el.scrollWidth <= el.clientWidth + 1,
        };
      });
      const items = preview.titles.slice(0, -1);
      check(
        kind + " compact linked works preview",
        preview.singleLine &&
          items.length >= 2 &&
          items.length <= 3 &&
          items.every(
            (text, i) => text.includes(catalog[i].title) && text.includes(catalog[i].penName),
          ) &&
          /共\s*4\s*篇/.test(preview.titles.at(-1)),
        preview,
      );
      const reads = await page.evaluate(() => window.qaIpc.detailReads);
      await row.locator("h2 button").press("Enter");
      const drawer = modal(page);
      const list = drawer.locator(".ps-salon-inclusions");
      await list.waitFor();
      const expectedTitle = kind === "thread" ? "讨论详情" : "合集详情";
      check(
        kind + " loads SalonDetailDrawer via IPC",
        (await exact(drawer, expectedTitle).isVisible()) &&
          (await page.evaluate(() => window.qaIpc.detailReads)) > reads,
      );
      const titles = list.locator("button .ps-display-title");
      check(
        kind + " full ordered list",
        JSON.stringify(await titles.allTextContents()) ===
          JSON.stringify(catalog.map((item) => item.title)),
      );
      check(
        kind + " independent wishlist actions",
        (await list.getByRole("button", { name: /想读/ }).count()) === 4,
      );
      for (const item of catalog) {
        check(
          kind + " curator note for " + item.slug,
          await exact(list, item.curatorNote).isVisible(),
        );
      }
      await capture(page, "salon-" + kind + "-detail");
      await titles.last().scrollIntoViewIfNeeded();
      await capture(page, "salon-" + kind + "-works");
      await dismiss(page);
    }
    await linkedList("collection", "春日短篇集");
    await exact(sections, "随笔").click();
    const quote = rows.locator(".ps-salon-quote");
    await quote.waitFor();
    check(
      "quoted note has its own rule",
      await quote.evaluate(
        (el) =>
          el.innerText.includes("旧港的钟声") &&
          parseFloat(getComputedStyle(el).borderLeftWidth) >= 2,
      ),
    );
    await capture(page, "salon-note");
    await exact(sections, "讨论").click();
    await exact(kickers, "讨论 · 文章单").waitFor();
    await capture(page, "salon-thread");
    await linkedList("thread", "四种写海的方法");
  }

  async function library(page) {
    await page.evaluate(() => localStorage.setItem("ps_v3_reading_focus", "hint"));
    await go(page, "破晓");
    await exact(page.locator('[aria-label="破晓分区"]'), "文库").click();
    const searchToggle = page.getByRole("button", { name: "搜索破晓内容", exact: true });
    check(
      "library search starts collapsed",
      (await searchToggle.getAttribute("aria-expanded")) === "false",
    );
    await searchToggle.click();
    const searchInput = page.locator('input[placeholder="搜索篇名或笔名"]');
    check("library search expands with the catalog placeholder", await searchInput.isVisible());
    const closeSearch = page.getByRole("button", { name: "关闭搜索", exact: true });
    await closeSearch.click();
    await searchInput.waitFor({ state: "hidden" });
    const entries = visible(page, ".ps-library-entries .ps-library-entry");
    const work = entries.filter({ hasText: "候潮小记" });
    await work.waitFor();
    const catalogTrigger = page.locator(".ps-library-edition-trigger");
    check(
      "library deduplicates repeated work slugs",
      (await entries.count()) === catalog.length && (await work.count()) === 1,
    );
    check(
      "library count header reports distinct works",
      await catalogTrigger.getByText("全部作品 · " + catalog.length, { exact: true }).isVisible(),
    );
    await settle(page);
    const metadata = await entries.evaluateAll((rows) =>
      rows.map((row) => {
        const title = row.querySelector(".ps-display-title");
        const meta = row.querySelector(".ps-entry-meta");
        const author = row.querySelector(".ps-library-author");
        const words = row.querySelector(".ps-library-words");
        if (!title) return null;
        const box = row.getBoundingClientRect();
        const right = box.right - parseFloat(getComputedStyle(row).paddingRight);
        return {
          title: title.textContent.trim(),
          author: author?.textContent.trim() ?? "",
          count: words?.innerText.trim(),
          aligned:
            row.scrollWidth <= row.clientWidth + 1 &&
            (!meta ||
              (meta.scrollWidth <= meta.clientWidth + 1 &&
                getComputedStyle(meta).textAlign === "right" &&
                Math.abs(right - meta.getBoundingClientRect().right) <= 2)),
        };
      }),
    );
    check(
      "typographic catalog right-aligned author and word count",
      catalog.every((item) => {
        const row = metadata.find((row) => row?.title === item.title);
        const expectedAuthor = item.penName === "佚名" ? "" : item.penName;
        return (
          row?.aligned &&
          row.author === expectedAuthor &&
          row.count ===
            (item.wordCount ? item.wordCount.toLocaleString("zh-CN") + " 字" : undefined)
        );
      }),
      metadata,
    );
    check(
      "grouped Library sheet",
      (await background(page.locator(".ps-library-entries"))) === rgb(sheetColor),
    );
    check(
      "library rows stay pure typographic without dot badges",
      (await entries.locator(".ps-library-track").count()) === 0,
    );
    const shell = async () =>
      page.evaluate(() => {
        const root = document.documentElement;
        return [
          root.dataset.paper,
          root.dataset.theme,
          getComputedStyle(root).getPropertyValue("--bg-page").trim(),
          getComputedStyle(document.body).backgroundColor,
          getComputedStyle(document.querySelector("main") ?? root).backgroundColor,
        ];
      });
    const before = await shell();
    const behind = await background(page.locator('[aria-label="破晓分区"]'));
    await capture(page, "library");
    await work.click();
    const dialog = page.locator("dialog[data-ps-library-reader][open]");
    const prose = dialog
      .getByText("旧港的钟声响过", { exact: false })
      .filter({ visible: true })
      .first();
    await prose.waitFor();
    await settle(page);
    const paper = await background(prose);
    result.measurements.library = { paper, behind, metadata };
    // Library reader follows the unified APP/reading paper palette.
    check("Library paper matches unified reading surface", matchesColor(paper, readerColor), paper);
    const readerChrome = await page.evaluate(() => window.qaIpc.chrome);
    check(
      "Library system chrome matches paper",
      matchesColor(readerChrome, readerColor),
      readerChrome,
    );
    check("work loaded via IPC", await page.evaluate(() => window.qaIpc.workReads > 0));
    await capture(page, "library-reading");
    await prose.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    const toolbar = dialog.getByRole("toolbar", { name: "选中文字操作" });
    await toolbar.waitFor();
    check(
      "selection toolbar belongs to the active library modal and enters the top layer",
      await toolbar.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return (
          el.matches(":popover-open") &&
          el.closest("dialog")?.matches(":modal") &&
          box.left >= 0 &&
          box.right <= innerWidth &&
          box.top >= 0 &&
          box.bottom <= innerHeight
        );
      }),
    );
    await capture(page, "library-selection");
    await exact(toolbar, "本机标注").click();
    await toolbar.getByLabel("自选颜色").fill("#6ebdb1");
    await exact(toolbar, "应用").click();
    await toolbar.waitFor({ state: "hidden" });
    check(
      "library local color",
      await page.evaluate(() =>
        [...CSS.highlights.keys()].some((name) => /^ps-mark-\d+-6ebdb1$/.test(name)),
      ),
    );
    await page.waitForSelector(".ps-work-canvas[data-guide-axis]", { state: "attached" });
    check(
      "library guide visible",
      (await dialog.locator(".ps-editorial-html [data-focused]").count()) === 1,
    );
    await page.evaluate(() => window.getSelection().removeAllRanges());
    await toolbar.waitFor({ state: "hidden" });
    const searchChapter = dialog
      .locator(".ps-work-bottom")
      .getByRole("button", { name: "搜索", exact: true });
    if (!(await searchChapter.isVisible())) await page.mouse.click(width / 2, height / 2);
    await searchChapter.click();
    const query = page.getByRole("searchbox", { name: "搜索本章" });
    await query.fill("春风");
    const hit = page.getByRole("button", { name: "春风吹过。" });
    await hit.waitFor();
    check("library inline search", await hit.isVisible());
    await hit.click();
    await query.waitFor({ state: "hidden" });
    const adjacent = dialog.locator(".ps-adjacent-works");
    async function neighbours(index, prev, next) {
      await dialog
        .getByRole("heading", { level: 1, name: catalog[index].title, exact: true })
        .waitFor();
      await settle(page);
      if (prev === null && next === null) {
        check("standalone work has no adjacent links", (await adjacent.count()) === 0);
        return;
      }
      await adjacent.scrollIntoViewIfNeeded();
      const layout = await adjacent.evaluate((bar) => {
        const bounds = bar.getBoundingClientRect();
        return [...bar.querySelectorAll("button")].map((button) => {
          const style = getComputedStyle(button);
          const box = button.getBoundingClientRect();
          const label = button.querySelector(".ps-ui-label");
          const title = button.querySelector(".ps-display-title");
          const left = button.dataset.direction === "prev";
          const edge = left ? "left" : "right";
          const labelRect = label?.getBoundingClientRect();
          const titleRect = title?.getBoundingClientRect();
          return {
            label: label?.innerText,
            direction: button.dataset.direction,
            title: title?.innerText,
            textAlign: style.textAlign,
            alignItems: style.alignItems,
            edgeDelta: Math.abs(box[edge] - bounds[edge]),
            labelDelta: labelRect ? Math.abs(labelRect[edge] - box[edge]) : null,
            titleDelta: titleRect ? Math.abs(titleRect[edge] - box[edge]) : null,
            aligned:
              style.textAlign === edge &&
              (left
                ? ["flex-start", "start", "flow-start"].includes(style.alignItems)
                : ["flex-end", "end", "flow-end"].includes(style.alignItems)) &&
              Math.abs(box[edge] - bounds[edge]) <= 1 &&
              [labelRect, titleRect].every((r) => r && Math.abs(r[edge] - box[edge]) <= 2),
          };
        });
      });
      const expected = [
        ["上一篇", prev],
        ["下一篇", next],
      ].filter(([, i]) => i !== null);
      check(
        "physical previous/next alignment for " + catalog[index].slug,
        layout.length === expected.length &&
          expected.every(
            ([label, i], n) =>
              layout[n].aligned &&
              layout[n].direction === (label === "上一篇" ? "prev" : "next") &&
              layout[n].label === label &&
              layout[n].title === catalog[i].title,
          ),
        layout,
      );
      await capture(page, "library-adjacent-" + catalog[index].slug);
    }
    await neighbours(1, 0, 2);
    await exact(adjacent, "上一篇").click();
    await neighbours(0, null, 1);
    await exact(adjacent, "下一篇").click();
    await dialog.getByRole("heading", { level: 1, name: catalog[1].title, exact: true }).waitFor();
    await exact(adjacent, "下一篇").click();
    await neighbours(2, 1, null);
    await dialog.getByRole("button", { name: "返回", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await entries.filter({ hasText: catalog[3].title }).click();
    await neighbours(3, null, null);
    await capture(page, "library-standalone");
    await dialog.getByRole("button", { name: "返回", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await work.waitFor();
    await settle(page);
    const after = await shell();
    const { chrome, paperWrites } = await page.evaluate(() => window.qaIpc);
    check("Library exit restores system chrome", matchesColor(chrome, shellColor), chrome);
    check("Library leaves saved shelf paper intact", paperWrites === 0, paperWrites);
    const restored = await background(page.locator('[aria-label="破晓分区"]'));
    check(
      "Library exit restores shell paper and theme",
      JSON.stringify(before) === JSON.stringify(after) && restored === behind,
      restored,
    );
    await capture(page, "library-return");
  }

  if (values["library-only"]) {
    await session(true, (page) => step(page, "library", () => library(page)));
    check("page errors", pageErrors === 0, pageErrors);
    check("console errors", consoleErrors === 0, consoleErrors);
    check("external requests", external === 0, external);
    return result;
  }
  await session(false, async (page) => {
    await step(page, "shelf-empty", async () => {
      await exact(page, "书架还是空的").waitFor();
      check("zero books", (await page.locator("[data-shelf-book]").count()) === 0);
      const emptyShelf = await page.evaluate(() => {
        const heading = [...document.querySelectorAll("h2")].find(
          (node) => node.textContent?.trim() === "书架还是空的",
        );
        const hero = heading?.closest("section");
        const shelf = document.querySelector('[aria-label="书架"]');
        const header = shelf?.querySelector("header");
        const canvas = document.createElement("canvas").getContext("2d");
        const normalize = (value) => {
          if (!canvas) return value;
          canvas.fillStyle = value;
          return canvas.fillStyle;
        };
        const pageToken = getComputedStyle(document.documentElement)
          .getPropertyValue("--bg-page")
          .trim();
        const heroBackground = hero ? getComputedStyle(hero).backgroundColor : "";
        return {
          headerHeight: header?.getBoundingClientRect().height ?? 0,
          heroBackground,
          pageToken,
          transparent: heroBackground === "transparent" || heroBackground === "rgba(0, 0, 0, 0)",
          matchesPage: normalize(heroBackground) === normalize(pageToken),
        };
      });
      check("empty bookshelf keeps its 56px header", emptyShelf.headerHeight >= 56, emptyShelf);
      check(
        "empty bookshelf hero follows --bg-page without a white slab",
        emptyShelf.transparent || emptyShelf.matchesPage,
        emptyShelf,
      );
      const hero = page
        .locator("section")
        .filter({ has: page.getByRole("heading", { name: "书架还是空的" }) })
        .last();
      const primaryBtn = hero.getByRole("button", { name: "导入本地电子书", exact: true });
      await primaryBtn.evaluate((button) =>
        Promise.all(button.getAnimations().map((animation) => animation.finished.catch(() => {}))),
      );
      const primary = await primaryBtn.evaluate((button) => {
        const css = getComputedStyle(button);
        const before = getComputedStyle(button, "::before");
        const box = button.getBoundingClientRect();
        const parent = button.closest("section").getBoundingClientRect();
        return {
          ink: css.getPropertyValue("--ink-primary").trim(),
          background: css.backgroundColor,
          foreground: css.color,
          border: css.borderTopColor,
          insetFrame: before.content !== "none" && before.borderTopWidth === "1px",
          solid: css.backgroundImage === "none" && css.opacity === "1",
          radius: css.borderRadius,
          width: box.width,
          height: box.height,
          offset: Math.abs(box.left + box.width / 2 - parent.left - parent.width / 2),
          arictia: !!button.closest(".ps-arictia-btn"),
        };
      });
      const ink = dark ? "#e6e7e9" : "#18181b";
      check(
        "empty import uses editorial paper-framed hero CTA",
        primary.solid &&
          matchesColor(primary.ink, ink) &&
          primary.foreground === rgb(ink) &&
          primary.background !== rgb(ink) &&
          primary.insetFrame &&
          contrast(primary.foreground, primary.background) >= 4.5 &&
          contrast(primary.border, primary.background) >= 3.0,
        primary,
      );
      check(
        "centered import has 5px corners and a full hero target",
        !primary.arictia &&
          (await hero.locator(".ps-arictia-btn").count()) === 0 &&
          primary.offset <= 2 &&
          primary.radius === "5px" &&
          primary.width >= 44 &&
          primary.height >= 52,
        primary,
      );
      await inspectShelf(page, "shelf-empty");
    });
    await step(page, "shelf-import", async () => {
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        exact(page, "导入本地电子书").click(),
      ]);
      await chooser.setFiles(files());
      await page.locator("[data-shelf-book]").nth(1).waitFor();
      await page.reload({ waitUntil: "domcontentloaded" });
      for (const { title } of fixtures)
        await page.locator("[data-shelf-book]").filter({ hasText: title }).first().waitFor();
      check("two persisted imports", (await page.locator("[data-shelf-book]").count()) === 2);
      const importButton = page.getByRole("button", { name: "导入", exact: true }).first();
      await importButton.waitFor();
      const importControl = await importButton.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        return {
          text: button.innerText.trim(),
          width: rect.width,
          height: rect.height,
          arictia: button.matches(".ps-arictia-btn"),
        };
      });
      check("populated shelf import is a routine button", !importControl.arictia, importControl);
      check(
        "populated shelf import has full text and a coarse target",
        importControl.text === "导入" && importControl.width >= 44 && importControl.height >= 44,
        importControl,
      );
      const viewSort = page.getByRole("button", { name: "视图与排序", exact: true }).first();
      check(
        "bookshelf view and sort control is merged",
        (await viewSort.isVisible()) &&
          (await page.getByRole("button", { name: "排序书架", exact: true }).count()) === 0,
      );
      await inspectShelf(page, "shelf-populated");
      await assertShelfHasNoFocusOutlines(page);
    });
    for (const book of fixtures) await step(page, "read-" + book.ext, () => read(page, book));
    if (!values["reader-only"]) await step(page, "circle", () => circle(page));
  });

  // Exercise all four layout engines in both themes without changing the immersive journeys.
  const layout = {
    360: "scroll",
    390: "vertical",
    834: "paged",
    1024: "paged",
    1280: "paged",
    1440: "spread",
  }[width];
  await session(
    false,
    async (page) => {
      await step(page, "reader-" + layout, async () => {
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser"),
          exact(page, "导入本地电子书").click(),
        ]);
        await chooser.setFiles(files(true)[0]);
        await read(page, fixtures[0], layout);
      });
    },
    {
      prefs: {
        ...typography,
        showHeaderFooterMeta: true,
        pageTurnMode: layout === "paged" || layout === "spread" ? "none" : "scroll",
        writingDirection: layout === "vertical" ? "vertical-rl" : "horizontal",
        twoColumnDesktop: layout === "spread",
      },
    },
  );

  if (values["reader-only"]) {
    check("page errors", pageErrors === 0, pageErrors);
    check("console errors", consoleErrors === 0, consoleErrors);
    check("external requests", external === 0, external);
    return result;
  }

  const settingsItems = ["导出本地备份", "从本地备份恢复", "本机存储", "应用锁与隐私", "关于破晓"];
  const gear = (page) => page.getByRole("button", { name: "设置", exact: true });

  async function cyclePapers(page) {
    await go(page, "我的");
    const group = page.getByRole("group", { name: "界面纸色", exact: true });
    await group.waitFor();
    check("four interface papers", (await group.getByRole("button").count()) === 4);
    // Each viewport runs twice. Finish both cycles on Gallery for the remaining journeys.
    for (const [key, label, surface, sheet] of papers[mode]) {
      const button = group.getByRole("button", { name: label, exact: true });
      await button.click();
      await page
        .locator('html[data-theme="' + mode + '"][data-paper="' + key + '"]')
        .waitFor({ state: "attached" });
      await settle(page);
      const actual = await button.evaluate((el) => {
        const css = getComputedStyle(document.documentElement);
        return {
          page: css.getPropertyValue("--bg-page").trim(),
          sheet: css.getPropertyValue("--bg-sheet").trim(),
          sample: getComputedStyle(el).backgroundColor,
          text: getComputedStyle(el).color,
          control: css.getPropertyValue("--border-control").trim(),
          card: getComputedStyle(el.closest(".ps-card")).backgroundColor,
          chrome: window.qaIpc.chrome,
        };
      });
      check(
        label + " is exclusively selected",
        (await button.getAttribute("aria-pressed")) === "true" &&
          (await group.locator('[aria-pressed="true"]').count()) === 1,
      );
      check(
        label + " page, sample and sheet",
        matchesColor(actual.page, surface) &&
          matchesColor(actual.sheet, sheet) &&
          actual.sample === rgb(surface) &&
          actual.card === rgb(sheet),
        actual,
      );
      check(label + " system chrome", matchesColor(actual.chrome, surface), actual.chrome);
      check(
        label + " paper contrast",
        contrast(actual.text, actual.sample) >= 4.5 &&
          contrast(actual.control, actual.sample) >= 3 &&
          contrast(actual.control, actual.card) >= 3,
        actual,
      );
      await capture(page, "profile-paper-" + key);
    }
    await page.waitForFunction(() => window.qaIpc.appearanceWrites > 0);
    const writes = await page.evaluate(() => window.qaIpc.paperWrites);
    check("interface papers leave typography alone", writes === 0, writes);
  }

  await session(true, async (page) => {
    await step(page, "salon", () => salon(page));
    await step(page, "library", () => library(page));
    await step(page, "profile", async () => {
      await go(page, "我的");
      await exact(page, "跨设备云同步").waitFor();
      await exact(page, "本机书架").waitFor();
      check("guest profile has no 破 initial", (await exact(page, "破").count()) === 0);
      await gear(page).waitFor();
      const gearPosition = await gear(page).evaluate((el) => {
        const header = el.closest("header");
        if (!header) return false;
        const rect = el.getBoundingClientRect();
        return (
          rect.right >= header.getBoundingClientRect().right - 24 && rect.top < innerHeight / 4
        );
      });
      check("top-right settings gear", gearPosition);
      const signIn = page.locator(".profile-identity-card .profile-signin-cta");
      const signInColors = await signIn.evaluate((el) => ({
        text: getComputedStyle(el).color,
        background: getComputedStyle(el).backgroundColor,
        border: getComputedStyle(el).borderTopColor,
      }));
      const ink = dark ? "#e6e7e9" : "#18181b";
      check(
        "guest sign-in uses editorial paper-framed CTA",
        signInColors.text === rgb(ink) &&
          signInColors.background !== rgb(ink) &&
          contrast(signInColors.text, signInColors.background) >= 4.5 &&
          contrast(signInColors.border, signInColors.background) >= 3.0,
        signInColors,
      );
      for (const label of settingsItems)
        check(label + " absent from dashboard", !(await exact(page, label).count()));
      const cards = page.locator(
        ".ps-card:is(.profile-identity-card,.profile-archive,.profile-appearance-card,.profile-sync-card)",
      );
      const surfaces = await cards.evaluateAll((els) =>
        els.map((el) => ({
          color: getComputedStyle(el).backgroundColor,
          rim:
            getComputedStyle(el).borderRightWidth === "1px" &&
            getComputedStyle(el).boxShadow !== "none",
          standalone: !el.parentElement.closest(".ps-card"),
          top: getComputedStyle(el).borderTopWidth,
          archive: el.classList.contains("profile-archive"),
        })),
      );
      check(
        "independent profile paper cards",
        surfaces.length === 4 &&
          surfaces.every((s) => s.standalone && s.rim && s.color === rgb(sheetColor)) &&
          surfaces.some((s) => s.archive && s.top === "2px"),
        surfaces,
      );
      const archive = page.locator(".ps-card.profile-archive");
      for (const label of ["阅读档案", "全部笔记与划线", "生成阅读报告"])
        check(label + " in reading archive", await exact(archive, label).isVisible());
      check(
        "sync status card",
        await exact(page.locator(".profile-sync-card"), "未连接").isVisible(),
      );
      const profileSwitch = page.locator('.profile-switch [role="switch"]').first();
      await profileSwitch.waitFor();
      const switchMetrics = await profileSwitch.evaluate((button) => {
        const track = button.querySelector(":scope > span");
        const thumb = track?.firstElementChild;
        const trackBox = track?.getBoundingClientRect();
        const thumbBox = thumb?.getBoundingClientRect();
        return {
          trackWidth: trackBox?.width ?? 0,
          trackHeight: trackBox?.height ?? 0,
          trackRadius: track ? parseFloat(getComputedStyle(track).borderTopLeftRadius) : 0,
          thumbWidth: thumbBox?.width ?? 0,
          thumbHeight: thumbBox?.height ?? 0,
          thumbRadius: thumb ? parseFloat(getComputedStyle(thumb).borderTopLeftRadius) : 0,
        };
      });
      check(
        "WarmSwitch renders a rounded pill track",
        switchMetrics.trackWidth >= 44 &&
          switchMetrics.trackHeight >= 26 &&
          switchMetrics.trackRadius >= switchMetrics.trackHeight / 2,
        switchMetrics,
      );
      check(
        "WarmSwitch renders a circular thumb",
        Math.abs(switchMetrics.thumbWidth - switchMetrics.thumbHeight) < 0.5 &&
          switchMetrics.thumbRadius >= switchMetrics.thumbWidth / 2 - 0.5,
        switchMetrics,
      );
      check(
        "no fake sync success",
        !(await page.getByText(/同步成功|已与云盘同步|备份已导出/).count()),
      );
      await capture(page, "profile");
      await page.locator(".profile-sync-card").scrollIntoViewIfNeeded();
      await capture(page, "profile-appearance-sync");
    });
    await step(page, "interface-papers", () => cyclePapers(page));
    for (const [id, title] of [
      ["sync", "跨设备云同步"],
      ["notes", "全部笔记与划线"],
      ["report", "生成阅读报告"],
      ["about", "关于破晓"],
      ["backup", "导出本地备份"],
    ]) {
      await step(page, id, async () => {
        await go(page, "我的");
        const settings = id === "about" || id === "backup";
        if (settings) {
          await gear(page).click();
          await exact(modal(page), "设置与系统").waitFor();
          const menu = await inspectModal(page);
          for (const label of settingsItems)
            check("settings contains " + label, await exact(menu, label).isVisible());
          if (id === "about") await capture(page, "profile-settings");
          await exact(menu, title).click();
          await menu.getByRole("button", { name: "返回设置与系统" }).waitFor();
        } else {
          await exact(
            page.locator(id === "sync" ? ".profile-sync-card" : ".profile-archive"),
            title,
          ).click();
        }
        if (id === "notes") await exact(modal(page), "还没有笔记").waitFor();
        if (id === "report")
          await modal(page).locator('canvas[aria-label$="阅读报告预览"]').waitFor();
        const dialog = await inspectModal(page);
        const text = await dialog.innerText();
        if (id === "sync") {
          check(
            "cloud setup explains personal storage",
            /个人云盘/.test(text) && /进度/.test(text) && /笔记/.test(text),
          );
          check("disconnected status", !/已连接|已与云盘同步|同步成功/.test(text));
          const driveConnect = dialog.getByRole("button", {
            name: "一键连接 Google Drive",
            exact: true,
          });
          await driveConnect.waitFor();
          const driveControl = await driveConnect.evaluate((button) => ({
            arictia: button.matches(".ps-arictia-btn"),
            visible: Boolean(button.getClientRects().length),
          }));
          check("Google Drive connect is immediately visible", driveControl.visible, driveControl);
          check("Google Drive connect is a routine button", !driveControl.arictia, driveControl);
          await capture(page, "sync");
          await driveConnect.click();
          const error = dialog.getByRole("alert").filter({
            hasText: dark ? "服务端凭据缺失或无效" : "授权配置不匹配",
          });
          await error.waitFor();
          await error.scrollIntoViewIfNeeded();
          check(
            "Drive exchange failure explains provider fallback",
            /其他云盘/.test(await error.innerText()) &&
              /坚果云/.test(await error.innerText()) &&
              (await dialog.getByRole("group", { name: "选择个人云盘" }).isVisible()),
          );
          check(
            "one simulated Drive exchange",
            await page.evaluate(() => window.qaIpc.driveExchanges === 1),
          );
          check(
            "failed authorization never reports success",
            !/已连接|同步成功|gdrive_/.test(await dialog.innerText()),
          );
        } else if (id === "notes") {
          check("honest empty notes", /还没有笔记|暂无笔记/.test(text) && /划线|选中/.test(text));
        } else if (id === "report") {
          await dialog.locator("button:enabled").filter({ hasText: "保存高清阅读报告" }).waitFor();
          check(
            "book titles private by default",
            (await dialog
              .getByRole("switch", { name: "显示书名" })
              .getAttribute("aria-checked")) === "false",
          );
          check(
            "report preview generated locally",
            !/报告图片生成失败/.test(await dialog.innerText()),
          );
        } else if (id === "about") {
          await exact(dialog, "检查更新").waitFor();
          await dialog.getByText(/当前服务器（默认）/).waitFor();
          await capture(page, "about");
          await exact(dialog, "前往破晓主站").click();
          check(
            "opens main site",
            await page.evaluate(() => window.qaIpc.externalUrl === "https://powlshaw.com/"),
          );
          await exact(dialog, "高级 / 网络连接").scrollIntoViewIfNeeded();
        } else {
          check("backup scope", /进度/.test(text) && /笔记/.test(text) && /原书|原文件/.test(text));
          await capture(page, "backup");
          await exact(dialog, "导出备份").click();
          await dialog.getByText(/已取消导出|导出已取消/).waitFor();
          check("picker cancelled once", await page.evaluate(() => window.qaIpc.cancelled === 1));
          check(
            "no success or failure on cancel",
            !/备份已导出|导出成功|导出失败/.test(await dialog.innerText()),
          );
        }
        const shots = {
          backup: "backup-cancel",
          sync: "sync-drive-fallback",
          about: "about-network",
        };
        await capture(page, shots[id] ?? id);
        if (settings) {
          await dialog.getByRole("button", { name: "返回设置与系统" }).click();
          await exact(dialog, "设置与系统").waitFor();
        }
        await dismiss(page);
      });
    }
  });
  await session(
    true,
    async (page) => {
      await step(page, "member-profile", async () => {
        await go(page, "我的");
        await exact(page.locator(".profile-identity-card"), "小满").waitFor();
        await capture(page, "profile-member");
      });
      await step(page, "offline-download", async () => {
        await go(page, "共读");
        await exact(page, "港口来信").waitFor();
        const download = page.getByRole("button", { name: "下载整本后阅读" });
        await download.click();
        const retry = page.getByRole("button", { name: "重新下载", exact: true });
        await retry.waitFor();
        check(
          "download error retains an explicit retry",
          (await page
            .getByRole("alert")
            .filter({ hasText: "无法连接主站，请检查网络后重试" })
            .isVisible()) && (await page.evaluate(() => window.qaIpc.downloads === 1)),
        );
        await capture(page, "room-download-retry");
        await retry.click();
        await page.getByRole("button", { name: "开始阅读" }).waitFor();
        check(
          "one retry refreshes the local shelf",
          await page.evaluate(() => window.qaIpc.downloads === 2),
        );
        check(
          "co-reading lobby displays local shelf cover fallback after download",
          await page
            .locator(".ps-book-cover img")
            .first()
            .evaluate((img) => {
              return (
                img.complete &&
                img.naturalWidth > 0 &&
                img.getAttribute("src")?.startsWith("data:image/png")
              );
            }),
        );
        await capture(page, "room-offline-ready");
      });
    },
    { member: true },
  );
  stage = "runtime";
  check(
    "zero horizontal overflow",
    result.measurements.maxHorizontalOverflow === 0,
    result.measurements.maxHorizontalOverflow,
  );
  result.measurements.errors = { consoleErrors, pageErrors, external };
  check("console errors", consoleErrors === 0, consoleErrors);
  check("page errors", pageErrors === 0, pageErrors);
  check("external requests", external === 0, external);
  return result;
}

await mkdir(output, { recursive: true });
const report = {
  sources: values["reader-only"]
    ? {
        browser: [
          "shelf",
          "txt",
          "md",
          "reader-toc",
          "reader-search-ime",
          "reader-search-viewport",
          "scroll",
          "vertical",
          "paged",
          "spread",
        ],
      }
    : values["library-only"]
      ? { fixtureIpc: ["library"] }
      : {
          browser: [
            "shelf",
            "txt",
            "md",
            "circle",
            "reader-toc",
            "reader-search-ime",
            "reader-search-viewport",
            "scroll",
            "vertical",
            "paged",
            "spread",
          ],
          fixtureIpc: [
            "salon",
            "library",
            "profile",
            "interface-papers",
            "sync",
            "notes",
            "report",
            "about",
            "backup",
            "member-profile",
            "offline-download",
          ],
        },
  runs: [],
  complete: false,
};
const save = () => writeFile(join(output, "qa-report.json"), JSON.stringify(report) + "\n", "utf8");
const executablePath = [
  process.env.CHROME_PATH,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].find((p) => p && existsSync(p));
let browser;
try {
  browser = await chromium.launch({ headless: true, ...(executablePath && { executablePath }) });
  for (const [width, height] of dimensions) {
    for (const dark of [false, true]) {
      const run = await journeys(browser, width, height, dark);
      report.runs.push(run);
      if (run.failures.length) process.exitCode = 1;
      console.log(
        run.key,
        run.passed + " passed",
        run.failures.length + " failed",
        run.screenshots.length + " PNGs",
      );
      await save();
    }
  }
  const expectedRuns = dimensions.length * 2;
  report.complete =
    report.runs.length === expectedRuns &&
    report.runs.every(({ failures }) => failures.length === 0);
  if (!report.complete) process.exitCode = 1;
} catch {
  process.exitCode = 1;
  report.error = browser ? "Browser run interrupted" : "Chromium launch failed";
} finally {
  await browser?.close().catch(() => {
    process.exitCode = 1;
  });
  await save();
}
