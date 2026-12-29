import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { describe, it } from "vitest";

const directory = new URL("../apps/client/src/features/coreading/", import.meta.url);
const drawer = readFileSync(new URL("CoReadingDetailDrawer.tsx", directory), "utf8");
const lobby = readFileSync(new URL("CoReadingLobby.tsx", directory), "utf8");

// Screen both components even when the full client copy check isn't running.
const bannedCopy = [
  /\uFFFD|\?{3,}|D94/i,
  /\b(?:Tauri|Rust|SQLite3?|SQLCipher|SQL|FTS5|Turso|libSQL|Capacitor|Vite|React|WebView)\b/i,
  /\b(?:PKCE|BYOS|Outbox|policy_mask|FOLIOS|THREADS|IPC|API|SDK|DTO|JWT|OAuth2?)\b/i,
  /\b(?:DevTools|debug|TODO|FIXME|WIP|mock|stub|demo)\b/i,
  /零网页|零演示|100%\s*原生|实色净纸|官方精选|让第一本书|离线写下的随笔|精选书单|DAWN\s+SUN-BIRD/i,
  /暂不支持|调试|联调|开发|占位(?:符|文案|页面)|(?:模拟|演示)数据|假数据|待接入/,
];

for (const [name, source] of Object.entries({ drawer, lobby })) {
  describe(name, () => {
    it("keeps technical terms and placeholder copy out of the interface", () => {
      const content = source.replace(/^\s*\/\/.*$/gm, "").replace(/from ["']react["']/g, "");
      for (const pattern of bannedCopy) assert.ok(!pattern.test(content), pattern.source);
    });

    it("avoids the medium breakpoint and forced style overrides", () => {
      assert.ok(!/\bmd:|!important/i.test(source));
    });

    it("uses the shared icon system", () => {
      assert.ok(!/["']lucide-react["']/.test(source));
    });
  });
}

const withdrawal =
  drawer.match(/\{book\.canWithdraw && view\.onWithdrawBook && \([\s\S]*?<\/section>/)?.[0] ?? "";
const handler = drawer.match(/async function withdrawBook\(\) \{[\s\S]*?\n  \}/)?.[0] ?? "";
const cancel = drawer.match(/function cancelWithdrawal\(\) \{[\s\S]*?\n  \}/)?.[0] ?? "";
const buttons = withdrawal.match(/<button\b[\s\S]*?<\/button>/g) ?? [];

function button(label: string) {
  const control = buttons.find((item) => item.includes(label));
  assert.ok(control, label);
  return control;
}

describe("共读书目撤下", () => {
  it("remounts clean confirmation and error state on book changes and reopening", () => {
    assert.ok(/current && \(\s*<CoReadingDetailDrawer\s+key=\{current\.id\}/.test(lobby));
    assert.ok(lobby.includes("onClose={() => setBookId(null)}"));
    assert.ok(/<BookDetail\s+key=\{JSON\.stringify\(\[book\.id,/.test(drawer));
    const detail = drawer.slice(drawer.indexOf("function BookDetail("));
    assert.ok(detail.includes("const [confirmWithdraw, setConfirmWithdraw] = useState(false)"));
    assert.ok(detail.includes('const [withdrawError, setWithdrawError] = useState("")'));
  });

  it("ignores a late withdrawal response when the original drawer has unmounted", () => {
    assert.match(
      handler,
      /await view\.onWithdrawBook\(book\.id\);\s*if \(drawerContent\.current\) onClose\(\)/,
    );
    assert.match(handler, /catch \{\s*if \(withdrawCancel\.current\) setWithdrawError/);
  });

  it("opens confirmation before submitting and focuses cancel first", () => {
    assert.match(button("撤下本书"), /onClick=\{\(\) => setConfirmWithdraw\(true\)\}/);
    assert.match(button("取消"), /\bautoFocus\b/);
    assert.match(button("取消"), /onClick=\{cancelWithdrawal\}/);
    assert.doesNotMatch(button("确认撤下"), /\bautoFocus\b/);
    assert.match(button("确认撤下"), /onClick=\{withdrawBook\}/);
  });

  it("cancels on Escape before the drawer closes and restores trigger focus", () => {
    const keys = drawer.match(/onKeyDownCapture=\{[\s\S]*?\}\}/)?.[0] ?? "";
    assert.ok(keys.includes('event.key !== "Escape"'));
    assert.match(keys, /event\.preventDefault\(\);\s*event\.stopPropagation\(\)/);
    assert.match(keys, /if \(!event\.repeat\) cancelWithdrawal\(\)/);
    assert.match(cancel, /setConfirmWithdraw\(false\)/);
    assert.match(cancel, /withdrawTrigger\.current\?\.focus\(\)/);
    assert.match(button("撤下本书"), /ref=\{withdrawTrigger\}/);
  });

  it("wraps the actions as whole buttons on narrow screens", () => {
    assert.match(
      withdrawal,
      /<div className="[^"]*flex-wrap[^"]*">\s*<button\s+ref=\{withdrawCancel\}/,
    );
    for (const label of ["取消", "确认撤下"]) assert.match(button(label), /whitespace-nowrap/);
  });

  it("explains the effect on new and enrolled readers in the confirmation", () => {
    assert.match(
      withdrawal,
      /confirmWithdraw \?[\s\S]*撤下后将从共读大厅隐藏本书并停止新成员报名，已报名的书友仍可继续阅读与讨论，不会清空他人的本地内容。/,
    );
  });

  it("directs readers with cached files to the separate shelf action", () => {
    assert.match(
      withdrawal,
      /book\.offlineCached && \(\s*<p[^>]*>\s*撤下大厅书目不会自动清除你本机的离线文件，如需释放空间可在书架中选择「清除离线内容」。/,
    );
  });

  for (const label of ["撤下本书", "确认撤下", "取消"]) {
    it(`gives ${label} a minimum 44 by 44 pixel target`, () => {
      const classes = button(label)
        .match(/className="([^"]+)"/)?.[1]
        ?.split(/\s+/);
      assert.ok(classes?.includes("min-h-[44px]"));
      assert.ok(classes?.includes("min-w-[44px]"));
    });
  }

  it("guards the request immediately and disables both actions while submitting", () => {
    assert.match(button("取消"), /disabled=\{withdrawing\}/);
    assert.match(button("确认撤下"), /disabled=\{withdrawing\}/);
    assert.match(handler, /if \([^)]*withdrawInFlight\.current[^)]*\)\s*return;/);
    assert.match(
      handler,
      /withdrawInFlight\.current = true;[\s\S]*?await view\.onWithdrawBook\(book\.id\)/,
    );
  });

  it("shows a local error and unlocks retry after a failed withdrawal", () => {
    assert.ok(handler.includes('setWithdrawError("撤下失败，请稍后重试。")'));
    assert.match(withdrawal, /<Feedback error=\{withdrawError\}/);
    assert.match(
      handler,
      /finally \{\s*withdrawInFlight\.current = false;\s*setWithdrawing\(false\)/,
    );
  });

  it("focuses cancel on failure and clears the previous error on both cancel and retry", () => {
    assert.ok(drawer.includes("if (withdrawError) withdrawCancel.current?.focus()"));
    assert.match(button("取消"), /ref=\{withdrawCancel\}/);
    assert.ok(cancel.includes('setWithdrawError("")'));
    assert.match(handler, /setWithdrawError\(""\);\s*try \{/);
    assert.ok(handler.indexOf("try {") < handler.indexOf("await view.onWithdrawBook"));
  });
});

describe("共读大厅状态", () => {
  it("labels membership and cached files independently without repeating the metadata badge", () => {
    assert.ok(/book\.enrolled \? \(\s*<span[^>]*>已加入/.test(lobby));
    assert.ok(/book\.offlineCached && !offlineInMetadata && \([\s\S]*?已离线/.test(lobby));
    assert.ok(
      lobby.includes('book.enrolled && shelf?.origin === "coreading" && shelf.offlineReady'),
    );
  });

  it("lets the status wrap on both active and past cards", () => {
    const rows = lobby.match(
      /<div className="[^"]*flex-wrap[^"]*">(?:(?!<div)[\s\S])*?<BookStatus\b/g,
    );
    assert.equal(rows?.length, 2);
    const status = lobby.slice(
      lobby.indexOf("function BookStatus("),
      lobby.indexOf("function ActiveBookCard("),
    );
    assert.match(status, /shrink-0[^"]*whitespace-nowrap/);
    assert.doesNotMatch(status, /canWithdraw/);
  });
});
