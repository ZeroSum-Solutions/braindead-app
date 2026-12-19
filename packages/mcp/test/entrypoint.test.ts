// Runs the real stdio entry point: its pool must survive a lost idle connection (57P01).
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterAll, beforeAll, expect, it, onTestFailed, onTestFinished } from "vitest";
import { createTestDatabase, createTwoTenantFixture, type TestDatabase, type TwoTenantFixture } from "@zs/db/testing";
import { signedInMember } from "./auth.js";

const SECRET = ["entry", "point", "x".repeat(32)].join("-");
let db: TestDatabase, fx: TwoTenantFixture;
beforeAll(async () => { db = await createTestDatabase(); fx = await createTwoTenantFixture(db); }, 60_000);
afterAll(() => db?.close());

it("keeps serving tools after its idle database connection is terminated", async () => {
  const url = new URL(db.url);
  url.username = "zs_runtime";
  const owner = await signedInMember(db, fx, fx.a.tenantId, "owner", SECRET, new Date(), 600);
  let stderr = "", closed = false;
  const transport = new StdioClientTransport({
    command: fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url)), args: ["src/main.ts"],
    cwd: fileURLToPath(new URL("..", import.meta.url)), stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DATABASE_URL: url.href,
      JWT_VERIFIER: "hs256", JWT_SECRET: SECRET, SESSION_CHECK: "local-stub", ZS_ACCESS_TOKEN: owner.token },
  });
  transport.stderr?.on("data", (c: Buffer) => { stderr += c.toString(); });
  transport.onclose = () => { closed = true; };
  const client = new Client({ name: "entrypoint-test", version: "0.0.0" });
  onTestFinished(() => client.close());
  onTestFailed(() => console.error(`MCP child stderr:\n${stderr}`));
  const slow = { timeout: 170_000 };
  await client.connect(transport, slow);
  const callList = async () => expect(
    ((await client.callTool({ name: "list_resources", arguments: {} }, undefined, slow)) as CallToolResult).isError, stderr,
  ).toBeFalsy();
  const term = async () => (await db.pool.query<{ n: number }>(
    "SELECT count(*) FILTER (WHERE pg_terminate_backend(pid))::int AS n FROM pg_stat_activity " +
    "WHERE datname = current_database() AND usename = 'zs_runtime'",
  )).rows[0]?.n ?? 0;
  do { await callList(); } while (await term() === 0);
  while (!stderr.includes("57P01")) {
    if (closed) throw new Error(`MCP child exited before logging 57P01: ${stderr}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  expect(closed, stderr).toBe(false);
  await callList();
}, 180_000);
