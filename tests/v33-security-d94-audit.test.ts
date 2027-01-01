import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { assert, describe, it } from "vitest";

function read(path: string) {
  return readFileSync(new URL(`../apps/${path}`, import.meta.url), "utf8");
}

// Ignore layout, comments and trailing commas, but preserve spaces and escapes inside literals.
function compact(text: string) {
  return text.replace(
    /"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\\n])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\/|,\s*(?=[)}\]])|\s+/g,
    (token) => (/^["`]/.test(token) ? token : ""),
  );
}

function rust(path: string) {
  const source = read(`client/src-tauri/${path}.rs`);
  return compact(source.split(/#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*mod\s+tests\b/)[0]!);
}

// Restrict a contract to its implementation, including nested branches, never a sibling or test.
function block(source: string, signature: string) {
  const start = source.indexOf(compact(signature));
  assert.ok(start >= 0, `Missing ${signature}`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (const match of source.slice(open).matchAll(/"(?:\\.|[^"\\])*"|[{}]/g)) {
    if (match[0] === "{") depth++;
    if (match[0] === "}" && --depth === 0) return source.slice(open + 1, open + match.index);
  }
  throw new Error(`Unclosed ${signature}`);
}

function ordered(source: string, ...steps: string[]) {
  let cursor = 0;
  for (const step of steps) {
    const needle = compact(step);
    const position = source.indexOf(needle, cursor);
    assert.ok(position >= 0, `Missing or out of order: ${step}`);
    cursor = position + needle.length;
  }
}

const updater = rust("src/updater");
const sync = rust("src/sync/management");
const originals = rust("crates/ps_sync_byos/src/originals");
const refresh = rust("src/remote/refresh");
const runtime = rust("src/runtime");
const lib = rust("src/lib");

describe("v3.3 updater", () => {
  it("filters resolved addresses and literal IPs on the HTTPS download path", () => {
    const resolver = block(updater, "impl reqwest::dns::Resolve for PublicDns");
    ordered(resolver, "to_socket_addrs()?.filter(|a| public_ip(a.ip()))", "Box::new(addresses)");
    ordered(
      block(updater, "fn public_ip("),
      "match ip.to_canonical()",
      "IpAddr::V4(v4) => { !(v4.is_loopback() || v4.is_private() || v4.is_link_local()",
      "IpAddr::V6(v6) => { !v6.is_loopback()",
      "&& !v6.is_unique_local() && !v6.is_unicast_link_local()",
    );
    ordered(
      block(updater, "fn public_https("),
      'url.scheme() != "https"',
      "Ok(ip) => public_ip(ip)",
    );
    ordered(
      block(updater, "fn redirect_policy("),
      "Policy::custom",
      "let url = attempt.url()",
      "base.origin() == url.origin()",
      'Some("powlshaw.com" | "www.powlshaw.com" | "github.com")',
      "if (metadata && !metadata_host) || !redirect_allowed(url, origin.as_ref(), attempt.previous().len())",
      'attempt.error("update_redirect_denied")',
      "else { attempt.follow() }",
    );
    assert.strictEqual(
      block(updater, "fn version_redirect_policy("),
      compact("redirect_policy(origin, true)"),
    );
    ordered(
      block(updater, "fn request_download("),
      "let policy = redirect_policy(origin, false)",
      "ProxyMode::Direct => false",
      ".https_only(true)",
      "if !uses_proxy { builder = builder.dns_resolver(Arc::new(PublicDns)); }",
      ".redirect(policy)",
      ".get(url)",
    );
  });

  it("bounds redirects and limits cross-origin hops to the release hosts", () => {
    ordered(
      block(updater, "fn redirect_allowed("),
      "if previous_count > 5 || !public_https(url) { return false; }",
      "if origin.is_some_and(|api| api.origin() == url.origin()) { return true; }",
      "url.port().is_none() && url.host_str().is_some_and(redirect_host_allowed)",
    );
    const hosts = block(updater, "fn redirect_host_allowed(");
    const allowed = [
      "powlshaw.com",
      "www.powlshaw.com",
      "github.com",
      "release-assets.githubusercontent.com",
      "objects.githubusercontent.com",
    ];
    const exact = allowed.map((host) => JSON.stringify(host)).join("|");
    assert.strictEqual(
      hosts,
      compact(`matches!(host, ${exact}) || host.strip_suffix(".r2.cloudflarestorage.com")
        .is_some_and(|prefix| prefix.split('.').all(|label| !label.is_empty()))`),
    );
  });

  it("caps each streamed write at 128 MiB and verifies the supplied SHA-256 before saving", () => {
    const limit = /constMAX_BYTES:u64=([\d_*]+);/.exec(updater)?.[1];
    if (!limit) throw new Error("Expected an integer or product for MAX_BYTES");
    const factors = limit.replaceAll("_", "").split("*").map(Number);
    const bytes = factors.reduce((product, n) => product * n, 1);
    assert.ok(bytes > 0 && bytes <= 128 * 1024 * 1024);
    ordered(block(updater, "fn check_size("), "ensure!(size <= MAX_BYTES,");
    ordered(
      block(updater, "fn stream_verified("),
      "Sha256::new()",
      "check_size(size + n as u64, expected_size)?;",
      "hash.update(&buf[..n]);",
      "dest.write_all(&buf[..n])",
      "size += n as u64;",
      'let sha = format!("{:x}", hash.finalize());',
      "ensure!(expected_sha.is_none_or(|expected| expected == sha),",
      'ApiError("checksum_mismatch".into())',
      "ensure!(valid_magic(file_name, &header[..header.len().min(size as usize)]),",
    );
    ordered(
      block(updater, "fn download("),
      "request_download(url, &origin)",
      "let streamed = stream_verified(response, &mut temp, progress.input.file_name,",
      "progress.input.sha256,",
      "let (size, sha) = streamed?;",
      "temp.persist(&saved)",
    );
  });

  it("binds each executable or archive signature to its extension", () => {
    ordered(
      block(updater, "fn valid_magic("),
      'Some("exe") => header.starts_with(b"MZ")',
      String.raw`Some("apk" | "zip") => header.starts_with(b"PK\x03\x04")`,
      String.raw`Some("deb") => header.starts_with(b"!<arch>\n")`,
      "_ => false",
    );
  });

  it("rejects traversal and symlinks and rechecks the installer before opening", () => {
    ordered(
      block(updater, "fn check_cache_dir("),
      "dir.symlink_metadata().is_ok_and(|m| m.is_dir())",
    );
    ordered(
      block(updater, "fn confined_path("),
      "check_cache_dir(dir)?;",
      "&& !path.components().any(|part| part == std::path::Component::ParentDir)",
      "&& path.symlink_metadata().is_ok_and(|m| m.is_file())",
      "let dir = dir.canonicalize()",
      "let canonical = path.canonicalize()",
      "ensure!(canonical.parent() == Some(dir.as_path()) && canonical.is_file(),",
      "Ok(canonical)",
    );
    ordered(
      block(updater, "fn verified_installer("),
      "let canonical = confined_path(dir, Path::new(path))?;",
      "stream_verified(File::open(&canonical)?",
      "Ok(canonical)",
    );
    ordered(
      block(updater, "fn execute("),
      '"app_install_update" =>',
      "let canonical = verified_installer(",
      "native::open_local_installer(app, &canonical)",
    );
  });
});

describe("v3.3 cloud sync", () => {
  it("only drops the active sync's own cancellation flag", () => {
    const drop = block(block(sync, "impl Drop for ActiveSyncGuard"), "fn drop(");
    ordered(drop, "recover_lock(&JOBS).retain(|j| j.id != self.id);");
  });

  it("persists at most the 30 newest history entries", () => {
    ordered(sync, "const HISTORY_LIMIT: usize = 30;");
    ordered(
      block(sync, "fn append_history_for_account("),
      "entries.insert(0, entry);",
      "entries.truncate(HISTORY_LIMIT);",
      "serde_json::to_string(&entries)?",
      "tx.commit()?",
    );
  });

  it("uses raw error details only for classification and returns fixed summaries", () => {
    const summary = block(sync, "fn sanitize_error_summary(");
    ordered(summary, "let detail = error.chain()", 'detail.contains("401")', "else {");
    // Every branch, including the fallback, must produce a plain literal, never runtime data.
    const branches = [...summary.matchAll(/\{([^{}]*)\}/g)];
    assert.ok(branches.length >= 3);
    for (const [, result] of branches) {
      assert.ok(/^(?:return)?"[^"{}\\/:@]+"\.into\(\);?$/.test(result ?? ""));
    }
    assert.ok(summary.endsWith(branches.at(-1)![0]));
    assert.ok(!/return(?!")|format!|(?:print|dbg|log|warn|error)!/.test(summary));
  });

  it("preserves both copies when a local or remote mark resolution is inapplicable", () => {
    ordered(
      block(sync, "fn resolve_all_conflicts("),
      '"keep_both" => journal.keep_both(&item.id)?',
      '"keep_local" | "keep_remote" => {',
      'match journal.resolve_mark(&item.id, resolution == "keep_remote")',
      "Err(error) if unsupported_conflict_resolution(&error) => { journal.keep_both(&item.id)?; }",
      "Err(error) => return Err(error)",
    );
  });

  it("restricts pruning to unknown incomplete books with no pending delete or restore", () => {
    ordered(
      originals,
      'const BOOKS: &str = "vault/books/";',
      'const JOURNALS: &str = "vault/journals/";',
    );
    ordered(
      block(originals, "fn deletion_states("),
      '"pending" => result',
      ".pending.push(",
      '"restoring" => result',
      ".restoring.push(",
    );
    ordered(block(originals, "fn record("), 'if name == "complete" { self.complete = true; }');
    ordered(
      block(originals, "fn inspect_storage("),
      "let complete = objects.complete;",
      "let has_pending_delete = state.is_some_and(|d| !d.pending.is_empty());",
      "let is_orphan = !complete && !state.is_some_and(BookDeletion::protects_chunks)",
      "&& !known_local_hashes.contains(hash);",
    );
    for (const name of ["journal_count", "list_books", "inspect_storage", "still_inactive"]) {
      assert.ok(!block(originals, `fn ${name}(`).includes(".delete("), name);
    }
  });

  it("checks live barriers and complete marker before every individual chunk delete", () => {
    ordered(
      block(originals, "fn still_inactive("),
      "deletion_states(remote)?",
      ".get(hash)",
      ".is_some_and(BookDeletion::protects_chunks)",
    );
    const prune = block(originals, "fn prune_cloud_orphans(");
    ordered(
      prune,
      "inspect_storage(remote, known_local_hashes, control)?",
      ".filter(|book| book.is_orphan)",
      'let prefix = format!("{BOOKS}{}/", book.hash);',
      "remote.list(&prefix)?",
      "live.record(name)",
      "if live.complete",
      "!still_inactive(remote, &book.hash, control)?",
      "known_local_hashes.contains(&book.hash)",
      "prior.chunks != live.chunks",
      "} else {",
      'match remote.get(&format!("{prefix}complete"))',
      "control.check_cancelled()?;",
      'remote.delete(&format!("{prefix}{index}"))?;',
    );
    assert.ok(!/JOURNALS|vault\/journals\//.test(prune));
  });
});

describe("D94 revocation checks", () => {
  it("disarms pending work in the background and does not rearm via retry or poll", () => {
    ordered(
      block(refresh, "fn set_foreground(&mut self"),
      "let backgrounded = !active;",
      "self.backgrounded = backgrounded;",
      "if active { return self.start(true); }",
      "self.due = None;",
      "self.repeat = false;",
      "worker.unpark();",
    );
    for (const name of ["poll", "retry"]) {
      ordered(
        block(refresh, `fn ${name}(`),
        "if self.backgrounded { return; }",
        "self.due = Some(",
      );
    }
    ordered(
      block(refresh, "fn next("),
      "if self.backgrounded { self.running = false; return None; }",
    );
  });

  it("wakes an immediate subscription check on resume even with a check in flight", () => {
    ordered(
      block(refresh, "fn set_foreground(app:"),
      "if !gate.closed && gate.refresh.set_foreground(active) { gate.refresh.wake(app, access); }",
    );
    ordered(
      block(refresh, "fn start("),
      "if self.running { self.repeat |= force; return false; }",
      "if !force && self.checked",
      "self.running = true;",
    );
    ordered(block(refresh, "fn finish("), "self.running = std::mem::take(&mut self.repeat);");
    ordered(block(refresh, "fn next("), "if !self.running {", "cooldown", "Some(Duration::ZERO)");
    ordered(
      block(refresh, "fn run("),
      "let foreground = gate.refresh.running;",
      "gate.refresh.next(cooldown)",
      "worker.refresh_subscription(&app, foreground)",
    );
  });
});

describe("IPC cancellation", () => {
  it("returns directly for both cancels before State.execute enters the runtime lanes", () => {
    const dispatch = block(lib, "fn dispatch(");
    const execute = dispatch.indexOf("app.state::<State>().execute(name,&args,&app)");
    assert.ok(execute > 0);
    const fast = dispatch.slice(0, execute);
    assert.ok(!/\.lock\(|\.execute\(|\.run_command\(/.test(fast));
    ordered(
      fast,
      'if name == "byos_cancel_sync" { return sync::management::cancel_job(args["jobId"].as_str()); }',
    );
    ordered(fast, 'if name == "app_cancel_update_download" { return updater::cancel_active(); }');
    ordered(block(updater, "fn cancel_active("), "flag.store(true, Ordering::Release);");
    ordered(block(runtime, "fn execute("), "self.run_command(name, args, app)?");
    ordered(
      block(runtime, "fn run_command("),
      "match lane_for(name, args)",
      "&self.sync",
      "gate.lock()",
    );
  });
});

// Load the staged functions without starting Next.js, importing a database or contacting a host.
function section(source: string, first: string, next: string) {
  function position(name: string) {
    const kind = "(?:function|class|interface|const)";
    const declaration = `(?:export\\s+)?(?:async\\s+)?${kind}\\s+${name}\\b`;
    return source.search(new RegExp(declaration));
  }
  const start = position(first);
  const end = position(next);
  assert.ok(start >= 0 && end > start, `Missing declarations from ${first} to ${next}`);
  return source.slice(start, end);
}

function loadWeb<T>(source: string, expression: string, bindings: Record<string, unknown> = {}): T {
  const js = stripTypeScriptTypes(source).replace(/\bexport\s+/g, "");
  return runInNewContext(`${js}\n;${expression}`, {
    Buffer,
    Headers,
    Response,
    TextEncoder,
    URL,
    createHash,
    ...bindings,
  });
}

const release = read("web/src/lib/server/app-release.ts");
const route = compact(read("web/src/app/api/app/download/[tag]/[platform]/route.ts"));
const mobile = read("web/src/server/mobile/anthology.ts");
const reading = read("web/src/server/mobile/v3-auth-reading.ts");
const circle = read("web/src/server/mobile/v3-circle-powlshaw.ts");

describe("release metadata and relay", () => {
  it("pins both uploaded assets and SHA256SUMS.txt to the exact repository and tag", () => {
    type Asset = { name: string; browser_download_url: string };
    type Targets = { hasChecksums: boolean; assets: { windows?: { url: string } } };
    const targets = loadWeb<(tag: string, item: { assets: Asset[] }) => Targets>(
      [
        section(release, "REPO_SLUG", "AppPlatformAssetInfo"),
        section(release, "sanitizeFingerprint", "fetchReleaseFile"),
        section(release, "platformTargets", "buildPlatformAssets"),
      ].join("\n"),
      "platformTargets",
    );
    const tag = "app-v3.3.0";
    const root = `https://github.com/Tzimtzum414/PowlShaw/releases/download/${tag}/`;
    const file = "PowlShaw-v3.3.0-windows-x64-setup.exe";
    function resolve(prefix: string, suffix = "") {
      const assets = [file, "SHA256SUMS.txt"].map((name) => ({
        name,
        browser_download_url: prefix + name + suffix,
      }));
      return targets(tag, { assets });
    }
    assert.strictEqual(resolve(root).assets.windows?.url, root + file);
    assert.strictEqual(resolve(root).hasChecksums, true);
    for (const invalid of [
      root.replace("https:", "http:"),
      root.replace("github.com", "example.invalid"),
      root.replace("PowlShaw", "other"),
      root.replace(tag, "app-v3.2.0"),
      root + "extra/",
    ]) {
      const result = resolve(invalid);
      assert.strictEqual(result.hasChecksums, false);
      assert.strictEqual(result.assets.windows, undefined);
    }
    assert.strictEqual(resolve(root, "?extra").hasChecksums, false);
    assert.strictEqual(resolve(root, "#extra").assets.windows, undefined);
  });

  it("validates the release path before following a single HTTPS CDN redirect", () => {
    ordered(
      compact(release),
      'const RELEASE_CDN_ORIGINS = new Set(["https://release-assets.githubusercontent.com",',
      '"https://objects.githubusercontent.com"]);',
    );
    const code = compact(section(release, "fetchReleaseFile", "FALLBACK_PAYLOAD"));
    ordered(
      code,
      "function fetchReleaseFile(",
      "const url = `${DOWNLOAD_ROOT}/${tagName}/${fileName}`;",
      "fileName === CHECKSUM_FILE ? APP_TAG_RE.test(tagName)",
      ": safeTaggedAssetDownloadUrl(tagName, url) !== null;",
      "if (!valid) throw",
      'fetch(url, { ...options, redirect: "manual" })',
      'cdn.protocol !== "https:" || !RELEASE_CDN_ORIGINS.has(cdn.origin)',
      'throw new Error("invalid_release_redirect")',
      'fetch(cdn.href, { ...options, redirect: "error" })',
    );
    ordered(
      compact(section(release, "fetchChecksums", "checksumsFor")),
      "function fetchChecksums(",
      "fetchReleaseFile(entry.tagName, CHECKSUM_FILE,",
      "readBoundedBody(response, MAX_CHECKSUM_BYTES)",
    );
  });

  it("rechecks the tag and file before mirroring, redirecting or relaying", () => {
    ordered(
      route,
      "function fetchWithHeaderTimeout(",
      "return await fetchReleaseFile(tag, fileName,",
      "function ensureR2Mirror(",
      "await fetchReleaseFile(tag, target.fileName,",
      "!isValidPlatformPackageMagic(platform, bytes)",
      "await storage.putObject(",
      "function handleDownload(",
      "if (!APP_TAG_RE.test(tag))",
      "const assetUrl = safeTaggedAssetDownloadUrl(tag, target.url);",
      "if (!assetUrl || !contentDisposition || !assetUrl.endsWith(`/${target.fileName}`))",
      'return errorJson(404, "asset_not_found")',
      "sha256: target.sha256",
      "await ensureR2Mirror(",
      "location: assetUrl",
      "upstream = await fetchWithHeaderTimeout(tag, target.fileName,",
      "await validatedRelayStream(platform, upstream.body, parsedLength, checkMagic)",
    );
    // Compaction joins "await" and "fetch", so a word boundary would miss direct calls.
    assert.ok(!route.includes("fetch("));
  });
});

type Handler = (request: Request) => Promise<Response>;
type ConditionalJson = (value: unknown, request?: Request, status?: number) => Response;
const jsonHelpers = section(mobile, "mobileJson", "failure");
const privateJson = loadWeb<ConditionalJson>(jsonHelpers, "mobilePrivateConditionalJson");

function assertPrivate(response: Response, status: number) {
  assert.strictEqual(response.status, status);
  assert.strictEqual(response.headers.get("Cache-Control"), "private, no-store");
  assert.strictEqual(response.headers.get("Vary"), "Authorization, Cookie, Accept-Encoding");
}

function requireEtag(response: Response): string {
  const etag = response.headers.get("ETag");
  if (!etag) throw new Error("Missing private response validator");
  return etag;
}

function request(method: string, validator = "*") {
  return new Request("https://example.invalid/", {
    method,
    headers: { "If-None-Match": validator },
  });
}

// Substitute only the schema and data access. The production handlers select the response.
function endpointSpec(id: string) {
  return {
    id,
    method: id.split(" ")[0],
    auth: "optional",
    input: { safeParse: () => ({ success: true, data: {} }) },
    output: { parse: (data: unknown) => data },
  };
}

describe("mobile private cache isolation", () => {
  it("keeps both fresh and revalidated GETs private and only revalidates a successful GET", () => {
    const data = { revision: 1 };
    const first = privateJson(data);
    assertPrivate(first, 200);
    const etag = requireEtag(first);
    const hit = privateJson(data, request("GET", etag));
    assertPrivate(hit, 304);
    assert.strictEqual(hit.body, null);
    assertPrivate(privateJson({ revision: 2 }, request("GET", etag)), 200);
    assertPrivate(privateJson(data, request("GET"), 403), 403);
    for (const status of [204, 205]) {
      const empty = privateJson(data, request("GET"), status);
      assertPrivate(empty, status);
      assert.strictEqual(empty.body, null);
    }
  });

  it("ignores matching validators for every non-GET method, including HEAD", () => {
    const data = { revision: 1 };
    const etag = requireEtag(privateJson(data));
    for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      assertPrivate(privateJson(data, request(method, etag)), 200);
      assertPrivate(privateJson(data, request(method)), 200);
    }
  });

  it("reserves conditional reading responses for GET and keeps all mutation paths private", () => {
    const code = compact(reading);
    const reads = /constconditionalReads=newSet<RouteId>\(\[([^\]]+)\]\)/.exec(code)?.[1];
    if (!reads) throw new Error("Missing conditional read allowlist");
    assert.ok(reads.split(",").every((id) => /^"GET [^"]+"$/.test(id)));
    assert.ok(!/(?:^|\D)304(?!\d)|mobilePublicJson|["']public,/.test(code));
    ordered(
      code,
      "function mediaBundle(",
      'headers: { ...headers, "Content-Type": "application/octet-stream" }',
    );
    assert.strictEqual(code.split("mobilePrivateConditionalJson(").length, 2);
    ordered(
      code,
      "if (conditionalReads.has(id)) return mobilePrivateConditionalJson(output, request);",
      'return id === "POST reading/book" ? bookResponse(request, output)',
      ": Response.json(output, { headers });",
      '...(id === "POST reading/book" ? bookHeaders : headers)',
      'case "POST reading/status": return status(db, device, input);',
      'case "POST reading/book": return book(db, uid, input);',
    );
  });

  it("returns fresh status, book and mutation payloads despite If-None-Match", async () => {
    const ids = [
      "POST reading/status",
      "POST reading/book",
      "POST reading/time",
      "POST reading/sync",
    ];
    const routeV3 = loadWeb<(id: string) => Handler>(
      [
        section(reading, "headers", "Failure"),
        section(reading, "conditionalReads", "compatibleV3"),
      ].join("\n"),
      "routeV3",
      {
        MOBILE_V3_ENDPOINTS: ids.map(endpointSpec),
        getDatabase: async () => ({ client: {} }),
        inputBody: async () => ({}),
        dispatch: async () => ({ subscription: null }),
        mobilePrivateConditionalJson: privateJson,
      },
    );
    for (const id of ids) {
      const response = await routeV3(id)(request("POST"));
      assertPrivate(response, 200);
      assert.strictEqual(response.headers.get("ETag"), null);
      if (id === "POST reading/status") {
        assert.strictEqual(response.headers.get("X-PowlShaw-Poll-Hint"), "300");
      }
      const body: unknown = await response.json();
      assert.ok(typeof body === "object" && body !== null && "ok" in body && body.ok === true);
    }
  });

  it("isolates circle, inbox and personalized responses from public GETs", async () => {
    const publicId = "GET powlshaw/bulletins";
    const ids = [publicId, "GET circle/feed", "GET inbox/list", "POST circle/shares"];
    const endpoint = loadWeb<(id: string, run: () => unknown) => Handler>(
      jsonHelpers + "\n" + section(circle, "endpoint", "device"),
      "endpoint",
      {
        MOBILE_V3_ENDPOINTS: ids.map(endpointSpec),
        getDatabase: async () => ({ client: {} }),
        queryInput: () => ({}),
        readBoundedJson: async () => ({}),
        withDevice: (_request: Request, run: () => Promise<Response>) => run(),
      },
    );
    const run = () => ({});
    const publicGet = endpoint(publicId, run);
    const anonymous = await publicGet(request("GET"));
    assert.ok(anonymous.headers.get("Cache-Control")?.startsWith("public,"));
    for (const header of ["Authorization", "Cookie"]) {
      const personalized = request("GET");
      personalized.headers.set(header, "<REDACTED>");
      assertPrivate(await publicGet(personalized), 304);
    }
    assertPrivate(await endpoint("GET circle/feed", run)(request("GET")), 304);
    assertPrivate(await endpoint("GET inbox/list", run)(request("GET")), 304);
    assertPrivate(await endpoint("POST circle/shares", run)(request("POST")), 200);
  });
});
