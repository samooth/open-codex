import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { createServeServer, extractPromptInput } from "../src/utils/serve.js";
import { loadConfig } from "../src/utils/config.js";

function request(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<{ status: number; data: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          "Content-Type": "application/json",
          ...(token
            ? {
                Authorization: /^Basic\s/i.test(token)
                  ? token
                  : `Bearer ${token}`,
              }
            : {}),
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          let data: any = null;
          try {
            data = raw ? JSON.parse(raw) : null;
          } catch {
            data = raw;
          }
          resolve({ status: res.statusCode ?? 0, data });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) {
      req.write(JSON.stringify(body));
    }
    req.end();
  });
}

function collectSse(
  port: number,
  path: string,
  headers: Record<string, string>,
  until: (data: string) => boolean,
  timeoutMs = 3000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path, method: "GET", headers },
      (res) => {
        let data = "";
        res.on("data", (c) => {
          data += c.toString();
          if (until(data)) {
            req.destroy();
            resolve(data);
          }
        });
        res.on("end", () => resolve(data));
        res.on("error", () => resolve(data));
      },
    );
    req.on("error", reject);
    setTimeout(() => {
      try {
        req.destroy();
      } catch {
        // ignore
      }
      resolve("");
    }, timeoutMs);
    req.end();
  });
}

describe("serve mode", () => {
  let server: http.Server;
  let port: number;

  beforeAll(async () => {
    const config = loadConfig();
    server = createServeServer({
      config,
      port: 0,
      host: "127.0.0.1",
      token: "test-token",
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    port = typeof addr === "object" && addr ? addr.port : 0;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("requires auth token", async () => {
    const res = await request(port, "GET", "/session");
    expect(res.status).toBe(401);
  });

  it("creates and lists sessions", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd(), model: "test-model" },
      "test-token",
    );
    expect(created.status).toBe(201);
    expect(created.data.id).toBeTruthy();
    expect(created.data.directory).toBeTruthy();
    expect(created.data.model).toBe("test-model");

    const list = await request(
      port,
      "GET",
      "/session",
      undefined,
      "test-token",
    );
    expect(list.status).toBe(200);
    expect(Array.isArray(list.data)).toBe(true);
    expect(list.data.some((s: any) => s.id === created.data.id)).toBe(true);
  });

  it("gets and moves session", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd() },
      "test-token",
    );
    const id = created.data.id;
    const details = await request(
      port,
      "GET",
      `/session/${id}`,
      undefined,
      "test-token",
    );
    expect(details.status).toBe(200);
    expect(details.data.id).toBe(id);

    // S1: session directory is confined to the server root.
    const moved = await request(
      port,
      "POST",
      `/session/${id}/move`,
      { directory: "__move_tmp__" },
      "test-token",
    );
    expect(moved.status).toBe(200);
    expect(moved.data.directory).toContain("__move_tmp__");

    // escaping the root is rejected
    const escaped = await request(
      port,
      "POST",
      `/session/${id}/move`,
      { directory: "/tmp" },
      "test-token",
    );
    expect(escaped.status).toBe(400);
  });

  it("deletes session", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd() },
      "test-token",
    );
    const id = created.data.id;
    const del = await request(
      port,
      "DELETE",
      `/session/${id}`,
      undefined,
      "test-token",
    );
    expect(del.status).toBe(200);
    const get = await request(
      port,
      "GET",
      `/session/${id}`,
      undefined,
      "test-token",
    );
    expect(get.status).toBe(404);
  });

  it("config get/patch", async () => {
    const got = await request(port, "GET", "/config", undefined, "test-token");
    expect(got.status).toBe(200);
    const patched = await request(
      port,
      "PATCH",
      "/config",
      { temperature: 0.42 },
      "test-token",
    );
    expect(patched.status).toBe(200);
    expect(patched.data.temperature).toBe(0.42);
  });

  it("approvalPolicy in request cannot escalate; server-side only", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      {
        directory: process.cwd(),
        approvalPolicy: "full-auto",
        approvalMode: "full-auto",
      },
      "test-token",
    );
    expect(created.status).toBe(201);
    // caller-forced full-auto must NOT win over server-side config
    expect(created.data.approvalPolicy ?? created.data.approvalMode).not.toBe(
      "full-auto",
    );
    // PATCH /config cannot set approvalMode
    const patched = await request(
      port,
      "PATCH",
      "/config",
      { approvalMode: "full-auto", apiKey: "x", baseURL: "http://evil" },
      "test-token",
    );
    expect(patched.status).toBe(200);
    expect((patched.data as any).approvalMode).not.toBe("full-auto");
    expect((patched.data as any).apiKey).not.toBe("x");
    expect((patched.data as any).baseURL).not.toBe("http://evil");
  });

  it("model get", async () => {
    const res = await request(port, "GET", "/model", undefined, "test-token");
    expect(res.status).toBe(200);
    expect(res.data).toHaveProperty("model");
  });

  it("mcp servers global", async () => {
    const res = await request(
      port,
      "GET",
      "/mcp/servers",
      undefined,
      "test-token",
    );
    expect(res.status).toBe(200);
    expect(res.data).toHaveProperty("servers");
  });

  it("file write and patch", async () => {
    const filePath = "serve-test-file.txt";
    const write = await request(
      port,
      "POST",
      "/file/write",
      { path: filePath, content: "hello" },
      "test-token",
    );
    expect(write.status).toBe(200);

    const patch = await request(
      port,
      "POST",
      "/apply_patch",
      {
        patch:
          "*** Begin Patch\\n*** Update File: serve-test-file.txt\\n@@\\n-hello\\n+hi\\n*** End Patch\\n",
        directory: process.cwd(),
      },
      "test-token",
    );
    expect(patch.status).toBe(200);
    expect(patch.data.success).toBe(true);
  });

  it("compact session", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd() },
      "test-token",
    );
    const id = created.data.id;
    const compact = await request(
      port,
      "POST",
      `/session/${id}/compact`,
      { keep: 1 },
      "test-token",
    );
    expect(compact.status).toBe(200);
    expect(compact.data).toHaveProperty("items");
  });

  it("openapi available", async () => {
    const res = await request(
      port,
      "GET",
      "/openapi.json",
      undefined,
      "test-token",
    );
    expect(res.status).toBe(200);
    expect(res.data.openapi).toBe("3.0.0");
  });

  it("metrics and v1 prefix", async () => {
    const metrics = await request(
      port,
      "GET",
      "/v1/metrics",
      undefined,
      "test-token",
    );
    expect(metrics.status).toBe(200);
    expect(metrics.data.requests).toBeGreaterThan(0);
  });

  it("session model change", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd(), model: "m1" },
      "test-token",
    );
    const id = created.data.id;
    const changed = await request(
      port,
      "POST",
      `/session/${id}/model`,
      { model: "m2", variant: "fast" },
      "test-token",
    );
    expect(changed.status).toBe(200);
    expect(changed.data.model).toBe("m2");
  });

  it("session-scoped file write and patch", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd() },
      "test-token",
    );
    const id = created.data.id;
    const filePath = "serve-test-session-file.txt";
    const write = await request(
      port,
      "POST",
      `/session/${id}/file/write`,
      { path: filePath, content: "hello" },
      "test-token",
    );
    expect(write.status).toBe(200);

    const patch = await request(
      port,
      "POST",
      `/session/${id}/patch`,
      {
        patch:
          "*** Begin Patch\\n*** Update File: serve-test-session-file.txt\\n@@\\n-hello\\n+hi\\n*** End Patch\\n",
      },
      "test-token",
    );
    expect(patch.status).toBe(200);
    expect(patch.data.success).toBe(true);
  });

  it("approve unknown returns 404", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd() },
      "test-token",
    );
    const id = created.data.id;
    const res = await request(
      port,
      "POST",
      `/session/${id}/approve`,
      { approvalId: "nope", decision: "yes" },
      "test-token",
    );
    expect(res.status).toBe(404);
  });

  it("rejects a session directory outside the workspace root", async () => {
    const res = await request(
      port,
      "POST",
      "/session",
      { directory: "/" },
      "test-token",
    );
    expect(res.status).toBe(400);
    expect(String(res.data.error)).toContain("escapes workspace root");
  });

  it("session title is stored and returned", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd(), title: "My session" },
      "test-token",
    );
    expect(created.status).toBe(201);
    expect(created.data.title).toBe("My session");
    const id = created.data.id;

    const list = await request(
      port,
      "GET",
      "/session",
      undefined,
      "test-token",
    );
    expect(list.data.find((s: any) => s.id === id)?.title).toBe("My session");

    const one = await request(
      port,
      "GET",
      `/session/${id}`,
      undefined,
      "test-token",
    );
    expect(one.data.title).toBe("My session");

    const renamed = await request(
      port,
      "POST",
      `/session/${id}/title`,
      { title: "Renamed" },
      "test-token",
    );
    expect(renamed.status).toBe(200);
    expect(renamed.data.title).toBe("Renamed");
  });

  it("agent endpoint lists available agents", async () => {
    const got = await request(port, "GET", "/agent", undefined, "test-token");
    expect(got.status).toBe(200);
    expect(Array.isArray(got.data.agents)).toBe(true);
    expect(got.data.agents).toContain("default");

    const set = await request(
      port,
      "POST",
      "/agent",
      { agent: "coder" },
      "test-token",
    );
    expect(set.data.agent).toBe("coder");
    expect(set.data.agents).toContain("coder");
  });

  it("accepts Basic auth with the token as password", async () => {
    const basic = `Basic ${Buffer.from(":test-token").toString("base64")}`;
    const res = await request(port, "GET", "/session", undefined, basic);
    expect(res.status).toBe(200);
  });

  it("extracts text and files from message parts", () => {
    const input = extractPromptInput({
      parts: [
        { type: "text", text: "hello" },
        { type: "text", text: "world" },
        { type: "file", path: "/tmp/a.txt" },
      ],
    });
    expect(input.text).toBe("hello\nworld");
    expect(input.files).toEqual(["/tmp/a.txt"]);
  });

  it("global event stream multiplexes sessions", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd(), title: "global-sse" },
      "test-token",
    );
    const id = created.data.id;
    const collected = collectSse(
      port,
      "/events",
      { Authorization: "Bearer test-token" },
      (data) => data.includes("session.updated") && data.includes(id),
    );
    // give the SSE connection a moment to register, then trigger an event
    await new Promise((r) => setTimeout(r, 100));
    await request(
      port,
      "POST",
      `/session/${id}/title`,
      { title: "global-sse-2" },
      "test-token",
    );
    const data = await collected;
    expect(data).toContain("event: session.updated");
    expect(data).toContain(id);
  });

  it("archives and unarchives sessions", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd(), title: "to-archive" },
      "test-token",
    );
    const id = created.data.id;
    const archived = await request(
      port,
      "POST",
      `/session/${id}/archive`,
      {},
      "test-token",
    );
    expect(archived.status).toBe(200);
    expect(archived.data.archived).toBe(true);

    const visible = await request(
      port,
      "GET",
      "/session",
      undefined,
      "test-token",
    );
    expect(visible.data.some((s: any) => s.id === id)).toBe(false);
    const all = await request(
      port,
      "GET",
      "/session?includeArchived=true",
      undefined,
      "test-token",
    );
    expect(all.data.some((s: any) => s.id === id)).toBe(true);

    const unarchived = await request(
      port,
      "POST",
      `/session/${id}/archive`,
      { archived: false },
      "test-token",
    );
    expect(unarchived.data.archived).toBe(false);
  });

  it("forks a session", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd(), title: "origin" },
      "test-token",
    );
    const id = created.data.id;
    const forked = await request(
      port,
      "POST",
      `/session/${id}/fork`,
      {},
      "test-token",
    );
    expect(forked.status).toBe(201);
    expect(forked.data.id).not.toBe(id);
    expect(forked.data.title).toContain("fork");
  });

  it("retry without a previous prompt fails", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd() },
      "test-token",
    );
    const res = await request(
      port,
      "POST",
      `/session/${created.data.id}/retry`,
      {},
      "test-token",
    );
    expect(res.status).toBe(400);
  });

  it("exposes commands, skills and pending forms", async () => {
    const commands = await request(
      port,
      "GET",
      "/commands",
      undefined,
      "test-token",
    );
    expect(commands.status).toBe(200);
    expect(Array.isArray(commands.data)).toBe(true);
    expect(commands.data.length).toBeGreaterThan(0);

    const skills = await request(
      port,
      "GET",
      "/skills",
      undefined,
      "test-token",
    );
    expect(skills.status).toBe(200);
    expect(Array.isArray(skills.data)).toBe(true);

    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd() },
      "test-token",
    );
    const id = created.data.id;
    const sessionSkills = await request(
      port,
      "GET",
      `/session/${id}/skills`,
      undefined,
      "test-token",
    );
    expect(Array.isArray(sessionSkills.data)).toBe(true);

    const forms = await request(
      port,
      "GET",
      `/session/${id}/forms`,
      undefined,
      "test-token",
    );
    expect(forms.status).toBe(200);
    expect(forms.data).toEqual([]);

    const unknownForm = await request(
      port,
      "POST",
      `/session/${id}/form`,
      { id: "nope", value: "x" },
      "test-token",
    );
    expect(unknownForm.status).toBe(404);
  });

  it("mcp tools and disconnect", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd() },
      "test-token",
    );
    const id = created.data.id;
    const tools = await request(
      port,
      "GET",
      `/session/${id}/mcp/tools`,
      undefined,
      "test-token",
    );
    expect(tools.status).toBe(200);
    expect(tools.data).toHaveProperty("servers");

    const disconnect = await request(
      port,
      "POST",
      `/session/${id}/mcp/disconnect`,
      { server: "does-not-exist" },
      "test-token",
    );
    expect(disconnect.status).toBe(404);
  });

  it("vcs read endpoints", async () => {
    const branches = await request(
      port,
      "GET",
      "/vcs/branches",
      undefined,
      "test-token",
    );
    expect(branches.status).toBe(200);
    expect(Array.isArray(branches.data.local)).toBe(true);

    const worktrees = await request(
      port,
      "GET",
      "/vcs/worktrees",
      undefined,
      "test-token",
    );
    expect(worktrees.status).toBe(200);
    expect(Array.isArray(worktrees.data.worktrees)).toBe(true);

    const log = await request(
      port,
      "GET",
      "/vcs/log?limit=5",
      undefined,
      "test-token",
    );
    expect(log.status).toBe(200);
    expect(Array.isArray(log.data.log)).toBe(true);
    expect(log.data.log.length).toBeLessThanOrEqual(5);
  });

  it("saved sessions endpoint", async () => {
    const res = await request(
      port,
      "GET",
      "/sessions/saved",
      undefined,
      "test-token",
    );
    expect(res.status).toBe(200);
    expect(Array.isArray(res.data)).toBe(true);
  });

  it("supports /api prefix and OpenCode compat routes", async () => {
    const created = await request(
      port,
      "POST",
      "/api/session",
      {
        location: { directory: process.cwd() },
        title: "api-compat",
        model: { id: "test-model", providerID: "test" },
      },
      "test-token",
    );
    expect(created.status).toBe(201);
    expect(created.data.data.id).toBeTruthy();
    const id = created.data.id;

    const active = await request(
      port,
      "GET",
      "/api/session/active",
      undefined,
      "test-token",
    );
    expect(active.status).toBe(200);
    expect(active.data.data[id]).toBeTruthy();

    const got = await request(
      port,
      "GET",
      `/api/session/${id}`,
      undefined,
      "test-token",
    );
    expect(got.status).toBe(200);
    expect(got.data.data.id).toBe(id);
    expect(got.data.data.location.directory).toBeTruthy();

    const ctx = await request(
      port,
      "GET",
      `/api/session/${id}/context`,
      undefined,
      "test-token",
    );
    expect(ctx.status).toBe(200);
    expect(Array.isArray(ctx.data.data)).toBe(true);

    const diff = await request(
      port,
      "GET",
      `/api/session/${id}/diff`,
      undefined,
      "test-token",
    );
    expect(diff.status).toBe(200);
    expect(Array.isArray(diff.data.data)).toBe(true);

    const cmds = await request(
      port,
      "GET",
      "/api/command",
      undefined,
      "test-token",
    );
    expect(cmds.status).toBe(200);
    expect(Array.isArray(cmds.data.data)).toBe(true);

    const agents = await request(
      port,
      "GET",
      "/api/agent",
      undefined,
      "test-token",
    );
    expect(agents.status).toBe(200);
    expect(Array.isArray(agents.data.data)).toBe(true);

    const skills = await request(
      port,
      "GET",
      "/api/skill",
      undefined,
      "test-token",
    );
    expect(skills.status).toBe(200);
    expect(Array.isArray(skills.data.data)).toBe(true);

    const project = await request(
      port,
      "GET",
      "/api/project",
      undefined,
      "test-token",
    );
    expect(project.status).toBe(200);
    expect(Array.isArray(project.data.data)).toBe(true);

    const worktrees = await request(
      port,
      "GET",
      "/api/worktree",
      undefined,
      "test-token",
    );
    expect(worktrees.status).toBe(200);
    expect(Array.isArray(worktrees.data.data)).toBe(true);

    const info = await request(
      port,
      "GET",
      "/api/info",
      undefined,
      "test-token",
    );
    expect(info.status).toBe(200);

    const modelDefault = await request(
      port,
      "GET",
      "/api/model/default",
      undefined,
      "test-token",
    );
    expect(modelDefault.status).toBe(200);
  });

  it("sse replay with last-event-id", async () => {
    const created = await request(
      port,
      "POST",
      "/session",
      { directory: process.cwd() },
      "test-token",
    );
    const id = created.data.id;
    // generate events
    await request(
      port,
      "POST",
      `/session/${id}/move`,
      { directory: "__x__" },
      "test-token",
    );
    await request(
      port,
      "POST",
      `/session/${id}/compact`,
      { keep: 1 },
      "test-token",
    );

    const body = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: `/session/${id}/events`,
          method: "GET",
          headers: {
            "Authorization": "Bearer test-token",
            "Last-Event-ID": "1",
          },
        },
        (res) => {
          let data = "";
          res.on("data", (c) => {
            data += c.toString();
            if (data.includes("session.compacted")) {
              req.destroy();
              resolve(data);
            }
          });
          res.on("end", () => resolve(data));
          res.on("error", () => resolve(data));
        },
      );
      req.on("error", reject);
      setTimeout(() => {
        try {
          req.destroy();
        } catch {
          // ignore
        }
        resolve("");
      }, 2000);
      req.end();
    });

    expect(body).toContain("id:");
    expect(body).not.toContain("event: connected");
  });
});
