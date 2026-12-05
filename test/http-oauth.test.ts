import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const PASSPHRASE = "test-passphrase";
const REDIRECT_URI = "http://127.0.0.1:9/callback";
const LEGACY_EMPTY_SCOPE_TOKEN = "legacy-empty-scope-access-token";
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const viteNodeCli = createRequire(import.meta.url).resolve("vite-node/vite-node.mjs");

interface Tokens {
  access_token: string;
  refresh_token: string;
}

interface TestServer {
  url: string;
  stop(): Promise<void>;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      if (address === null || typeof address === "string") {
        reject(new Error("ポート番号を取得できませんでした"));
        return;
      }
      probe.close(() => resolve(address.port));
    });
  });
}

/**
 * `utol-mcp serve --http` を子プロセスとして起動する。
 * PLAYWRIGHT_BROWSERS_PATH を空のディレクトリに向け、テスト中に UTOL へアクセスできないようにする。
 */
async function startServer(): Promise<TestServer> {
  const home = await mkdtemp(join(tmpdir(), "utol-mcp-http-test-"));
  await mkdir(join(home, "oauth"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(home, "oauth", "tokens.json"),
    JSON.stringify({
      [LEGACY_EMPTY_SCOPE_TOKEN]: {
        clientId: "legacy-client",
        scopes: [],
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        type: "access",
      },
    }),
  );

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn(
    process.execPath,
    [viteNodeCli, "src/index.ts", "--", "serve", "--http", "--host", "127.0.0.1", "--port", String(port)],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        UTOL_MCP_HOME: home,
        UTOL_MCP_ISSUER_URL: url,
        UTOL_MCP_AUTH_PASSPHRASE: PASSPHRASE,
        PLAYWRIGHT_BROWSERS_PATH: join(home, "no-browsers"),
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const running = () => child.exitCode === null && child.signalCode === null;

  const stop = async () => {
    if (running()) {
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
      await exited;
      clearTimeout(killTimer);
    }
    await rm(home, { recursive: true, force: true });
  };

  const deadline = Date.now() + 60_000;
  let ready = false;
  while (!ready) {
    if (!running() || Date.now() > deadline) {
      await stop();
      throw new Error(`HTTP サーバーが起動しませんでした:\n${stderr}`);
    }
    ready = await fetch(`${url}/.well-known/oauth-authorization-server`)
      .then((res) => res.ok)
      .catch(() => false);
    if (!ready) await new Promise((r) => setTimeout(r, 200));
  }
  return { url, stop };
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function registerClient(server: TestServer): Promise<string> {
  const res = await fetch(`${server.url}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "utol-mcp-test",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { client_id: string };
  return body.client_id;
}

function submitConsent(
  server: TestServer,
  clientId: string,
  tools: string[],
  codeChallenge: string,
): Promise<Response> {
  return fetch(`${server.url}/authorize`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: "code",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      passphrase: PASSPHRASE,
      granted_tools: tools.join(","),
    }),
  });
}

async function issueCode(
  server: TestServer,
  clientId: string,
  tools: string[],
  codeChallenge: string,
): Promise<string> {
  const res = await submitConsent(server, clientId, tools, codeChallenge);
  expect(res.status).toBe(302);
  const code = new URL(res.headers.get("location") ?? "").searchParams.get("code");
  expect(code).toBeTruthy();
  return code as string;
}

function postToken(server: TestServer, params: Record<string, string>): Promise<Response> {
  return fetch(`${server.url}/token`, { method: "POST", body: new URLSearchParams(params) });
}

async function authorize(server: TestServer, clientId: string, tools: string[]): Promise<Tokens> {
  const { verifier, challenge } = pkcePair();
  const code = await issueCode(server, clientId, tools, challenge);
  const res = await postToken(server, {
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT_URI,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Tokens;
}

function refresh(
  server: TestServer,
  clientId: string,
  refreshToken: string,
  scope?: string,
): Promise<Response> {
  return postToken(server, {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshToken,
    ...(scope === undefined ? {} : { scope }),
  });
}

async function callTool(
  server: TestServer,
  accessToken: string,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const client = new Client({ name: "utol-mcp-test", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", server.url), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  await client.connect(transport);
  try {
    return (await client.callTool({ name, arguments: args })) as CallToolResult;
  } finally {
    await client.close();
  }
}

function expectToolDenied(result: CallToolResult, toolName: string): void {
  expect(result.isError).toBe(true);
  expect(result.content).toContainEqual({
    type: "text",
    text: expect.stringContaining(`ツール "${toolName}" はこのセッションでは許可されていません`),
  });
}

// 同意画面のパスフレーズ送信はサーバープロセスごとに IP あたり 5 回までに制限されている。
describe("HTTP モードの OAuth 認可", () => {
  let server: TestServer;
  let clientId: string;

  beforeAll(async () => {
    server = await startServer();
    clientId = await registerClient(server);
  }, 90_000);

  afterAll(async () => {
    await server?.stop();
  });

  it("refresh_token で付与外のスコープを要求すると invalid_scope になり、元の refresh token は失効しない", async () => {
    const tokens = await authorize(server, clientId, ["list_courses"]);

    const widened = await refresh(
      server,
      clientId,
      tokens.refresh_token,
      "tool:list_courses tool:unregister_course",
    );
    expect(widened.status).toBe(400);
    expect(await widened.json()).toMatchObject({ error: "invalid_scope" });

    const retried = await refresh(server, clientId, tokens.refresh_token);
    expect(retried.status).toBe(200);
    const renewed = (await retried.json()) as Tokens;
    const result = await callTool(server, renewed.access_token, "unregister_course", { idnumber: "0" });
    expectToolDenied(result, "unregister_course");
  });

  it("refresh_token で付与済みスコープの一部を要求するとそのツールだけに絞り、次の更新では最初の許可範囲に戻せる", async () => {
    const tokens = await authorize(server, clientId, ["list_courses", "list_assignments"]);

    const narrowed = await refresh(server, clientId, tokens.refresh_token, "tool:list_courses");
    expect(narrowed.status).toBe(200);
    const renewed = (await narrowed.json()) as Tokens;
    const result = await callTool(server, renewed.access_token, "list_assignments", {});
    expectToolDenied(result, "list_assignments");

    const restored = await refresh(
      server,
      clientId,
      renewed.refresh_token,
      "tool:list_courses tool:list_assignments",
    );
    expect(restored.status).toBe(200);
    const reissued = (await restored.json()) as Tokens;
    const allowed = await callTool(server, reissued.access_token, "list_assignments", {});
    expect(allowed.content).not.toContainEqual({
      type: "text",
      text: expect.stringContaining("このセッションでは許可されていません"),
    });
  });

  it("/authorize でツールを1つも選ばないと 400 で同意画面に戻し、認可コードを発行しない", async () => {
    const res = await submitConsent(server, clientId, [], pkcePair().challenge);
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(await res.text()).toContain("許可するツールを1つ以上選択してください。");
  });

  it("認可コード交換の redirect_uri が認可時と異なると invalid_grant になり、コードは再利用できない", async () => {
    const { verifier, challenge } = pkcePair();
    const code = await issueCode(server, clientId, ["list_courses"], challenge);
    const exchange = (redirectUri: string) =>
      postToken(server, {
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
      });

    const mismatched = await exchange("http://127.0.0.1:9/other");
    expect(mismatched.status).toBe(400);
    expect(await mismatched.json()).toMatchObject({ error: "invalid_grant" });

    const reused = await exchange(REDIRECT_URI);
    expect(reused.status).toBe(400);
    expect(await reused.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("未知のアクセストークンで /mcp を呼ぶと 401 invalid_token を返す", async () => {
    const res = await fetch(`${server.url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer unknown-token",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "invalid_token" });
  });

  it("list_courses だけを許可したトークンでは unregister_course を呼べない", async () => {
    const tokens = await authorize(server, clientId, ["list_courses"]);
    const result = await callTool(server, tokens.access_token, "unregister_course", { idnumber: "0" });
    expectToolDenied(result, "unregister_course");
  });

  it("tool スコープを1つも持たないトークンでは、どのツールも呼べない", async () => {
    const read = await callTool(server, LEGACY_EMPTY_SCOPE_TOKEN, "list_courses", {});
    expectToolDenied(read, "list_courses");
    const write = await callTool(server, LEGACY_EMPTY_SCOPE_TOKEN, "unregister_course", { idnumber: "0" });
    expectToolDenied(write, "unregister_course");
  });
});
