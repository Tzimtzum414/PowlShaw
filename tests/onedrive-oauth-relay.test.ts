import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as callback } from "../apps/web/src/app/api/mobile/byos/onedrive/callback/route";
import { GET as start } from "../apps/web/src/app/api/mobile/byos/onedrive/start/route";
import { POST as token } from "../apps/web/src/app/api/mobile/byos/onedrive/token/route";
import {
  decodeOAuthState,
  encodeOAuthState,
  exchangeOneDriveOAuthToken,
  validatePlatformReturnTarget,
} from "../apps/web/src/server/mobile/onedrive-oauth";

const base = "https://powlshaw.com/api/mobile/byos/onedrive";
const mobile = "com.powlshaw.app://oauth/onedrive";
const desktop = "http://127.0.0.1:43210/oauth/onedrive";
const nonce = "abcdefghij_1234-";
const challenge = Buffer.alloc(32, 255).toString("base64url");
const scope = "Files.ReadWrite.AppFolder offline_access User.Read";
const grant = { grantType: "authorization_code", code: "od-code", codeVerifier: "a._~-".repeat(9) };
const refresh = { grantType: "refresh_token", refreshToken: "od-refresh" };
const success = { access_token: "od-access", expires_in: 3600, scope };
const fetchMock = vi.fn<typeof fetch>();

let scenario = 0;
beforeEach(() => {
  scenario++;
  vi.stubEnv("PS_TRUST_PROXY_IP", "1");
  vi.stubEnv("ONEDRIVE_OAUTH_CLIENT_ID", " test-od-client ");
  vi.stubEnv("ONEDRIVE_OAUTH_CLIENT_SECRET", " test-od-secret ");
  vi.stubEnv("ONEDRIVE_OAUTH_REDIRECT_URI", undefined);
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  fetchMock.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function checkResponse(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.has("set-cookie")).toBe(false);
}

function request(path: string, fields: Record<string, string>) {
  return new Request(`${base}/${path}?${new URLSearchParams(fields)}`);
}

function post(body: unknown) {
  return token(
    new Request(`${base}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-real-ip": "198.51.100." + scenario },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

describe("OneDrive OAuth state & return target", () => {
  it("allows only exact app deep link or canonical loopback URI", () => {
    expect(validatePlatformReturnTarget(mobile)).toBe(true);
    expect(validatePlatformReturnTarget(desktop)).toBe(true);
    for (const bad of [
      "com.powlshaw.app://oauth/gdrive",
      "https://evil.com/oauth/onedrive",
      "http://localhost:43210/oauth/onedrive",
      "http://127.0.0.1:80/oauth/onedrive",
      mobile + "?extra=1",
    ]) {
      expect(validatePlatformReturnTarget(bad)).toBe(false);
    }
    const state = encodeOAuthState({ nonce, returnTo: desktop });
    expect(decodeOAuthState(state)).toEqual({ nonce, returnTo: desktop });
    expect(decodeOAuthState(state + "=")).toBeNull();
  });
});

describe("OneDrive OAuth relay routes", () => {
  const params = { nonce, code_challenge: challenge, return_to: mobile };

  it("returns PKCE S256 Microsoft authorize URL and handles unconfigured 503", async () => {
    const res = start(request("start", { ...params, mode: "json" }));
    checkResponse(res, 200);
    const json = await res.json();
    const authUrl = new URL(json.data.authUrl);
    expect(authUrl.origin + authUrl.pathname).toBe(
      "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    );
    expect(authUrl.searchParams.get("scope")).toBe(scope);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");

    vi.stubEnv("ONEDRIVE_OAUTH_CLIENT_ID", undefined);
    const unconfigured = start(request("start", { ...params, mode: "json" }));
    checkResponse(unconfigured, 503);
    expect((await unconfigured.json()).error.code).toBe("onedrive_not_configured");
  });

  it("relays mobile callback via escaped HTML without scripts and desktop via 302", async () => {
    const mobileState = encodeOAuthState({ nonce, returnTo: mobile });
    const mobileRes = callback(
      request("callback", { code: `x"><script>1</script>`, state: mobileState }),
    );
    checkResponse(mobileRes, 200);
    const html = await mobileRes.text();
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("com.powlshaw.app://oauth/onedrive?");

    const desktopState = encodeOAuthState({ nonce, returnTo: desktop });
    const desktopRes = callback(request("callback", { code: "abc", state: desktopState }));
    checkResponse(desktopRes, 302);
    expect(desktopRes.headers.get("location")).toBe(`${desktop}?code=abc&nonce=${nonce}`);
  });

  it("exchanges code, refreshes token, validates AppFolder scope, and maps 429 cleanly", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ ...success, refresh_token: "od-new-refresh" }))
      .mockResolvedValueOnce(
        Response.json({ id: "u1", mail: "reader@example.com", displayName: "破晓读者" }),
      );
    const res = await post(grant);
    checkResponse(res, 200);
    const body = await res.json();
    expect(body.data).toMatchObject({
      accessToken: "od-access",
      refreshToken: "od-new-refresh",
      accountEmail: "reader@example.com",
      accountName: "破晓读者",
    });

    fetchMock.mockResolvedValueOnce(Response.json({ ...success, scope: "User.Read" }));
    checkResponse(await post(refresh), 401);

    fetchMock.mockResolvedValueOnce(
      new Response("slow down", { status: 429, headers: { "Retry-After": "15" } }),
    );
    const throttled = await post(refresh);
    checkResponse(throttled, 429);
    expect(throttled.headers.get("retry-after")).toBe("15");

    fetchMock.mockResolvedValueOnce(Response.json({ access_token: "od-access", expires_in: 3600 }));
    const refreshed = await exchangeOneDriveOAuthToken(refresh, fetchMock);
    expect(refreshed.accessToken).toBe("od-access");
  });
});
