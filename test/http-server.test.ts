import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHttpApp, type HttpApp } from "../src/http/server.js";

const PASSPHRASE = "test-passphrase";
const ENV_KEYS = ["UTOL_MCP_HOME", "UTOL_MCP_ISSUER_URL", "UTOL_MCP_AUTH_PASSPHRASE"] as const;

let savedEnv: Record<string, string | undefined>;
let home: string;
let server: Server;
let httpApp: HttpApp;
let base: string;

beforeAll(async () => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  home = await mkdtemp(join(tmpdir(), "utol-mcp-http-test-"));
  server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.UTOL_MCP_HOME = home;
  process.env.UTOL_MCP_ISSUER_URL = base;
  process.env.UTOL_MCP_AUTH_PASSPHRASE = PASSPHRASE;
  httpApp = await createHttpApp();
  server.on("request", httpApp.app);
});

afterAll(async () => {
  await httpApp?.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(home, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

interface TestClient {
  clientId: string;
  redirectUri: string;
  verifier: string;
}

async function registerClient(name: string, redirectUri: string): Promise<TestClient> {
  const res = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { client_id: string };
  return { clientId: body.client_id, redirectUri, verifier: randomBytes(32).toString("base64url") };
}

function authorizeParams(c: TestClient): Record<string, string> {
  return {
    response_type: "code",
    client_id: c.clientId,
    redirect_uri: c.redirectUri,
    code_challenge: createHash("sha256").update(c.verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "s",
  };
}

async function accessToken(c: TestClient): Promise<string> {
  const approve = await fetch(`${base}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...authorizeParams(c), passphrase: PASSPHRASE, granted_tools: "auth_status" }),
  });
  expect(approve.status).toBe(302);
  const code = new URL(approve.headers.get("location")!).searchParams.get("code")!;

  const token = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: c.clientId,
      code,
      code_verifier: c.verifier,
      redirect_uri: c.redirectUri,
    }),
  });
  expect(token.status).toBe(200);
  return ((await token.json()) as { access_token: string }).access_token;
}

function mcp(method: string, token: string, init: { sessionId?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json, text/event-stream",
  };
  if (init.sessionId) headers["mcp-session-id"] = init.sessionId;
  if (init.body) headers["Content-Type"] = "application/json";
  return fetch(`${base}/mcp`, {
    method,
    headers,
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
}

async function statusOf(res: Promise<Response>): Promise<number> {
  const r = await res;
  await r.body?.cancel();
  return r.status;
}

function sha256Source(html: string, tag: "script" | "style"): string {
  const m = html.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  expect(m).not.toBeNull();
  return `'sha256-${createHash("sha256").update(m![1]!).digest("base64")}'`;
}

describe("同意ページ", () => {
  it("フレーム埋め込みを拒否し、インラインの script と style だけを許可する", async () => {
    const c = await registerClient("Client A", "https://client-a.example/cb");
    const res = await fetch(`${base}/authorize?${new URLSearchParams(authorizeParams(c))}`);
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const csp = res.headers.get("content-security-policy") ?? "";
    const directives = new Map(
      csp.split(";").map((d) => {
        const [name = "", ...values] = d.trim().split(/\s+/);
        return [name, values] as const;
      }),
    );
    expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
    expect(directives.get("default-src")).toEqual(["'none'"]);
    expect(directives.get("script-src")).toEqual([sha256Source(html, "script")]);
    expect(directives.get("style-src")).toEqual([sha256Source(html, "style")]);
  });

  it("認可コードの送り先オリジンを本文に表示し、クライアント名はエスケープする", async () => {
    const c = await registerClient("<b>Evil</b>", "https://client-b.example:8443/cb?x=1");
    const res = await fetch(`${base}/authorize?${new URLSearchParams(authorizeParams(c))}`);
    const html = await res.text();
    const visibleText = html
      .replace(/<script>[\s\S]*?<\/script>/g, "")
      .replace(/<style>[\s\S]*?<\/style>/g, "")
      .replace(/<[^>]*>/g, "");

    expect(visibleText).toContain("https://client-b.example:8443");
    expect(html).toContain("&lt;b&gt;Evil&lt;/b&gt;");
    expect(html).not.toContain("<b>Evil</b>");
  });
});

describe("MCP セッション", () => {
  it("別クライアントのトークンでは他人のセッションを使えず、削除もできない", async () => {
    const tokenA = await accessToken(await registerClient("Owner", "https://owner.example/cb"));
    const tokenB = await accessToken(await registerClient("Other", "https://other.example/cb"));

    const init = await mcp("POST", tokenA, {
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      },
    });
    expect(init.status).toBe(200);
    await init.body?.cancel();
    const sessionId = init.headers.get("mcp-session-id")!;
    expect(sessionId).toBeTruthy();
    const listTools = { jsonrpc: "2.0", id: 2, method: "tools/list" };

    const byOtherClient = {
      post: await statusOf(mcp("POST", tokenB, { sessionId, body: listTools })),
      get: await statusOf(mcp("GET", tokenB, { sessionId })),
      delete: await statusOf(mcp("DELETE", tokenB, { sessionId })),
    };
    expect(byOtherClient).toEqual({ post: 403, get: 403, delete: 403 });

    expect(await statusOf(mcp("POST", tokenA, { sessionId, body: listTools }))).toBe(200);
  });
});

describe("教材ダウンロード", () => {
  const fileName = `資料 $(id) "q".pdf`;
  const buffer = Buffer.from("%PDF-1.4 test");
  const deliver = () =>
    httpApp.deps.materialSink.deliver({ buffer, fileName, bytes: buffer.byteLength }, {});

  it("一時 URL とファイル名を別々の値で返し、コマンド文字列は組み立てない", async () => {
    const result = await deliver();

    expect(Object.keys(result).sort()).toEqual(["bytes", "delivery", "expiresAt", "fileName", "url"]);
    expect(result).toMatchObject({ delivery: "url", fileName, bytes: buffer.byteLength });
  });

  it("取得レスポンスは共有キャッシュに残さず、2回目は 404 になる", async () => {
    const { url } = (await deliver()) as { url: string };

    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(buffer);
    expect(await statusOf(fetch(url))).toBe(404);
  });
});
