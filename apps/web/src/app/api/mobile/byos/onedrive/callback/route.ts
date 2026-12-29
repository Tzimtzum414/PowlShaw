import {
  oneDriveOAuthFailure,
  decodeOAuthState,
  oneDriveOAuthHeaders,
} from "../../../../../../server/mobile/onedrive-oauth";

function callbackPage(returnUrl?: string): Response {
  const headers = oneDriveOAuthHeaders();
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  // The query has already been URL-encoded. Only interpolate it into quoted HTML attributes.
  const href = returnUrl
    ?.replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  ${href ? `<meta http-equiv="refresh" content="0;url=${href}">` : ""}
  <title>OneDrive 授权 · 破晓</title>
  <style>
    body { margin: 0; background: #faf7ef; color: #292622; text-align: center; }
    main { max-width: 32rem; margin: 14vh auto 0; padding: 1.5rem; }
    h1 { font: 500 1.5rem/1.6 "Noto Serif SC", serif; }
    p, a, label { font: 500 0.95rem/1.6 system-ui, sans-serif; }
    a { display: inline-block; margin-top: 1rem; padding: 0.9rem 1.5rem; color: inherit; border: 1px solid; text-decoration: none; border-radius: 6px; }
    a:focus-visible, textarea:focus-visible { outline: 2px solid; outline-offset: 3px; }
    .fallback { margin-top: 2rem; text-align: left; }
    textarea { box-sizing: border-box; width: 100%; min-height: 4.5rem; margin-top: 0.5rem; padding: 0.65rem; font: 400 0.82rem/1.45 ui-monospace, monospace; color: inherit; background: transparent; border: 1px solid currentColor; border-radius: 6px; word-break: break-all; }
    @media (prefers-color-scheme: dark) { body { background: #1d1d21; color: #faf7ef; } }
  </style>
</head>
<body>
  <main>
    <h1>破晓 · OneDrive</h1>
    ${
      href
        ? `<a href="${href}">返回破晓完成连接</a>
    <div class="fallback">
      <label for="ps-callback-link">若未自动返回（或代理拦截了本机回调），请全选复制下方返回链接，回到破晓「粘贴返回链接」完成连接：</label>
      <textarea id="ps-callback-link" readonly>${href}</textarea>
    </div>`
        : "<p>授权参数无效，请返回破晓重试</p>"
    }
  </main>
</body>
</html>`;
  return new Response(html, { status: href ? 200 : 400, headers });
}

export function GET(request: Request): Response {
  if (request.headers.has("cookie") && request.headers.has("authorization"))
    return oneDriveOAuthFailure("unauthorized");
  if (request.url.length > 8192) return oneDriveOAuthFailure("invalid_input");
  const params = new URL(request.url).searchParams;
  const states = params.getAll("state");
  const state = states.length === 1 && states[0] ? decodeOAuthState(states[0]) : null;
  const codes = params.getAll("code");
  const errors = params.getAll("error");
  const value = codes[0] ?? errors[0];
  if (!state || codes.length + errors.length !== 1 || !value || value.length > 2048) {
    return callbackPage();
  }

  const target = new URL(state.returnTo);
  target.searchParams.set(codes.length ? "code" : "error", value);
  target.searchParams.set("nonce", state.nonce);
  if (target.protocol === "http:") {
    const headers = oneDriveOAuthHeaders();
    headers.set("Location", target.href);
    return new Response(null, { status: 302, headers });
  }
  return callbackPage(target.href);
}
