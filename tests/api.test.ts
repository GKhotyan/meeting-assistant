import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, renameSync, symlinkSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { Controller } from "./support/controller";
import { createApp } from "../src/server/app";
import { accessConfig } from "../src/server/access";
import { Scheduler } from "../src/core/scheduling/schedules";
import { CompatibleModelSettings } from "../src/infrastructure/settings/compatible-models";
import { CredentialStore } from "../src/infrastructure/security/credential-store";
async function app(password?: string, existingRoot?: string, publicOrigin?: string, deepgramFetch?: typeof fetch, aiFetch?: typeof fetch, gigaamOrigin?: string) {
  const root = existingRoot ?? mkdtempSync(join(tmpdir(), "ea-api-"));
  const workers: any[] = [];
  const c = new Controller(root, () => {
    const w = new EventEmitter() as any;
    w.send = () => {};
    w.kill = () => {};
    workers.push(w);
    return w;
  });
  const server = createApp(c, {
    password,
    publicOrigin,
    deepgramFetch,
    aiFetch,
    gigaamOrigin,
    publicDir: join(process.cwd(), "public"),
    scheduler: new Scheduler(root, c),
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as any;
  return {
    c,
    root,
    workers,
    base: "http://127.0.0.1:" + addr.port,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
test("OpenAI-compatible models persist independently without exposing keys or activating a provider", async () => {
  const unexpectedRequest: typeof fetch = async () => assert.fail("Saving a model must not contact its server");
  const a = await app("password", undefined, undefined, undefined, unexpectedRequest);
  const path = "/api/settings/ai/compatible-models";
  const auth = { Authorization: "Basic " + Buffer.from("assistant:password").toString("base64") };
  const request = (base: string, method = "GET", data?: object, id = "", origin?: string) =>
    fetch(base + path + id, {
      method,
      headers: { ...auth, "Content-Type": "application/json", ...(origin && { Origin: origin }) },
      body: data && JSON.stringify(data),
    });
  const first = { name: "Local Gemma", baseUrl: "http://ollama:11434/v1/", model: "gemma4:12b" };
  const second = { name: "Office Gemma", baseUrl: "https://gateway.test/ai/v1", model: "team/gemma4@q4", apiKey: "fixture-private-token" };
  try {
    assert.equal((await fetch(a.base + path)).status, 401);
    assert.equal((await request(a.base, "POST", first, "", "https://other.test")).status, 403);
    assert.deepEqual(await (await request(a.base)).json(), { models: [] });
    for (const baseUrl of ["file:///tmp/chat", "https://user:secret@gateway.test/v1", "https://gateway.test/v1?token=secret"])
      assert.equal((await request(a.base, "POST", { ...first, baseUrl })).status, 400);
    assert.equal((await fetch(a.base + "/api/settings/ai", {
      method: "PUT", headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "openai", model: "gpt-4.1", apiKey: "original-key" }),
    })).status, 200);
    const firstResponse = await request(a.base, "POST", first);
    assert.equal(firstResponse.status, 201);
    const added = await firstResponse.json();
    assert.deepEqual(added, { ...first, id: added.id, baseUrl: "http://ollama:11434/v1", hasApiKey: false });
    const secondResponse = await request(a.base, "POST", second);
    assert.equal(secondResponse.status, 201);
    const office = await secondResponse.json();
    assert.deepEqual(office, { id: office.id, name: second.name, baseUrl: second.baseUrl, model: second.model, hasApiKey: true });
    assert.notEqual(office.id, added.id);
    assert.equal((await request(a.base, "POST", { ...first, name: "local gemma" })).status, 409);
    assert.ok(!readFileSync(join(a.root, "settings/api-keys.json"), "utf8").includes(second.apiKey));

    const restarted = await app("password", a.root);
    try {
      assert.deepEqual(await (await request(restarted.base)).json(), { models: [added, office] });
      const { provider, providers } = await (await fetch(restarted.base + "/api/settings/ai", { headers: auth })).json();
      assert.equal(provider, "openai");
      assert.equal(providers.openai.configured, true);
      const edited = await request(restarted.base, "PUT", { ...second, name: "Office", apiKey: "" }, "/" + office.id);
      assert.deepEqual(await edited.json(), { ...office, name: "Office" });
      const moved = await request(restarted.base, "PUT", { ...second, baseUrl: "https://new.test/v1", apiKey: "" }, "/" + office.id);
      assert.equal((await moved.json()).hasApiKey, false);
      assert.equal((await request(restarted.base, "DELETE", {}, "/" + office.id)).status, 204);
      assert.deepEqual(await (await request(restarted.base)).json(), { models: [added] });
      const store = new CredentialStore(a.root);
      store.write({ ...store.read(), openAICompatibleModels: [{ id: added.id }] });
      const before = readFileSync(join(a.root, "settings/api-keys.json"), "utf8");
      assert.equal((await request(restarted.base, "POST", second)).status, 409);
      assert.equal(readFileSync(join(a.root, "settings/api-keys.json"), "utf8"), before);
    } finally { await restarted.close(); }
  } finally {
    await a.close();
    rmSync(a.root, { recursive: true, force: true });
  }
});

test("OpenAI-compatible checks verify a model without saving or sending stored keys to another URL", async () => {
  const calls: { url: string; key: string | null }[] = [];
  let upstream = () => Response.json({ object: "list", data: [{ id: "detmir-gpt", object: "model" }] });
  const transport: typeof fetch = async (url, options) => {
    assert.equal(options?.method, "GET");
    assert.equal(options?.body, undefined);
    assert.equal(options?.redirect, "error");
    assert.ok(options?.signal);
    calls.push({ url: String(url), key: new Headers(options.headers).get("Authorization") });
    return upstream();
  };
  const a = await app("password", undefined, undefined, undefined, transport);
  const path = a.base + "/api/settings/ai/compatible-models";
  const auth = { Authorization: "Basic " + Buffer.from("assistant:password").toString("base64") };
  const send = (suffix: string, data: object, headers: Record<string, string> = auth) => fetch(path + suffix, {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(data),
  });
  const draft = { baseUrl: "https://gateway.test/ai/v1/", model: "detmir-gpt" };
  try {
    assert.equal((await send("/check", draft, { Authorization: "" })).status, 401);
    assert.equal((await send("/check", draft, { ...auth, Origin: "https://other.test" })).status, 403);
    assert.equal((await send("/check", { ...draft, baseUrl: "file:///tmp/api" })).status, 400);
    assert.equal(calls.length, 0);
    assert.equal((await (await send("/check", { ...draft, apiKey: "draft-token" })).json()).valid, true);
    assert.deepEqual(await (await fetch(path, { headers: auth })).json(), { models: [] });
    const saved = await (await send("", { ...draft, name: "Office", apiKey: "saved-token" })).json();
    const suffix = "/" + saved.id + "/check";
    const credentials = join(a.root, "settings/api-keys.json");
    const before = readFileSync(credentials, "utf8");
    assert.equal((await (await send(suffix, draft)).json()).valid, true);
    assert.equal((await (await send(suffix, { ...draft, baseUrl: "http://ollama:11434/v1" })).json()).valid, true);
    const missing = await (await send(suffix, { ...draft, model: "unlisted", apiKey: null })).json();
    assert.equal(missing.valid, false);
    assert.match(missing.message, /not listed/i);
    assert.deepEqual(calls, [
      { url: "https://gateway.test/ai/v1/models", key: "Bearer draft-token" },
      { url: "https://gateway.test/ai/v1/models", key: "Bearer saved-token" },
      { url: "http://ollama:11434/v1/models", key: null },
      { url: "https://gateway.test/ai/v1/models", key: null },
    ]);
    upstream = () => new Response("saved-token", { status: 401 });
    const denied = await (await send(suffix, draft)).json();
    assert.equal(denied.valid, false);
    assert.match(denied.message, /API key/i);
    assert.ok(!JSON.stringify(denied).includes("saved-token"));
    upstream = () => new Response("x".repeat(1048577));
    assert.equal((await (await send(suffix, draft)).json()).valid, false);
    assert.equal(readFileSync(credentials, "utf8"), before);
  } finally {
    await a.close();
    rmSync(a.root, { recursive: true, force: true });
  }
});

test("Deepgram API keeps secrets private and checks drafts without saving them", async () => {
  const checked: string[] = [];
  const transport: typeof fetch = async (_url, options) => {
    checked.push((options?.headers as Record<string, string>).Authorization);
    return Response.json({ subject: "subject", accessor: "accessor" });
  };
  const a = await app(undefined, undefined, undefined, transport);
  const send = (method: string, value: unknown, suffix = "") => fetch(a.base + "/api/settings/deepgram" + suffix, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(value),
  });
  try {
    const defaults = await (await fetch(a.base + "/api/settings/deepgram")).json();
    assert.deepEqual(defaults, { configured: false, language: "ru", diarize: false,
      languages: ["ru", "en", "de", "fr", "es", "it", "pt", "uk", "multi"] });
    assert.equal((await send("POST", {}, "/check")).status, 400);
    assert.equal((await send("PUT", { apiKey: "saved-secret" })).status, 200);
    assert.equal((await (await send("POST", { apiKey: "draft-secret" }, "/check")).json()).valid, true);
    assert.equal((await (await send("POST", { apiKey: "" }, "/check")).json()).valid, true);
    assert.deepEqual(checked, ["Token draft-secret", "Token saved-secret"]);
    assert.equal((await send("POST", { apiKey: "\n" }, "/check")).status, 400);
    for (const invalid of [null, [], { apiKey: 42 }, { apiKey: "bad\nkey" }, { apiKey: "" }])
      assert.equal((await send("PUT", invalid)).status, 400);
    const restored = await app(undefined, a.root, undefined, transport);
    try {
      assert.deepEqual(await (await fetch(restored.base + "/api/settings/deepgram")).json(), { ...defaults, configured: true });
      const preferences = await fetch(a.base + "/api/settings", {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({botName: "Changed"})});
      assert.equal(preferences.status, 200);
      assert.equal((await send("PUT", { language: "auto" })).status, 400);
      assert.equal((await send("PUT", { diarize: "true" })).status, 400);
      assert.equal((await send("PUT", { language: "en", diarize: true })).status, 200);
      const updated = { ...defaults, configured: true, language: "en", diarize: true };
      assert.deepEqual(await (await fetch(restored.base + "/api/settings/deepgram")).json(), updated);
      await send("POST", {}, "/check");
      assert.equal(checked.at(-1), "Token saved-secret");
      assert.deepEqual(await (await send("DELETE", {})).json(), { ...updated, configured: false });
      assert.deepEqual(await (await fetch(restored.base + "/api/settings/deepgram")).json(), { ...updated, configured: false });
    } finally { await restored.close(); }
  } finally { await a.close(); }
});
test("Deepgram routes require app authentication and reject cross-site writes/checks", async () => {
  const a = await app("secret");
  try {
    for (const [method, suffix] of [["GET", ""], ["PUT", ""], ["DELETE", ""], ["POST", "/check"]]) {
      const url = a.base + "/api/settings/deepgram" + suffix;
      const headers = { "Content-Type": "application/json", Authorization: "Basic " + Buffer.from("assistant:secret").toString("base64") };
      assert.equal((await fetch(url, {method, headers: {"Content-Type": "application/json"}})).status, 401);
      if (method !== "GET") assert.equal((await fetch(url, {method, headers: {...headers, Origin: "https://evil.test"}, body: "{}"})).status, 403);
      else assert.equal((await fetch(url, {headers})).status, 200);
    }
  } finally { await a.close(); }
});
test("Damaged Whisper settings stay isolated from the transcription provider catalog", async () => {
  const a = await app();
  try {
    const dir = join(a.root, "settings");
    const file = join(dir, "whisper.json");
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, "{damaged");
    assert.equal((await fetch(a.base + "/api/settings/whisper")).status, 500);
    const catalog = await fetch(a.base + "/api/providers");
    assert.equal(catalog.status, 200);
    const { stt } = await catalog.json();
    assert.ok(stt.some((provider: { id: string }) => provider.id === "deepgram"));
    assert.equal(stt.find((provider: { id: string }) => provider.id === "whisper").configured, false);
    assert.equal(readFileSync(file, "utf8"), "{damaged");
  } finally {
    await a.close();
    rmSync(a.root, { recursive: true, force: true });
  }
});
test("Whisper preferences accept a legacy address and persist independently of Deepgram and address reset", async t => {
  const a = await app();
  t.after(() => rmSync(a.root, { recursive: true, force: true }));
  const path = "/api/settings/whisper";
  const request = (base: string, method = "GET", data?: object) => fetch(base + path, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  try {
    const defaults = await (await request(a.base)).json();
    assert.equal(defaults.language, "ru");
    const address = "http://127.0.0.1:18178";
    const file = join(a.root, "settings", "whisper.json");
    mkdirSync(join(a.root, "settings"), { recursive: true });
    writeFileSync(file, JSON.stringify(address));
    assert.deepEqual(await (await request(a.base)).json(), { ...defaults, address, source: "saved" });
    assert.equal(readFileSync(file, "utf8"), JSON.stringify(address));
    for (const data of [{ language: "multi" }, { language: "xx" }, { language: null }, { diarize: true }])
      assert.equal((await request(a.base, "PUT", data)).status, 400);
    assert.deepEqual(await (await request(a.base, "PUT", { language: "ja" })).json(),
      { ...defaults, address, source: "saved", language: "ja" });
    const restored = await app(undefined, a.root);
    try {
      assert.deepEqual(await (await request(restored.base)).json(), { ...defaults, address, source: "saved", language: "ja" });
      assert.equal((await (await fetch(restored.base + "/api/settings/deepgram")).json()).language, "ru");
      assert.deepEqual(await (await request(restored.base, "DELETE", {})).json(), { ...defaults, language: "ja" });
    } finally { await restored.close(); }
  } finally { await a.close(); }
});
test("GigaAM settings check drafts, persist independently of Whisper, and reset to the deployment address", async () => {
  const engine = createServer((req, res) => {
    const body = req.url === "/health" ? { status: "ok", model: "gigaam-v3-e2e-rnnt" } : { status: "ready" };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(body));
  });
  await new Promise<void>(resolve => engine.listen(0, "127.0.0.1", resolve));
  const address = "http://127.0.0.1:" + (engine.address() as { port: number }).port;
  const fallback = "http://localhost:9876";
  const a = await app("secret", undefined, undefined, undefined, undefined, fallback);
  const request = (path: string, method = "GET", data?: object, origin?: string) => fetch(a.base + path, {
    method, headers: {
      Authorization: "Basic " + Buffer.from("assistant:secret").toString("base64"),
      ...(data && { "Content-Type": "application/json" }), ...(origin && { Origin: origin }),
    }, body: data && JSON.stringify(data),
  });
  const path = "/api/settings/gigaam";
  const expectedFallback = { address: fallback, source: "environment" };
  try {
    assert.equal((await fetch(a.base + path)).status, 401);
    assert.equal((await request(path + "/check", "POST", { address }, "https://example.invalid")).status, 403);
    assert.equal((await request(path + "/check", "POST", { address: address + "/health" })).status, 400);
    assert.deepEqual(await (await request(path)).json(), expectedFallback);
    assert.equal((await (await request(path + "/check", "POST", { address })).json()).ready, true);
    assert.deepEqual(await (await request(path)).json(), expectedFallback);
    const whisperAddress = "http://127.0.0.1:18178";
    const whisper = await (await request("/api/settings/whisper", "PUT", { address: whisperAddress })).json();
    assert.equal(whisper.address, whisperAddress);
    assert.equal(whisper.source, "saved");
    assert.equal(whisper.language, "ru");
    assert.ok(whisper.languages.includes("auto"));
    assert.equal((await request(path, "PUT", { language: "en" })).status, 400);
    assert.deepEqual(await (await request(path, "PUT", { address })).json(), { address, source: "saved" });
    assert.equal(JSON.parse(readFileSync(join(a.root, "settings", "gigaam.json"), "utf8")), address);
    const restored = await app(undefined, a.root, undefined, undefined, undefined, "invalid origin");
    try {
      assert.deepEqual(await (await fetch(restored.base + path)).json(), { address, source: "saved" });
    } finally { await restored.close(); }
    assert.equal((await (await request(path + "/check", "POST", {})).json()).ready, true);
    assert.deepEqual(await (await request(path, "DELETE", {})).json(), expectedFallback);
    assert.deepEqual(await (await request("/api/settings/whisper")).json(), whisper);
  } finally {
    await a.close();
    await new Promise<void>(resolve => engine.close(() => resolve()));
    rmSync(a.root, { recursive: true, force: true });
  }
});
test("API stores name, rejects invalid input and concurrent launch", async () => {
  const a = await app();
  try {
    const req = (path: string, body: any) =>
      fetch(a.base + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const settings = await fetch(a.base + "/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botName: "Notes" }),
    });
    assert.equal((await settings.json()).botName, "Notes");
    assert.equal(
      (
        await req("/api/sessions", {
          meetingUrl: "https://evil.test",
          botName: "A",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await req("/api/sessions", {
          meetingUrl: "https://zoom.us/j/12345678901",
          botName: "Notes",
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await req("/api/sessions", {
          meetingUrl: "https://zoom.us/j/12345678901",
          botName: "Notes",
        })
      ).status,
      409,
    );
    assert.equal(
      (await (await fetch(a.base + "/api/sessions")).json()).sessions.length,
      1,
    );
  } finally {
    await a.close();
  }
});
test("API challenges missing credentials and rejects cross-site mutation", async () => {
  const a = await app("secret");
  try {
    assert.equal((await fetch(a.base + "/api/settings")).status, 401);
    const headers = {
      Authorization:
        "Basic " + Buffer.from("assistant:secret").toString("base64"),
    };
    assert.equal(
      (await fetch(a.base + "/api/settings", { headers })).status,
      200,
    );
    assert.equal(
      (
        await fetch(a.base + "/api/settings", {
          method: "PUT",
          headers: {
            ...headers,
            "Content-Type": "application/json",
            Origin: "https://evil.test",
          },
          body: '{"botName":"bad"}',
        })
      ).status,
      403,
    );
  } finally {
    await a.close();
  }
});
test("HTTPS proxy configuration enforces both Basic Auth and the exact browser origin", async () => {
  const origin = "https://meet.example.org:8443";
  const config = accessConfig({
    ACCESS_MODE: "server", APP_PASSWORD: " fixture ", PUBLIC_ORIGIN: origin,
    HOST: "0.0.0.0", BIND_ADDRESS: "127.0.0.1",
  });
  const a = await app(config.password, undefined, config.publicOrigin);
  try {
    const update = (browserOrigin: string, password: string) => fetch(a.base + "/api/settings", {
      method: "PUT",
      headers: {
        Authorization: "Basic " + Buffer.from("assistant:" + password).toString("base64"),
        Origin: browserOrigin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ botName: "Proxy fixture" }),
    });
    assert.equal((await fetch(a.base + "/health")).status, 200);
    assert.equal((await fetch(a.base + "/api/sessions")).status, 401);
    assert.equal((await update(origin, "fixture")).status, 401);
    assert.equal((await update("http://meet.example.org:8443", " fixture ")).status, 403);
    assert.equal((await update("https://meet.example.org", " fixture ")).status, 403);
    assert.equal((await update(origin, " fixture ")).status, 200);
  } finally {
    await a.close();
    rmSync(a.root, { recursive: true, force: true });
  }
});
test("configured public origin allows proxy requests while rejecting other origins and spoofed forwarded hosts", async () => {
  const a = await app(undefined, undefined, "http://meeting-assistant.s.sandboxes.detmir-infra.ru/");
  try {
    const update = (origin: string) => fetch(a.base + "/api/settings", {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "X-Forwarded-Host": "evil.test",
        "X-Forwarded-Proto": "https",
      },
      body: '{"botName":"Proxy Notes"}',
    });
    const result = await update("http://meeting-assistant.s.sandboxes.detmir-infra.ru");
    assert.equal(result.status, 200);
    assert.equal((await result.json()).botName, "Proxy Notes");
    for (const origin of ["https://evil.test", "http://meeting-assistant.s.sandboxes.detmir-infra.ru.evil.test", "https://meeting-assistant.s.sandboxes.detmir-infra.ru", a.base, "null", "invalid"]) {
      assert.equal((await update(origin)).status, 403, origin);
    }
  } finally {
    await a.close();
  }
});
test("API only downloads manifest files and refuses traversal", async () => {
  const a = await app();
  try {
    const id = "session-test";
    mkdirSync(join(a.root, "recordings", id));
    writeFileSync(join(a.root, "recordings", id, "audio.webm"), "audio");
    (a.c as any).sessions.set(id, {
      id,
      status: "completed",
      botName: "A",
      createdAt: "2026",
      files: [
        {
          id: "audio",
          name: "audio.webm",
          status: "ready",
          kind: "audio",
          bytes: 5,
        },
      ],
    });
    const result = await fetch(a.base + "/api/sessions/" + id + "/files/audio");
    assert.equal(result.status, 200);
    assert.equal(await result.text(), "audio");
    assert.equal(
      (await fetch(a.base + "/api/sessions/" + id + "/files/unknown")).status,
      404,
    );
    writeFileSync(join(a.root, "recordings", id, "shot.jpg"), "jpeg");
    (a.c as any).sessions.get(id).files.push({ id: "screenshot-000000", name: "shot.jpg", kind: "screenshot", status: "ready", bytes: 4 });
    const shot = await fetch(a.base + "/api/sessions/" + id + "/files/screenshot-000000");
    assert.equal(shot.headers.get("content-type"), "image/jpeg");
    assert.equal(await shot.text(), "jpeg");
    (a.c as any).sessions.get(id).files[0].name = "../../settings.json";
    assert.equal(
      (await fetch(a.base + "/api/sessions/" + id + "/files/audio")).status,
      404,
    );
  } finally {
    await a.close();
  }
});

test("DELETE permanently removes a finished session and all its files, preserving other sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "ea-api-"));
  for (const id of ["delete-me", "keep-me"]) {
    const dir = join(root, "recordings", id);
    mkdirSync(join(dir, "audio-parts"), { recursive: true });
    for (const file of ["audio.webm", "screen.mp4", "shot.jpg", "worker.log", "audio-parts/000000.webm"])
      writeFileSync(join(dir, file), "data");
    const session = { id, status: "completed", botName: "Notes", createdAt: "2026", files: [] };
    writeFileSync(join(dir, "session.json"), JSON.stringify(session));
  }
  const a = await app(undefined, root);
  try {
    const response = await fetch(a.base + "/api/sessions/delete-me", {
      method: "DELETE", headers: { "Content-Type": "application/json" },
    });
    assert.equal(response.status, 200);
    assert.equal(existsSync(join(a.root, "recordings", "delete-me")), false);
    assert.equal(a.c.getSession("delete-me"), undefined);
    assert.equal(existsSync(join(a.root, "recordings", "keep-me", "audio.webm")), true);
    const restored = new Controller(a.root, () => { throw Error("unused"); });
    assert.deepEqual(restored.list().map(s => s.id), ["keep-me"]);
    assert.equal((await fetch(a.base + "/api/sessions/delete-me")).status, 404);
    assert.equal((await fetch(a.base + "/api/sessions/delete-me/files/audio")).status, 404);
  } finally { await a.close(); }
});

test("DELETE rejects active sessions and cross-site requests", async () => {
  const a = await app();
  try {
    const session = await a.c.startSession({ meetingUrl: "https://zoom.us/j/12345678901", botName: "Notes" });
    const url = a.base + "/api/sessions/" + session.id;
    const headers = { "Content-Type": "application/json" };
    assert.equal((await fetch(url, { method: "DELETE", headers })).status, 409);
    assert.equal(existsSync(join(a.root, "recordings", "Meeting_" + session.id, "session.json")), true);
    assert.equal((await fetch(url, { method: "DELETE", headers: { ...headers, Origin: "https://evil.test" } })).status, 403);
    assert.equal((await fetch(a.base + "/api/sessions/unknown", { method: "DELETE", headers })).status, 404);
  } finally { await a.close(); }
});

test("schedule API creates, lists, edits, pauses and deletes recurring meetings", async () => {
  const a = await app();
  try {
    const headers = { "Content-Type": "application/json" };
    const input = { name: "Daily", weekdays: [1, 2, 4, 5], time: "10:00", timeZone: "Europe/Moscow",
      meetingUrl: "https://zoom.us/j/12345678901", recordingMode: "audio" };
    const response = await fetch(a.base + "/api/schedules", { method: "POST", headers, body: JSON.stringify(input) });
    assert.equal(response.status, 201);
    const created = await response.json();
    assert.equal(created.name, "Daily");
    assert.ok(created.nextRunAt);
    const list = await (await fetch(a.base + "/api/schedules")).json();
    assert.equal(list.schedules.length, 1);
    const url = a.base + "/api/schedules/" + created.id;
    const paused = await fetch(url, { method: "PUT", headers, body: JSON.stringify({ enabled: false, name: "Grooming" }) });
    assert.equal(paused.status, 200);
    assert.equal((await paused.json()).enabled, false);
    assert.equal((await fetch(url, { method: "PUT", headers, body: '{"time":"25:00"}' })).status, 400);
    assert.equal((await fetch(url, { method: "DELETE", headers })).status, 200);
    assert.equal((await (await fetch(a.base + "/api/schedules")).json()).schedules.length, 0);
    assert.equal((await fetch(url, { method: "PUT", headers, body: "{}" })).status, 404);
    assert.equal((await fetch(a.base + "/api/schedules", { method: "POST", headers, body: "null" })).status, 400);
    assert.equal((await fetch(a.base + "/api/schedules", { method: "POST", headers: { ...headers, Origin: "https://evil.test" }, body: JSON.stringify(input) })).status, 403);
  } finally { await a.close(); }
});

test("schedule API requires authentication when the app is protected", async () => {
  const a = await app("secret");
  try {
    assert.equal((await fetch(a.base + "/api/schedules")).status, 401);
    assert.equal((await fetch(a.base + "/api/schedules", { headers: {
      Authorization: "Basic " + Buffer.from("assistant:secret").toString("base64"),
    } })).status, 200);
  } finally { await a.close(); }
});

test("named folder recordings download and delete through UUID API routes after restart", async () => {
  const a = await app();
  let restored: Awaited<ReturnType<typeof app>> | undefined;
  try {
    const response = await fetch(a.base + "/api/sessions", { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        botName: "Notes", meetingName: "PIM Daily", meetingUrl: "https://zoom.us/j/12345678901",
      }) });
    assert.equal(response.status, 201);
    const session = await response.json();
    const dir = join(a.root, "recordings", "PIM_Daily_" + session.id);
    writeFileSync(join(dir, "audio.webm"), "audio");
    a.workers[0].emit("message", { type: "status", status: "recording" });
    a.workers[0].emit("message", { type: "done", files: [{ id: "audio", name: "audio.webm", status: "ready", kind: "audio", bytes: 5 }] });
    a.workers[0].emit("exit", 0, null);
    restored = await app(undefined, a.root);
    const result = await fetch(restored.base + "/api/sessions/" + session.id + "/files/audio");
    assert.equal(result.status, 200);
    assert.equal(await result.text(), "audio");
    assert.equal(restored.c.getSession(session.id)?.meetingName, "PIM Daily");
    const deletion = await fetch(restored.base + "/api/sessions/" + session.id, { method: "DELETE", headers: { "Content-Type": "application/json" } });
    assert.equal(deletion.status, 200);
    assert.equal(existsSync(dir), false);
    assert.equal(restored.c.list().length, 0);
  } finally { await restored?.close(); await a.close(); }
});

test("manual recordings from a reviewed schedule inherit automation and summary settings and keep their own project", async () => {
  const root = mkdtempSync(join(tmpdir(), "ea-preset-"));
  const meetingUrl = "https://zoom.us/j/12345678901";
  const summaryModel = { provider: "zai", model: "glm-5.3-flash", effort: "low" };
  writeFileSync(join(root, "schedules.json"), JSON.stringify([{
    id: "weekly", name: "Weekly", meetingUrl, botName: "Notes", recordingMode: "video",
    enabled: false, weekdays: [1], time: "09:00", timeZone: "UTC",
    summaryPrompt: "Weekly instructions\nKeep this formatting.", summaryModel,
    issueInsightsModel: { provider: "openai", model: "gpt-5", effort: "high" },
    automation: { enabled: true, steps: [{ id: "core:deepgram" }] },
  }]));
  let deepgramCalls = 0;
  const summaries: { host: string; model: string; effort: string; prompt: string }[] = [];
  const a = await app(undefined, root, undefined, async () => {
    deepgramCalls++;
    return Response.json({ results: { channels: [{ alternatives: [{ transcript: "Meeting notes." }] }] } });
  }, async (url, options) => {
    const body = JSON.parse(String(options?.body));
    summaries.push({ host: new URL(String(url)).host, model: body.model, effort: body.reasoning_effort,
      prompt: body.messages[0].content });
    return Response.json({ choices: [{ message: { content: "Summary." }, finish_reason: "stop" }] });
  });
  const request = (path: string, method = "GET", data?: object) => fetch(a.base + "/api/" + path, {
    method, headers: { "Content-Type": "application/json" }, body: data && JSON.stringify(data),
  });
  const start = (data: object) => request("sessions", "POST", { meetingUrl, botName: "One-off bot", ...data });
  function finish(id: string) {
    const worker = a.workers.at(-1);
    writeFileSync(join(a.c.getSessionDirectory(id), "audio.webm"), "audio");
    worker.emit("message", { type: "status", status: "recording" });
    worker.emit("message", { type: "done", files: [
      { id: "audio", name: "audio.webm", kind: "audio", status: "ready", bytes: 5, startedAtMs: 0 },
    ] });
    worker.emit("exit", 0);
  }
  try {
    assert.equal((await request("settings/deepgram", "PUT", { apiKey: "fixture-key" })).status, 200);
    assert.equal((await request("settings/ai", "PUT", {
      provider: "zai", model: "glm-5.3", effort: "max", apiKey: "fixture-zai", activate: false,
    })).status, 200);
    assert.equal((await start({ scheduleId: "weekly" })).status, 400);
    assert.equal((await start({ scheduleId: "weekly", scheduleRevision: "old-revision" })).status, 412);
    const { schedules: [rule] } = await (await request("schedules")).json();
    assert.ok(rule.revision);
    const selection = { scheduleId: rule.id, scheduleRevision: rule.revision };
    assert.equal((await start({ ...selection, meetingUrl: "https://zoom.us/j/12345678902" })).status, 412);
    assert.equal((await start({ ...selection, scheduleId: "removed" })).status, 412);
    assert.equal(a.workers.length, 0);

    const project = a.c.projects.create("One-off project");
    const response = await start({ ...selection, projectId: project.id, recordingMode: "audio",
      summaryPrompt: "Client draft", summaryModel: { provider: "openai" } });
    assert.equal(response.status, 201);
    const session = await response.json();
    assert.equal(session.scheduleId, rule.id);
    assert.equal(session.meetingName, rule.name);
    assert.equal(session.botName, "One-off bot");
    assert.equal(session.recordingMode, "audio");
    assert.equal(session.summaryPrompt, rule.summaryPrompt);
    assert.deepEqual(session.summaryModel, summaryModel);
    assert.deepEqual(session.issueInsightsModel, rule.issueInsightsModel);
    assert.equal(session.projectId, project.id);
    assert.equal(session.projectFromSchedule, false);
    const { schedules: [afterStart] } = await (await request("schedules")).json();
    assert.deepEqual(afterStart, rule);
    assert.equal(deepgramCalls, 0);
    assert.equal((await request("schedules/weekly", "PUT", { automation: { enabled: false, steps: [] } })).status, 200);

    finish(session.id);
    let detail;
    for (let i = 0; i < 100; i++) {
      detail = await (await request("sessions/" + session.id)).json();
      if (detail.automation?.status === "completed" || detail.automation?.status === "failed") break;
      await delay(10);
    }
    assert.equal(detail.automation?.status, "completed", detail.automation?.error);
    assert.equal(detail.automation.scheduleRevision, rule.revision);
    assert.deepEqual(detail.automation.completed, ["core:deepgram"]);
    assert.equal(deepgramCalls, 1);
    const summaryPath = "sessions/" + session.id + "/summary";
    const fromTemplate = await (await request(summaryPath)).json();
    assert.equal(fromTemplate.instructions.promptOrigin, "schedule");
    assert.equal(fromTemplate.instructions.prompt, rule.summaryPrompt);
    assert.deepEqual(fromTemplate.instructions.summaryModel, summaryModel);
    assert.equal((await request("sessions/" + session.id + "/project", "PUT", { projectId: null })).status, 200);

    assert.equal((await start(selection)).status, 412);
    const { schedules: [disabled] } = await (await request("schedules")).json();
    for (const data of [{ ...selection, scheduleRevision: disabled.revision }, {}]) {
      const response = await start(data);
      assert.equal(response.status, 201);
      const { id } = await response.json();
      finish(id);
      const detail = await (await request("sessions/" + id)).json();
      assert.equal(detail.automation, undefined);
      assert.equal(detail.scheduleId, "scheduleId" in data ? rule.id : undefined);
    }
    assert.equal(deepgramCalls, 1);
    assert.equal((await request("schedules/weekly", "DELETE", {})).status, 200);
    const fromSnapshot = await (await request(summaryPath)).json();
    assert.equal(fromSnapshot.instructions.promptOrigin, "recording");
    assert.equal(fromSnapshot.instructions.prompt, rule.summaryPrompt);
    assert.deepEqual(fromSnapshot.instructions.summaryModel, summaryModel);
    assert.equal((await request(summaryPath, "POST", { formVersion: fromSnapshot.formVersion })).status, 202);
    let result;
    for (let i = 0; i < 100; i++) {
      result = await (await request(summaryPath)).json();
      if (result.status !== "processing") break;
      await delay(10);
    }
    assert.equal(result.status, "completed", result.error);
    assert.equal(result.result.prompt, rule.summaryPrompt);
    assert.equal(result.result.provider, summaryModel.provider);
    assert.equal(result.result.model, summaryModel.model);
    assert.equal(result.result.effort, summaryModel.effort);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].host, "api.z.ai");
    assert.equal(summaries[0].model, summaryModel.model);
    assert.equal(summaries[0].effort, summaryModel.effort);
    assert.ok(summaries[0].prompt.includes(rule.summaryPrompt));
  } finally {
    await a.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('transcription API runs in background, protects uploads/deletion and supports seek ranges', async()=>{
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const a=await app(undefined,undefined,undefined,async()=>{
    await gate; return Response.json({results:{channels:[{alternatives:[{transcript:'Meeting notes'}]}],utterances:[{start:1,end:2,transcript:'Meeting notes'}]}});
  });
  try {
    const session=await a.c.startSession({meetingUrl:'https://zoom.us/j/12345678901',meetingName:'Daily',botName:'Notes'});
    const id=session.id, dir=a.c.getSessionDirectory(id), base=a.base+'/api/sessions/'+id;
    writeFileSync(join(dir,'audio.webm'),'0123456789');
    a.workers[0].emit('message',{type:'status',status:'recording'});
    a.workers[0].emit('message',{type:'done',files:[{id:'audio',name:'audio.webm',kind:'audio',status:'ready',bytes:10,startedAtMs:0}]});
    a.workers[0].emit('exit',0,null);
    const headers={'Content-Type':'application/json'};
    await fetch(a.base+'/api/settings/deepgram',{method:'PUT',headers,body:JSON.stringify({apiKey:'fixture-key'})});
    assert.equal((await fetch(base+'/transcription',{method:'POST',headers:{...headers,Origin:'https://evil.test'},body:'{}'})).status,403);
    const form = await (await fetch(base+'/transcription')).json();
    const start=await fetch(base+'/transcription',{method:'POST',headers,body:JSON.stringify({formVersion:form.destinations[0].formVersion})});
    assert.equal(start.status,202); assert.equal((await start.json()).status,'processing');
    assert.equal((await fetch(base+'/transcription',{method:'POST',headers,body:'{}'})).status,409);
    assert.equal((await fetch(base,{method:'DELETE',headers})).status,409);
    assert.equal((await (await fetch(a.base+'/api/sessions')).json()).sessions[0].transcription.status,'processing');
    release();
    let result;
    for(let i=0;i<100;i++) {
      result=await (await fetch(base+'/transcription')).json();
      if(result.status!=='processing')break;
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    assert.equal(result.status,'completed'); assert.equal(result.transcript.text,'Meeting notes');
    for(const [range,want,contentRange] of [['bytes=2-5','2345','bytes 2-5/10'],['bytes=7-','789','bytes 7-9/10'],['bytes=-3','789','bytes 7-9/10']]) {
      const audio=await fetch(base+'/files/audio?play=1',{headers:{Range:range}});
      assert.equal(audio.status,206); assert.equal(audio.headers.get('content-range'),contentRange);
      assert.match(audio.headers.get('content-disposition')! ,/^inline/);
      assert.equal(await audio.text(),want);
    }
    assert.equal((await fetch(base+'/files/audio',{headers:{Range:'bytes=99-'}})).status,416);
    assert.equal((await fetch(base,{method:'DELETE',headers})).status,200);
  } finally {release();await a.close();}
});

test('transcription endpoints require authentication',async()=>{
  const a=await app('secret');
  try {for(const method of ['GET','POST'])assert.equal((await fetch(a.base+'/api/sessions/test/transcription',{method,headers:{'Content-Type':'application/json'}})).status,401);}
  finally {await a.close();}
});

test("AI settings API preserves provider credentials, checks drafts and removes only selected keys", async () => {
  const checked: string[] = [];
  const transport: typeof fetch = async (_url, options) => {
    checked.push((options?.headers as Record<string,string>).Authorization);
    return Response.json({data:[{id:'fixture-model'}]});
  };
  const a=await app(undefined,undefined,undefined,undefined,transport);
  const send=(method: string, value: unknown, suffix='')=>fetch(a.base+'/api/settings/ai'+suffix,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
  try {
    assert.equal((await fetch(a.base+'/api/settings/ai')).status,200);
    assert.equal((await send('POST',{provider:'openai'},'/check')).status,400);
    const saved=await send('PUT',{provider:'openai',model:'gpt-4.1',effort:'default',apiKey:'saved-secret'});
    assert.equal(saved.status,200);
    assert.equal(JSON.stringify(await saved.json()).includes('saved-secret'),false);
    assert.equal((await (await send('POST',{provider:'openai',apiKey:'draft-secret'},'/check')).json()).valid,true);
    assert.equal((await (await send('POST',{provider:'openai'},'/check')).json()).valid,true);
    assert.deepEqual(checked,['Bearer draft-secret','Bearer saved-secret']);
    for(const invalid of [null,[],{provider:'other'},{provider:'openai',apiKey:42},{provider:'openai',apiKey:'bad\nkey'}])assert.equal((await send('POST',invalid,'/check')).status,400);
    assert.equal((await send('PUT',{provider:'zai',model:'glm-4.7',apiKey:'zai-secret'})).status,200);
    const removed=await (await send('DELETE',{provider:'openai'})).json();
    assert.equal(removed.providers.openai.configured,false);assert.equal(removed.providers.zai.configured,true);
    assert.equal((await send('PATCH',{})).status,405);
  } finally {await a.close();}
});
test("AI settings routes require authentication and reject cross-site changes", async () => {
 const a=await app('secret');
 try {
  for(const [method,suffix] of [['GET',''],['PUT',''],['DELETE',''],['POST','/check']]){
   const url=a.base+'/api/settings/ai'+suffix;
   assert.equal((await fetch(url,{method,headers:{'Content-Type':'application/json'}})).status,401);
   if(method!=='GET')assert.equal((await fetch(url,{method,headers:{'Content-Type':'application/json',Origin:'https://evil.test',Authorization:'Basic '+Buffer.from('assistant:secret').toString('base64')},body:'{}'})).status,403);
  }
 } finally {await a.close();}
});
test('AI settings browser script is served by the real HTTP application', async () => {
 const a=await app();
 try {
  const response=await fetch(a.base+'/ai-settings.js');
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type')||'',/javascript/);
  assert.match(await response.text(),/\/api\/settings\/ai/);
 }finally{await a.close();}
});
test('schedule API stores full-length Unicode summary prompts and validates updates', async () => {
 const a=await app();
 const headers={'Content-Type':'application/json'};
 const input={name:'Daily',meetingUrl:'https://zoom.us/j/12345678901',weekdays:[1],time:'10:00',timeZone:'Europe/Moscow',recordingMode:'audio',summaryPrompt:'я'.repeat(8000)};
 try {
  const response=await fetch(a.base+'/api/schedules',{method:'POST',headers,body:JSON.stringify(input)});
  assert.equal(response.status,201);const created=await response.json();assert.equal(created.summaryPrompt,input.summaryPrompt);
  const updated=await fetch(a.base+'/api/schedules/'+created.id,{method:'PUT',headers,body:JSON.stringify({summaryPrompt:'x'.repeat(8001)})});
  assert.equal(updated.status,400);
  assert.equal((await (await fetch(a.base+'/api/schedules')).json()).schedules[0].summaryPrompt,input.summaryPrompt);
  const defaults=await (await fetch(a.base+'/api/summary-instructions')).json();
  assert.equal(defaults.maxLength,8000);assert.match(defaults.defaultPrompt,/Action items/);
  const script=await fetch(a.base+'/schedule-summary.js');assert.equal(script.status,200);assert.match(script.headers.get('content-type')||'',/javascript/);
 } finally {await a.close();}
});

test('summary API runs explicit paid jobs, protects inputs, downloads Markdown and preserves result on reload', async () => {
 const root=mkdtempSync(join(tmpdir(),'summary-api-')),dir=join(root,'recordings','Daily_summary-id');mkdirSync(dir,{recursive:true});
 const transcript={audioFileId:'audio',audioFile:'audio.webm',language:'ru',diarize:false,model:'nova-3',createdAt:'2026-11-23T09:00:00Z',text:'Иван отправит отчёт.',segments:[]};
 writeFileSync(join(dir,'session.json'),JSON.stringify({id:'summary-id',meetingName:'Daily',botName:'Notes',status:'completed',createdAt:'2026-11-23T08:00:00Z',files:[]}));
 writeFileSync(join(dir,'transcription.json'),JSON.stringify({status:'completed',transcript}));
 let calls=0,release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);
 const a=await app(undefined,root,undefined,undefined,async()=>{calls++;await gate;return Response.json({choices:[{message:{content:'## Задачи\n- Иван отправит отчёт.'},finish_reason:'stop'}]});});
 const send=(path:string,method='GET',value:unknown={})=>fetch(a.base+path,{method,...(method!=='GET'?{headers:{'Content-Type':'application/json'},body:JSON.stringify(value)}:{})});
 const path='/api/sessions/summary-id/summary';
 try {
  assert.equal((await send('/api/settings/ai','PUT',{provider:'openai',model:'gpt-4.1',apiKey:'fixture-summary-secret'})).status,200);
  assert.equal((await (await send(path)).json()).status,'idle');assert.equal(calls,0);
  assert.equal((await send(path+'/download')).status,404);
  assert.equal((await send(path,'POST',null)).status,400);
  assert.equal((await send(path,'POST')).status,409);
  assert.equal((await send(path,'POST',{formVersion:(await (await send(path)).json()).formVersion})).status,202);
  assert.equal((await send(path,'POST')).status,409);
  assert.equal((await send('/api/sessions/summary-id/transcription','POST')).status,409);
  assert.equal((await send('/api/sessions/summary-id','DELETE')).status,409);
  const listing=await (await send('/api/sessions')).json();assert.equal(listing.sessions[0].summary.status,'processing');
  release();let state:any;
  for(let i=0;i<50;i++){state=await (await send(path)).json();if(state.status!=='processing')break;await new Promise(r=>setTimeout(r,5));}
  assert.equal(state.status,'completed');assert.equal(calls,1);assert.equal(JSON.stringify(state).includes('fixture-summary-secret'),false);
  const download=await send(path+'/download');assert.match(download.headers.get('content-type')!,/text\/markdown/);assert.match(download.headers.get('content-disposition')!,/attachment/);assert.match(await download.text(),/Иван отправит/);
  assert.equal((await send(path,'POST')).status,409);
  const restored=await app(undefined,root);try{assert.equal((await (await fetch(restored.base+path)).json()).result.text,state.result.text);}finally{await restored.close();}
  assert.equal((await send('/api/sessions/missing/summary')).status,404);
  assert.equal((await send(path,'PUT')).status,405);
  assert.equal((await send('/meeting-summary.js')).status,200);
 } finally {release();await a.close();}
});

test('a failed transcription replacement survives restart and protected cleanup as an explicit summary source', async t => {
  const root = mkdtempSync(join(tmpdir(), 'retained-transcript-'));
  const dir = join(root, 'recordings', 'fixture');
  mkdirSync(dir, { recursive: true });
  const audio = join(dir, 'audio.webm');
  writeFileSync(audio, 'fixture');
  writeFileSync(join(dir, 'session.json'), JSON.stringify({
    id: 'fixture', status: 'completed', meetingName: 'Daily', botName: 'Notes',
    createdAt: '2021-01-01T10:00:00Z', endedAt: '2021-01-01T10:05:00Z',
    files: [{ id: 'audio', kind: 'audio', name: 'audio.webm', status: 'ready', bytes: 7, startedAtMs: 0 }],
  }));
  let attempts = 0;
  let release!: () => void;
  const replacement = new Promise<void>(resolve => { release = resolve; });
  const prompts: string[] = [];
  const start = () => app(undefined, root, undefined, async () => {
    if (++attempts > 1) {
      await replacement;
      return new Response(null, { status: 503 });
    }
    return Response.json({ results: { channels: [{ alternatives: [{ transcript: 'Release on Friday.' }] }] } });
  }, async (_, options) => {
    prompts.push(JSON.parse(String(options?.body)).messages[1].content);
    return Response.json({ choices: [{ message: { content: 'Summary ' + prompts.length }, finish_reason: 'stop' }] });
  });
  let server = await start();
  t.after(async () => { await server.close(); rmSync(root, { recursive: true, force: true }); });
  const request = async (path: string, method = 'GET', body?: object, expected = 200) => {
    const response = await fetch(server.base + '/api/' + path, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const value = await response.json();
    assert.equal(response.status, expected, path + ' ' + (value.error ?? ''));
    return value;
  };
  const finish = async (path: string, status: string) => {
    for (let i = 0; i < 100; i++) {
      const state = await request(path);
      if (state.status !== 'processing') {
        assert.equal(state.status, status);
        return state;
      }
      await delay(10);
    }
    assert.fail('Timed out waiting for ' + path);
  };
  const stt = 'sessions/fixture/transcription', summary = 'sessions/fixture/summary';
  await request('settings/deepgram', 'PUT', { apiKey: 'fixture-key' });
  await request('settings/ai', 'PUT', { provider: 'openai', model: 'gpt-4.1', apiKey: 'fixture-key' });
  await request(stt, 'POST', { formVersion: (await request(stt)).destinations[0].formVersion }, 202);
  const first = await finish(stt, 'completed');
  await request(summary, 'POST', { formVersion: (await request(summary)).formVersion }, 202);
  const original = await finish(summary, 'completed');
  const rule = { days: 1, types: ['audio'], protectAudio: true };
  await request('settings/deepgram', 'PUT', { language: 'en' });
  await request(stt, 'POST', { formVersion: (await request(stt)).destinations[0].formVersion }, 202);
  try {
    assert.equal((await request(stt)).status, 'processing');
    assert.equal((await request(summary)).stale, false);
    await request(summary, 'POST', { regenerate: true, previousTranscriptHash: original.result.transcriptHash }, 409);
    assert.equal((await request('settings/storage/preview', 'POST', rule)).busyMeetings, 1);
  } finally { release(); }
  const failed = await finish(stt, 'failed');
  assert.deepEqual(failed.transcript, first.transcript);
  const saved = readFileSync(join(dir, 'transcription.json'));
  await server.close();
  server = await start();
  const preview = await request('settings/storage/preview', 'POST', rule);
  assert.equal(preview.files, 1);
  const cleanup = await request('settings/storage/cleanup', 'POST', { token: preview.token });
  assert.equal(cleanup.deletedFiles, 1);
  assert.equal(existsSync(audio), false);
  const restored = await request(stt);
  assert.equal(restored.status, 'failed');
  assert.equal(restored.error, failed.error);
  assert.deepEqual(restored.transcript, first.transcript);
  assert.equal((await request(summary)).stale, false);
  const listed = (await request('sessions')).sessions[0];
  assert.equal(listed.summary.stale, false);
  assert.deepEqual(listed.transcription, { status: 'failed', hasPreviousTranscript: true });
  assert.equal(restored.previousTranscriptHash, original.result.transcriptHash);
  await request(summary, 'POST', { regenerate: true }, 409);
  await request(summary, 'POST', { previousTranscriptHash: restored.previousTranscriptHash }, 409);
  await request(summary, 'POST', { regenerate: true, previousTranscriptHash: true }, 400);
  await request(summary, 'POST', { regenerate: true, previousTranscriptHash: '0'.repeat(64) }, 409);
  assert.equal(prompts.length, 1);
  await request(summary, 'POST', { regenerate: true, formVersion: (await request(summary)).formVersion, previousTranscriptHash: restored.previousTranscriptHash }, 202);
  const regenerated = await finish(summary, 'completed');
  assert.equal(regenerated.stale, false);
  assert.equal(regenerated.result.transcriptHash, original.result.transcriptHash);
  assert.equal(regenerated.result.text, 'Summary 2');
  assert.match(prompts[0], /Release on Friday/);
  assert.deepEqual(prompts, [prompts[0], prompts[0]]);
  assert.equal(attempts, 2);
  assert.deepEqual(readFileSync(join(dir, 'transcription.json')), saved);
});

test('a saved OpenAI-compatible profile can generate a meeting summary after restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'summary-compatible-'));
  const dir = join(root, 'recordings', 'compatible-id');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.json'), JSON.stringify({ id: 'compatible-id', status: 'completed', meetingName: 'Daily', botName: 'Notes', createdAt: '2026-11-23T08:00:00Z', files: [] }));
  writeFileSync(join(dir, 'transcription.json'), JSON.stringify({ status: 'completed', transcript: {
    audioFileId: 'audio', audioFile: 'audio.webm', language: 'ru', diarize: false, model: 'nova-3',
    createdAt: '2026-11-23T09:00:00Z', text: 'Иван отправит отчёт.', segments: [],
  } }));
  const calls: { url: string; key: string | null; model: string }[] = [];
  const transport: typeof fetch = async (url, options) => {
    const body = JSON.parse(String(options?.body));
    calls.push({ url: String(url), key: new Headers(options?.headers).get('Authorization'), model: body.model });
    assert.equal(options?.redirect, 'error');
    assert.equal(body.stream, false);
    assert.equal(body.max_tokens, 4096);
    assert.equal(body.max_completion_tokens, undefined);
    assert.match(body.messages[1].content, /Иван отправит отчёт/);
    return Response.json({
      choices: [{ message: { content: '## Задачи\n- Иван отправит отчёт.', reasoning_content: 'Never save private reasoning' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 30 },
    });
  };
  const modelsPath = '/api/settings/ai/compatible-models';
  const setup = await app(undefined, root, undefined, undefined, transport);
  let setupClosed = false;
  const request = (base: string, path: string, method = 'GET', data: object = {}) => fetch(base + path, {
    method, ...(method === 'GET' ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  });
  try {
    const first = await (await request(setup.base, modelsPath, 'POST', { name: 'Office Gemma', baseUrl: 'https://gateway.test/ai/v1', model: 'detmir-gpt', apiKey: 'fixture-summary-key' })).json();
    const second = await (await request(setup.base, modelsPath, 'POST', { name: 'Local Gemma', baseUrl: 'http://ollama:11434/v1', model: 'gemma4:12b' })).json();
    const settings = await (await request(setup.base, '/api/settings/ai')).json();
    assert.equal(settings.provider, 'zai');
    assert.deepEqual(settings.providers[first.id], { name: 'Office Gemma', model: 'detmir-gpt', effort: 'default', configured: true });
    assert.equal(settings.providers[second.id].configured, true);
    assert.ok(!JSON.stringify(settings).includes('fixture-summary-key'));
    assert.equal((await request(setup.base, '/api/settings/ai/provider', 'PUT', { provider: first.id })).status, 200);
    assert.equal((await request(setup.base, modelsPath + '/' + first.id, 'DELETE')).status, 409);
    assert.equal(calls.length, 0);

    await setup.close();
    setupClosed = true;
    const restored = await app(undefined, root, undefined, undefined, transport);
    try {
      const path = '/api/sessions/compatible-id/summary';
      assert.equal((await (await request(restored.base, '/api/settings/ai')).json()).provider, first.id);
      async function generate(provider: string, regenerate = false) {
        assert.equal((await request(restored.base, path, 'POST', { regenerate, formVersion: (await (await request(restored.base, path)).json()).formVersion })).status, 202);
        for (let attempt = 0; attempt < 50; attempt++) {
          const state = await (await request(restored.base, path)).json();
          if (state.status !== 'processing') {
            assert.equal(state.status, 'completed', state.error);
            assert.equal(state.result.provider, provider);
            assert.match(state.result.text, /Иван отправит отчёт/);
            assert.doesNotMatch(JSON.stringify(state), /fixture-summary-key|Never save private reasoning/);
            return state.result;
          }
          await delay(10);
        }
        assert.fail('Timed out waiting for the summary');
      }
      assert.equal((await generate(first.id)).providerName, 'Office Gemma');
      assert.equal((await request(restored.base, '/api/settings/ai/provider', 'PUT', { provider: second.id })).status, 200);
      assert.equal((await request(restored.base, modelsPath + '/' + first.id, 'DELETE')).status, 204);
      assert.equal((await (await request(restored.base, path)).json()).result.providerName, 'Office Gemma');
      await generate(second.id, true);
      assert.deepEqual(calls, [
        { url: 'https://gateway.test/ai/v1/chat/completions', key: 'Bearer fixture-summary-key', model: 'detmir-gpt' },
        { url: 'http://ollama:11434/v1/chat/completions', key: null, model: 'gemma4:12b' },
      ]);
    } finally { await restored.close(); }
    const restarted = await app('password', root);
    try {
      const url = restarted.base + '/api/settings/llm-statistic';
      assert.equal((await fetch(url)).status, 401);
      const response = await fetch(url, { headers: { Authorization: 'Basic ' + Buffer.from('assistant:password').toString('base64') } });
      assert.equal(response.status, 200);
      const stats = await response.json();
      assert.deepEqual(stats.models.map(({ name, model, inputTokens, outputTokens }: any) => [name, model, inputTokens, outputTokens]), [
        ['Local Gemma', 'gemma4:12b', 120, 30],
        ['Office Gemma', 'detmir-gpt', 120, 30],
      ]);
      assert.doesNotMatch(JSON.stringify(stats), /fixture-summary-key|gateway\.test|Иван/);
    } finally { await restarted.close(); }
  } finally {
    if (!setupClosed) await setup.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('AI provider selection is independent of editing either provider configuration',async()=>{
 const a=await app();const send=(path:string,value:unknown)=>fetch(a.base+path,{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
 try{
  await send('/api/settings/ai',{provider:'zai',model:'glm-4.7',apiKey:'z-secret'});
  const saved=await (await send('/api/settings/ai',{provider:'openai',model:'gpt-5',effort:'high',apiKey:'o-secret',activate:false})).json();
  assert.equal(saved.provider,'zai');assert.equal(saved.providers.openai.configured,true);assert.equal(saved.providers.zai.configured,true);
  const response=await send('/api/settings/ai/provider',{provider:'openai'});assert.equal(response.status,200);
  const selected=await response.json();assert.equal(selected.provider,'openai');assert.deepEqual(selected.providers,saved.providers);
  for(const value of [null,[],{provider:'invalid'}])assert.equal((await send('/api/settings/ai/provider',value)).status,400);
  assert.equal(JSON.stringify(selected).includes('secret'),false);
 }finally{await a.close();}
});

test('profile removal identifies schedules that depend on the saved image model', async t => {
  const root = mkdtempSync(join(tmpdir(), 'image-profile-dependency-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = new CompatibleModelSettings(root).save(undefined, {
    name: 'Image profile', model: 'vision', baseUrl: 'https://fixture.test/v1',
  });
  const dir = join(root, 'plugins', 'ai-screen-analysis');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'model-settings.json'), JSON.stringify({ id: profile.id, model: 'vision' }));
  writeFileSync(join(root, 'schedules.json'), JSON.stringify([{
    id: 'screen-weekly', name: 'Weekly screen review', meetingUrl: 'https://zoom.us/j/12345678901',
    weekdays: [1], time: '10:00', timeZone: 'Europe/Moscow', recordingMode: 'screenshots', enabled: false,
    automation: { enabled: true, steps: [{ id: 'ai-screen-analysis:analyze', choice: 'jira-issue-keys' }] },
  }]));
  const a = await app(undefined, root);
  t.after(() => a.close());
  const response = await fetch(a.base + '/api/settings/ai/compatible-models/' + profile.id, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /Weekly screen review .*screen-weekly/);
  assert.equal(new CompatibleModelSettings(root).list().models.length, 1);
});

test('summary API resolves linked schedule instructions and model overrides for each generation',async()=>{
 const root=mkdtempSync(join(tmpdir(),'summary-current-prompt-')),dir=join(root,'recordings','Daily_linked-id');mkdirSync(dir,{recursive:true});
 writeFileSync(join(dir,'session.json'),JSON.stringify({id:'linked-id',meetingName:'Daily',botName:'Notes',status:'completed',createdAt:'2026-11-23T08:00:00Z',files:[]}));
 writeFileSync(join(dir,'transcription.json'),JSON.stringify({status:'completed',transcript:{audioFileId:'audio',audioFile:'audio.webm',language:'ru',diarize:false,model:'nova-3',createdAt:'2026-11-23T09:00:00Z',text:'A decision.',segments:[]}}));
 writeFileSync(join(root,'schedules.json'),JSON.stringify([{id:'daily-rule',name:'Daily',meetingUrl:'https://zoom.us/j/12345678901',weekdays:[1],time:'10:00',timeZone:'Europe/Moscow',recordingMode:'audio',enabled:false,summaryPrompt:'Only thematic bullets, no names.',lastRun:{status:'started',sessionId:'linked-id',scheduledAt:'2026-11-23T08:00:00Z'}}]));
 const calls: { host: string; model: string; system: string; effort?: string }[] = [];
 const a=await app(undefined,root,undefined,undefined,async(url,options)=>{
  const { model, messages, reasoning_effort } = JSON.parse(String(options?.body));
  calls.push({ host: new URL(String(url)).hostname, model, system: messages[0].content, effort: reasoning_effort });
  return Response.json({choices:[{message:{content:'## Основные итоги\n- A decision.'},finish_reason:'stop'}]});
 });
 const send=(path:string,method='GET',value:unknown={})=>fetch(a.base+path,{method,...(method!=='GET'?{headers:{'Content-Type':'application/json'},body:JSON.stringify(value)}:{})});
 const path='/api/sessions/linked-id/summary';
 const rule='/api/schedules/daily-rule';
 const configuration='/api/settings/ai';
 const profiles=configuration+'/compatible-models';
 async function generate(regenerate: boolean, selection?: object) {
  const preview = selection ? await send(path+'/preview','POST',selection) : await send(path);
  const response = await send(path,'POST',{regenerate,selection,formVersion:(await preview.json()).formVersion});
  assert.equal(response.status,202);
  for(let i=0;i<50;i++){
   const state=await(await send(path)).json();
   if(state.status!=='processing'){
    assert.equal(state.status,'completed',state.error);
    return state;
   }
   await delay(10);
  }
  assert.fail('Timed out waiting for the summary');
 }
 try{
  await send(configuration,'PUT',{provider:'openai',model:'gpt-4.1',apiKey:'fixture-secret'});
  await send(configuration,'PUT',{provider:'zai',model:'glm-5.3',effort:'max',apiKey:'fixture-zai',activate:false});
  const idle=await(await send(path)).json();assert.equal(idle.instructions.prompt,'Only thematic bullets, no names.');assert.equal(idle.instructions.promptOrigin,'schedule');
  assert.equal(a.c.getSession('linked-id')?.scheduleId,'daily-rule');
  const first=await generate(false);
  assert.equal(first.result.prompt,'Only thematic bullets, no names.');
  assert.equal(first.result.model,'gpt-4.1');
  assert.match(calls[0].system,/Only thematic bullets/);
  const glmEfforts=await send('/api/schedules/summary-model-efforts?provider=zai&model=glm-5.3-flash');
  assert.deepEqual(await glmEfforts.json(), { efforts: ['default','low','high','max'] });
  const summaryModel={provider:'zai',model:'glm-5.3-flash',effort:'low'};
  assert.equal((await send(rule,'PUT',{summaryPrompt:'NEW FORMAT ONLY',summaryModel})).status,200);
  const changed=await(await send(path)).json();assert.equal(changed.instructionsChanged,true);assert.equal(changed.stale,true);assert.equal(changed.result.prompt,first.result.prompt);
  assert.equal(changed.instructions.summaryModel,undefined);
  assert.equal(changed.destination.model,'gpt-4.1');
  const preview = await (await send(path+'/preview','POST',summaryModel)).json();
  assert.equal((await send(path,'POST',{regenerate:true,formVersion:preview.formVersion})).status,409);
  assert.equal((await send(path,'POST',{regenerate:true,selection:{...summaryModel,effort:'high'},formVersion:preview.formVersion})).status,409);
  assert.equal(changed.result.model,'gpt-4.1');
  const updated=await generate(true,summaryModel);
  assert.equal(updated.result.prompt,'NEW FORMAT ONLY');assert.equal(updated.stale,false);assert.match(calls[1].system,/NEW FORMAT ONLY/);
  assert.equal(updated.result.model,'glm-5.3-flash');
  assert.equal(updated.result.effort,'low');
  assert.equal(calls[1].effort,'low');
  assert.equal((await send(rule,'PUT',{summaryModel:{...summaryModel,effort:'medium'}})).status,400);
  assert.equal((await send(rule,'PUT',{summaryModel:{provider:'zai'}})).status,400);
  assert.equal((await send(rule,'PUT',{summaryModel:{provider:'missing',model:'lookalike'}})).status,400);
  const profile=await (await send(profiles,'POST',{name:'Local Gemma',baseUrl:'https://gateway.test/v1',model:'gemma4:12b'})).json();
  assert.equal((await send(rule,'PUT',{summaryModel:{provider:profile.id,model:'other'}})).status,400);
  assert.equal((await send(rule,'PUT',{summaryModel:{provider:profile.id,effort:'high'}})).status,400);
  assert.equal((await send(rule,'PUT',{summaryModel:{provider:profile.id}})).status,200);
  const pinned=(await (await send('/api/schedules')).json()).schedules[0].summaryModel;
  assert.equal((await generate(true,pinned)).result.providerName,'Local Gemma');
  assert.equal((await (await send(path)).json()).destination.model,'gpt-4.1');
  await send(profiles+'/'+profile.id,'PUT',{name:'Renamed',baseUrl:'https://changed.test/v1',model:'gemma4:12b'});
  assert.match((await (await send(path+'/preview','POST',pinned)).json()).formError,/server changed/);
  const automation={enabled:true,steps:[{id:'core:summary'}]};
  assert.equal((await send(rule,'PUT',{automation})).status,200);
  const oldMeeting=await (await send('/api/sessions/linked-id')).json();
  assert.equal(oldMeeting.automationStepIds,undefined);
  assert.equal(oldMeeting.automation,undefined);
  const deletion=await send(profiles+'/'+profile.id,'DELETE');
  assert.equal(deletion.status,409);
  assert.match((await deletion.json()).error,/Daily .*daily-rule/);
  // A missing profile in restored storage must still fail closed.
  new CompatibleModelSettings(root).remove(profile.id);
  assert.equal((await send(path,'POST',{regenerate:true})).status,409);
  assert.equal((await (await send(path)).json()).result.model,'gemma4:12b');
  assert.equal((await send(rule,'PUT',{summaryModel:null})).status,200);
  assert.equal((await generate(true)).result.model,'gpt-4.1');
  assert.equal((await (await send(configuration)).json()).provider,'openai');
  assert.deepEqual(calls.map(({host,model})=>[host,model]),[
   ['api.openai.com','gpt-4.1'],['api.z.ai','glm-5.3-flash'],['gateway.test','gemma4:12b'],['api.openai.com','gpt-4.1'],
  ]);
 }finally{await a.close();rmSync(root,{recursive:true,force:true});}
});

test("startup isolates damaged snapshots and rejects linked recording paths", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "meeting-discovery-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const recordings = join(root, "recordings");
  const external = join(root, "outside");
  mkdirSync(external);
  mkdirSync(recordings);
  const media = {id: "audio", name: "audio.webm", status: "ready", kind: "audio", bytes: 7};
  const snapshot = (id: string) => JSON.stringify({id, createdAt: "2026", status: "completed", files: [media]});
  const ids = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
  const named = "Daily_" + ids[1];
  const broken = '{"private":"https://zoom.us/j/123456789?pwd=fixture"';
  const invalid = JSON.stringify({id: "invalid", status: "queued", files: []});
  for (const [folder, data] of [[ids[0], snapshot(ids[0])], [named, snapshot(ids[1])], ["broken", broken], ["invalid", invalid]]) {
    mkdirSync(join(recordings, folder));
    writeFileSync(join(recordings, folder, "session.json"), data);
  }
  const outsideSnapshot = snapshot("outside").replace("completed", "recording");
  writeFileSync(join(external, "session.json"), outsideSnapshot);
  writeFileSync(join(external, "audio.webm"), "private");
  symlinkSync(external, join(recordings, "linked-directory"));
  mkdirSync(join(recordings, "linked-file"));
  symlinkSync(join(external, "session.json"), join(recordings, "linked-file", "session.json"));
  const warnings = t.mock.method(console, "warn", () => {});
  const a = await app(undefined, root);
  t.after(a.close);
  const response = await fetch(a.base + "/api/sessions");
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).sessions.map((s: {id: string}) => s.id).sort(), ids);
  assert.equal(readFileSync(join(recordings, "broken/session.json"), "utf8"), broken);
  assert.equal(readFileSync(join(recordings, "invalid/session.json"), "utf8"), invalid);
  const messages = warnings.mock.calls.map(c => c.arguments.join(" ")).join("\n");
  assert.match(messages, /invalid JSON in session\.json/);
  assert.match(messages, /invalid fields in session\.json/);
  assert.doesNotMatch(messages, /zoom|private|pwd|fixture/i);
  for (const suffix of ["", "/files/audio"])
    assert.equal((await fetch(a.base + "/api/sessions/outside" + suffix)).status, 404);
  renameSync(join(recordings, named), join(root, "original"));
  symlinkSync(external, join(recordings, named));
  for (const suffix of ["/files/audio", "/transcription", "/summary"])
    assert.equal((await fetch(a.base + "/api/sessions/" + ids[1] + suffix)).status, 404);
  assert.throws(() => a.c.associateSchedule(ids[1], "schedule"));
  assert.deepEqual(readdirSync(external).sort(), ["audio.webm", "session.json"]);
  assert.equal(readFileSync(join(external, "session.json"), "utf8"), outsideSnapshot);
  assert.equal(readFileSync(join(external, "audio.webm"), "utf8"), "private");
});

test("project assignments preserve omitted fields, validate IDs and filter history before pagination", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "projects-api-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  for (let day = 1; day <= 12; day++) {
    const id = "recording-" + day;
    const dir = join(root, "recordings", id);
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, "session.json"), JSON.stringify({
      id, meetingName: "Обзор", botName: "Notes", status: "completed", files: [],
      createdAt: new Date(Date.UTC(2026, 0, day)).toISOString(),
      ...(day < 4 ? {scheduleId: "weekly"} : {}),
    }));
  }
  writeFileSync(join(root, "schedules.json"), JSON.stringify([{
    id: "weekly", name: "Обзор", meetingUrl: "https://zoom.us/j/12345678901",
    weekdays: [2], time: "10:00", timeZone: "UTC", recordingMode: "audio", enabled: false,
    lastRun: {status: "started", sessionId: "recording-12", scheduledAt: "2026-01-12T00:00:00Z"},
  }]));
  const a = await app(undefined, root);
  t.after(a.close);
  const send = (path: string, method: string, value: unknown) => fetch(a.base + path, {
    method, headers: {"Content-Type": "application/json"}, body: JSON.stringify(value),
  });
  const project = await (await send("/api/projects", "POST", {name: "Разработка"})).json();
  assert.ok(project.id);
  for (const projectId of ["missing-project", {}, false]) {
    assert.equal((await send("/api/schedules/weekly", "PUT", {projectId})).ok, false);
    assert.equal((await send("/api/sessions/recording-12/project", "PUT", {projectId})).ok, false);
    assert.equal((await send("/api/sessions", "POST", {meetingUrl: "https://zoom.us/j/12345678901", botName: "Assistant", projectId})).ok, false);
  }
  assert.equal(a.workers.length, 0);
  assert.equal((await send("/api/schedules/weekly", "PUT", {projectId: project.id})).ok, true);
  assert.equal((await send("/api/schedules/weekly", "PUT", {name: "Новое название"})).ok, true);
  assert.equal((await send("/api/sessions/recording-1/project", "PUT", {projectId: null})).status, 409);
  const legacy = await (await fetch(a.base + "/api/sessions/recording-12")).json();
  assert.equal(legacy.projectId, null);
  assert.equal(legacy.projectFromSchedule, false);
  assert.equal((await send("/api/sessions/recording-12/project", "PUT", {projectId: project.id})).ok, true);
  assert.equal((await send("/api/sessions/recording-12/project", "PUT", {projectId: null})).ok, true);
  const secondPage = await (await fetch(a.base + "/api/projects/" + project.id + "?page=2&limit=2")).json();
  assert.equal(secondPage.total, 3);
  assert.deepEqual(secondPage.sessions.map((s: {id: string}) => s.id), ["recording-1"]);
  const clear = await send("/api/schedules/weekly", "PUT", {projectId: null});
  assert.equal(clear.ok, true);
  assert.equal((await (await fetch(a.base + "/api/projects/" + project.id)).json()).total, 0);
  const started = await send("/api/sessions", "POST", {
    meetingUrl: "https://zoom.us/j/12345678901", botName: "Assistant", projectId: project.id,
  });
  assert.equal(started.status, 201);
  const session = await started.json();
  const detail = await (await fetch(a.base + "/api/sessions/" + session.id)).json();
  assert.equal(detail.projectId, project.id);
  assert.equal(detail.projectFromSchedule, false);
});

test("a missing project catalog starts empty and can be created on demand", async t => {
  const root = mkdtempSync(join(tmpdir(), "projects-empty-"));
  const a = await app(undefined, root);
  t.after(async () => { await a.close(); rmSync(root, {recursive: true, force: true}); });
  const file = join(root, "projects.json");
  assert.deepEqual(await (await fetch(a.base + "/api/projects")).json(), {projects: []});
  assert.equal(existsSync(file), false);
  const created = await fetch(a.base + "/api/projects", {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({name: "New project"}),
  });
  assert.equal(created.status, 201);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).projects, [await created.json()]);
});

for (const [label, damaged] of [["truncated JSON", '{"projects":'], ["invalid structure", '{"projects":[],"deletedScheduleProjects":[]}']]) {
  test(`an unavailable project catalog (${label}) preserves meetings and survives recovery`, async t => {
    const root = mkdtempSync(join(tmpdir(), "projects-unavailable-"));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const file = join(root, "projects.json");
    const project = {id: "saved-project", name: "Saved project"};
    const date = "2026-01-01T10:00:00Z";
    for (const [id, assignment] of [
      ["manual", {projectId: project.id}], ["scheduled", {scheduleId: "weekly"}],
      ["archived", {scheduleId: "removed"}],
    ] as const) {
      const dir = join(root, "recordings", id);
      mkdirSync(dir, {recursive: true});
      writeFileSync(join(dir, "session.json"), JSON.stringify({
        id, ...assignment, meetingName: id, botName: "Fixture", status: "completed", createdAt: date, files: [],
      }));
    }
    const schedulesFile = join(root, "schedules.json");
    const schedule = {
      name: "Weekly", meetingUrl: "https://zoom.us/j/12345678901",
      weekdays: [2], time: "10:00", timeZone: "UTC", recordingMode: "audio", enabled: false,
    };
    writeFileSync(schedulesFile, JSON.stringify([
      {...schedule, id: "weekly", projectId: project.id},
      {...schedule, id: "omitted-project"},
      {...schedule, id: "null-project", projectId: null},
    ]));
    const damagedBytes = Buffer.from(damaged);
    writeFileSync(file, damagedBytes);
    const a = await app(undefined, root);
    const request = (path: string, method = "GET", data?: object) => fetch(a.base + path, {
      method, ...(data ? {headers: {"Content-Type": "application/json"}, body: JSON.stringify(data)} : {}),
    });
    try {
      assert.deepEqual(await (await request("/health")).json(), {status: "ok"});
      const meetings = await request("/api/sessions");
      assert.equal(meetings.status, 200);
      assert.equal((await meetings.json()).sessions.length, 3);
      for (const id of ["manual", "scheduled"]) {
        const detail = await request("/api/sessions/" + id);
        assert.equal(detail.status, 200);
        assert.equal((await detail.json()).projectId, project.id);
      }
      const archived = await request("/api/sessions/archived");
      assert.equal(archived.status, 200);
      assert.equal(Object.hasOwn(await archived.json(), "projectId"), false);
      assert.equal((await request("/api/settings", "PUT", {botName: "Updated bot", recordingMode: "audio"})).status, 200);
      assert.equal((await (await request("/api/settings")).json()).botName, "Updated bot");
      assert.equal((await request("/api/schedules")).status, 200);
      const edited = await request("/api/schedules/weekly", "PUT", {name: "Updated schedule"});
      assert.equal(edited.status, 200);
      assert.equal((await edited.json()).projectId, project.id);
      const sameProject = await request("/api/schedules/weekly", "PUT", {name: "Updated again", projectId: project.id});
      assert.equal(sameProject.status, 200);
      assert.equal((await sameProject.json()).projectId, project.id);

      const beforeDelete = (await (await request("/api/schedules")).json()).schedules;
      assert.equal(Object.hasOwn(beforeDelete[1], "projectId"), false);
      assert.equal(beforeDelete[2].projectId, null);
      const scheduleBytes = readFileSync(schedulesFile);
      const unavailable = [
        await request("/api/projects"),
        await request("/api/projects", "POST", {name: "New project"}),
        await request("/api/projects/saved-project", "PUT", {name: "Renamed"}),
        await request("/api/projects/saved-project"),
        await request("/api/projects/saved-project/overview/history"),
        await request("/api/sessions/manual/project", "PUT", {projectId: null}),
        await request("/api/schedules/weekly", "PUT", {projectId: null}),
        await request("/api/schedules/weekly", "DELETE", {}),
      ];
      for (const response of unavailable) {
        assert.equal(response.status, 409);
        assert.match((await response.json()).error, /restore projects\.json/i);
      }
      assert.deepEqual((await (await request("/api/schedules")).json()).schedules, beforeDelete);
      assert.deepEqual(readFileSync(schedulesFile), scheduleBytes);
      const scheduled = await (await request("/api/sessions/scheduled")).json();
      assert.equal(scheduled.projectId, project.id);
      assert.equal(scheduled.projectFromSchedule, true);

      for (const id of ["omitted-project", "null-project"]) {
        const deleted = await request("/api/schedules/" + id, "DELETE", {});
        assert.equal(deleted.status, 200, id);
        assert.deepEqual(await deleted.json(), {status: "deleted"});
      }
      assert.deepEqual((await (await request("/api/schedules")).json()).schedules, [beforeDelete[0]]);
      assert.equal((await (await request("/api/sessions/manual")).json()).projectId, project.id);
      const started = await request("/api/sessions", "POST", {
        meetingUrl: "https://zoom.us/j/12345678901", botName: "Fixture",
      });
      assert.equal(started.status, 201);
      assert.equal(a.workers.length, 1);
      assert.deepEqual(readFileSync(file), damagedBytes);
    } finally { await a.close(); }

    const valid = JSON.stringify({projects: [project], deletedScheduleProjects: {removed: project.id}});
    writeFileSync(file, valid);
    const restarted = await app(undefined, root);
    try {
      assert.deepEqual(await (await fetch(restarted.base + "/api/projects")).json(), {projects: [project]});
      assert.equal((await (await fetch(restarted.base + "/api/sessions/archived")).json()).projectId, project.id);
      assert.equal(readFileSync(file, "utf8"), valid);
    } finally { await restarted.close(); }
  });
}

test("schedule deletion preserves the assignment on an archive write failure and archives it on retry", async t => {
  const root = mkdtempSync(join(tmpdir(), "schedule-project-archive-"));
  const projectsFile = join(root, "projects.json");
  const schedulesFile = join(root, "schedules.json");
  const recordingDir = join(root, "recordings", "scheduled-meeting");
  const project = {id: "saved-project", name: "Saved project"};
  mkdirSync(recordingDir, {recursive: true});
  writeFileSync(join(recordingDir, "session.json"), JSON.stringify({
    id: "scheduled-meeting", scheduleId: "weekly", meetingName: "Weekly", botName: "Fixture",
    status: "completed", createdAt: "2026-01-01T10:00:00Z", files: [],
  }));
  writeFileSync(projectsFile, JSON.stringify({projects: [project], deletedScheduleProjects: {}}));
  writeFileSync(schedulesFile, JSON.stringify([{
    id: "weekly", projectId: project.id, name: "Weekly", meetingUrl: "https://zoom.us/j/12345678901",
    weekdays: [2], time: "10:00", timeZone: "UTC", recordingMode: "audio", enabled: false,
  }]));
  const a = await app(undefined, root);
  t.after(async () => { await a.close(); rmSync(root, {recursive: true, force: true}); });
  const list = async () => (await (await fetch(a.base + "/api/schedules")).json()).schedules;
  const meeting = async () => (await fetch(a.base + "/api/sessions/scheduled-meeting")).json();
  const remove = () => fetch(a.base + "/api/schedules/weekly", {
    method: "DELETE", headers: {"Content-Type": "application/json"}, body: "{}",
  });
  const before = await list();
  const scheduleBytes = readFileSync(schedulesFile);

  // The catalog loaded successfully. A directory at its path now blocks atomic replacement.
  const backup = projectsFile + ".backup";
  renameSync(projectsFile, backup);
  mkdirSync(projectsFile);
  const blocked = await remove();
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).error, /project assignment.*projects\.json/i);
  assert.deepEqual(await list(), before);
  assert.deepEqual(readFileSync(schedulesFile), scheduleBytes);
  const liveAssignment = await meeting();
  assert.equal(liveAssignment.projectId, project.id);
  assert.equal(liveAssignment.projectFromSchedule, true);

  renameSync(projectsFile, projectsFile + ".blocked");
  renameSync(backup, projectsFile);
  const deleted = await remove();
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), {status: "deleted"});
  assert.deepEqual(await list(), []);
  assert.deepEqual(JSON.parse(readFileSync(projectsFile, "utf8")).deletedScheduleProjects, {weekly: project.id});
  const result = await fetch(a.base + "/api/projects/" + project.id);
  assert.equal(result.status, 200);
  const history = await result.json();
  assert.equal(history.total, 1);
  assert.equal(history.sessions[0].id, "scheduled-meeting");
  const archivedAssignment = await meeting();
  assert.equal(archivedAssignment.projectId, project.id);
  assert.equal(archivedAssignment.projectFromSchedule, false);
});

test("project overview rejects invalid ranges, oversized input and ungrounded model citations", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "overview-api-"));
  const dir = join(root, "recordings", "fixture");
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(dir, "session.json"), JSON.stringify({
    id: "fixture", meetingName: "Planning", status: "completed", botName: "Notes",
    createdAt: "2026-04-04T00:00:00.000Z", files: [],
  }));
  const damagedDir = join(root, "recordings", "damaged");
  mkdirSync(damagedDir);
  writeFileSync(join(damagedDir, "session.json"), JSON.stringify({
    id: "damaged", meetingName: "Damaged summary", status: "completed", botName: "Notes",
    createdAt: "2026-04-04T01:00:00.000Z", files: [],
  }));
  writeFileSync(join(damagedDir, "summary.json"), '{"status":"completed","result":');
  function saveSummary(text: string) {
    writeFileSync(join(dir, "summary.json"), JSON.stringify({status: "completed", result: {
      text, provider: "openai", model: "gpt-4.1", prompt: "Fixture", createdAt: "2026-04-04", transcriptHash: "fixture",
    }}));
  }
  saveSummary("Use the new schedule.");
  // Overview consumes the saved summary even when transcription storage is unavailable.
  writeFileSync(join(dir, "transcription.json"), "invalid legacy transcript");
  let calls = 0;
  let citation = "unrelated";
  let release: (() => void) | undefined;
  let entered: (() => void) | undefined;
  let block = false;
  const a = await app(undefined, root, undefined, undefined, async () => {
    calls++;
    if (block) {
      entered?.();
      await new Promise<void>(resolve => { release = resolve; });
    }
    const answer = {answer: "Use the new schedule.", meetingIds: [citation]};
    return Response.json({
      choices: [{finish_reason: calls === 4 ? "length" : "stop", message: {content: JSON.stringify(answer)}}],
      ...(calls !== 2 && {usage: {prompt_tokens: 10, completion_tokens: 5}}),
    });
  });
  t.after(async () => { await a.close(); rmSync(root, {recursive: true, force: true}); });
  const send = (path: string, method: string, value: unknown) => fetch(a.base + path, {
    method, headers: {"Content-Type": "application/json"}, body: JSON.stringify(value),
  });
  const project = await (await send("/api/projects", "POST", {name: "Planning"})).json();
  assert.ok((await send("/api/sessions/fixture/project", "PUT", {projectId: project.id})).ok);
  assert.ok((await send("/api/sessions/damaged/project", "PUT", {projectId: project.id})).ok);
  assert.ok((await send("/api/settings/ai", "PUT", {provider: "openai", model: "gpt-4.1", apiKey: "fixture"})).ok);
  const path = "/api/projects/" + project.id + "/overview";
  const generate = async (value: { start?: string; end?: string }) => {
    const {formVersion} = await (await fetch(a.base + path + '?start=' + value.start + '&end=' + value.end)).json();
    return send(path, 'POST', {...value, formVersion});
  };
  const range = {start: "2026-04-04T00:00:00.000Z", end: "2026-04-05T00:00:00.000Z", question: "What changed?"};
  for (const invalid of [{}, {...range, start: "invalid"}, {...range, start: range.end}]) {
    assert.equal((await generate(invalid)).status, 400);
  }
  assert.equal(calls, 0);
  assert.equal((await generate(range)).status, 502);
  citation = "fixture";
  const retry = await generate(range);
  assert.equal(retry.status, 200);
  const answered = await retry.json();
  assert.deepEqual(answered.meetingIds, ["fixture"]);
  assert.equal(answered.included, 1);
  assert.equal(answered.total, 2);
  assert.deepEqual(answered.unreadableSummaries, [{id: "damaged", meetingName: "Damaged summary"}]);
  assert.ok(answered.historyEntry.id);
  const historyPath="/api/projects/"+project.id+"/overview/history";
  const listed=await (await fetch(a.base+historyPath+"?limit=1")).json();
  assert.equal(listed.total,1);assert.equal(listed.entries[0].id,answered.historyEntry.id);
  assert.equal('answer' in listed.entries[0],false);
  assert.deepEqual(await (await fetch(a.base+historyPath+'/'+answered.historyEntry.id)).json(),answered.historyEntry);
  const foreign=await (await send('/api/projects','POST',{name:'Other project'})).json();
  assert.equal((await fetch(a.base+'/api/projects/'+foreign.id+'/overview/history/'+answered.historyEntry.id)).status,404);
  assert.equal((await send('/api/projects/'+foreign.id+'/overview/history/'+answered.historyEntry.id,'DELETE',{})).status,404);
  assert.equal((await fetch(a.base+historyPath+'?page=0')).status,400);
  assert.equal(calls,2,'history reads and rejected deletion do not call the model');
  block = true;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const running = generate(range);
  await started;
  try {
    assert.equal((await generate(range)).status, 409);
  } finally { release?.(); }
  assert.equal((await running).status, 200);
  block = false;
  assert.equal((await generate(range)).status, 502);
  saveSummary("a".repeat(1200000));
  const oversized = await generate(range);
  assert.equal(oversized.status, 413);
  assert.match((await oversized.json()).error, /shorter|smaller|narrow/i);
  assert.equal(calls, 4);
  const stats = await (await fetch(a.base + "/api/settings/llm-statistic")).json();
  assert.deepEqual(stats.models, [{
    provider: "openai", name: "OpenAI", model: "gpt-4.1", inputTokens: 30, outputTokens: 15, requests: 4, incompleteUsage: 1,
  }]);
});

test("Overview and the webhook use identical saved summary text and exclude unusable sources", async t => {
  const root = mkdtempSync(join(tmpdir(), "shared-summary-api-"));
  const projectId = "summary-project";
  const date = "2026-03-08T10:00:00Z";
  const retained = "\n  Last successful summary.\n";
  const structured = readFileSync(join(__dirname, "fixtures/outgoing-webhook-summary.json"), "utf8");
  const markdown = readFileSync(join(__dirname, "fixtures/outgoing-webhook-summary.md"), "utf8");
  const summaryState = (result: unknown) => JSON.stringify({status: "completed", result});
  writeFileSync(join(root, "projects.json"), JSON.stringify({
    projects: [{id: projectId, name: "Summary project"}], deletedScheduleProjects: {},
  }));
  for (const [id, summary] of [
    ["structured", structured],
    ["retained", summaryState({
      text: retained, provider: "openai", model: "gpt-4.1", prompt: "Fixture", createdAt: date, transcriptHash: "fixture",
    })],
    ["damaged", '{"status":"completed","result":'],
    ["invalid-state", summaryState({text: "Incomplete provenance"})],
    ["missing", undefined],
  ] as const) {
    const dir = join(root, "recordings", id);
    mkdirSync(dir, {recursive: true});
    writeFileSync(join(dir, "session.json"), JSON.stringify({
      id, projectId, meetingName: id, botName: "Fixture", status: "completed", createdAt: date, files: [],
    }));
    if (summary !== undefined) writeFileSync(join(dir, "summary.json"), summary);
  }
  writeFileSync(join(root, "recordings/retained/transcription.json"), JSON.stringify({
    status: "completed", transcript: {
      audioFileId: "audio", audioFile: "audio.webm", language: "en", diarize: false,
      model: "nova-3", createdAt: date, text: "Synthetic transcript.", segments: [],
    },
  }));

  const deliveries: {summary: string}[] = [];
  const receiver = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    deliveries.push(JSON.parse(body));
    res.writeHead(204).end();
  });
  await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    receiver.close(error => error ? reject(error) : resolve());
    receiver.closeAllConnections();
  }));
  const addr = receiver.address();
  assert.ok(addr && typeof addr !== "string");
  const prompts: {meetings: {id: string; summary: string}[]}[] = [];
  let regenerationCalls = 0;
  const a = await app(undefined, root, undefined, undefined, async (_url, init) => {
    const input = JSON.parse(String(init?.body));
    if (!input.response_format) {
      regenerationCalls++;
      return new Response(null, {status: 503});
    }
    prompts.push(JSON.parse(input.messages[1].content));
    const content = JSON.stringify({answer: "Both summaries were read.", meetingIds: ["structured", "retained"]});
    return Response.json({choices: [{finish_reason: "stop", message: {content}}]});
  });
  t.after(async () => { await a.close(); rmSync(root, {recursive: true, force: true}); });
  const request = (path: string, method: string, data: object) => fetch(a.base + path, {
    method, headers: {"Content-Type": "application/json"}, body: JSON.stringify(data),
  });
  assert.equal((await request("/api/settings/ai", "PUT", {provider: "openai", model: "gpt-4.1", apiKey: "fixture"})).status, 200);
  assert.equal((await request("/api/plugins/outgoing-webhooks/enabled", "PUT", {enabled: true})).status, 200);
  assert.equal((await request("/api/plugins/outgoing-webhooks/connection", "PUT", {
    url: "http://127.0.0.1:" + addr.port + "/webhook/fixture", token: "fixture",
    mapping: [{field: "summary", key: "summary"}],
  })).status, 200);

  const summaryPath = "/api/sessions/retained/summary";
  assert.equal((await request(summaryPath, "POST", {regenerate: true, formVersion: (await (await fetch(a.base + summaryPath)).json()).formVersion})).status, 202);
  const poll = AbortSignal.timeout(5000);
  let state;
  do {
    state = await (await fetch(a.base + summaryPath, {signal: poll})).json();
    if (state.status === "processing") await delay(10, undefined, {signal: poll});
  } while (state.status === "processing");
  assert.equal(state.status, "failed");
  assert.equal(state.result.text, retained);
  assert.equal(regenerationCalls, 1);

  for (const id of ["structured", "retained"]) {
    const {formVersion} = await (await fetch(a.base + '/api/plugins/outgoing-webhooks/status?meetingId=' + id)).json();
    const delivery = await request("/api/plugins/outgoing-webhooks/send?meetingId=" + id, "POST", {formVersion});
    assert.equal(delivery.status, 200);
    assert.equal((await delivery.json()).sent, true, id);
  }
  assert.deepEqual(deliveries, [{summary: markdown}, {summary: retained}]);
  const missing = await request("/api/plugins/outgoing-webhooks/send?meetingId=missing", "POST", {});
  assert.equal(missing.status, 409);
  assert.match((await missing.json()).error, /refresh/i);
  assert.equal((await request("/api/plugins/outgoing-webhooks/send?meetingId=damaged", "POST", {})).status, 409);
  assert.equal(deliveries.length, 2);

  const overviewPath = '/api/projects/' + projectId + '/overview';
  const overview = await request(overviewPath, "POST", {
    formVersion: (await (await fetch(a.base + overviewPath + '?start=2026-03-08T00:00:00Z&end=2026-03-09T00:00:00Z')).json()).formVersion,
    start: "2026-03-08T00:00:00Z", end: "2026-03-09T00:00:00Z", question: "What did we discuss?",
  });
  assert.equal(overview.status, 200);
  const answer = await overview.json();
  assert.equal(answer.included, 2);
  assert.equal(answer.total, 5);
  assert.deepEqual(answer.meetingIds, ["structured", "retained"]);
  assert.deepEqual(answer.historyEntry.meetingIds, answer.meetingIds);
  assert.deepEqual(answer.unreadableSummaries.map((meeting: {id: string}) => meeting.id).sort(), ["damaged", "invalid-state"]);
  assert.equal(prompts.length, 1);
  assert.deepEqual(Object.fromEntries(prompts[0].meetings.map(({id, summary}) => [id, summary])),
    {structured: deliveries[0].summary, retained: deliveries[1].summary});
  assert.equal(readFileSync(join(root, "recordings/structured/summary.json"), "utf8"), structured);
});

test("disconnecting an Overview HTTP client aborts the provider and releases the project without saving", async t => {
  const root = mkdtempSync(join(tmpdir(), "overview-abort-"));
  const dir = join(root, "recordings", "fixture");
  mkdirSync(dir, {recursive: true});
  writeFileSync(join(root, "projects.json"), JSON.stringify({
    projects: [{id: "planning", name: "Planning"}], deletedScheduleProjects: {},
  }));
  writeFileSync(join(dir, "session.json"), JSON.stringify({
    id: "fixture", projectId: "planning", meetingName: "Planning", status: "completed", botName: "Notes",
    createdAt: "2026-04-04T00:00:00.000Z", files: [],
  }));
  writeFileSync(join(dir, "summary.json"), JSON.stringify({status: "completed", result: {
    text: "Use the new schedule.", provider: "openai", model: "gpt-4.1", prompt: "Fixture",
    createdAt: "2026-04-04", transcriptHash: "fixture",
  }}));
  const answer = {answer: "Use the new schedule.", meetingIds: ["fixture"]};
  let entered!: () => void, aborted!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const cancelled = new Promise<void>(resolve => { aborted = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const a = await app(undefined, root, undefined, undefined, async (_url, init) => {
    if (++calls === 1) {
      init?.signal?.addEventListener("abort", aborted, {once: true});
      entered();
      await held; // Simulates a transport that still returns a late answer after seeing abort.
    }
    return Response.json({choices: [{finish_reason: "stop", message: {content: JSON.stringify(answer)}}]});
  });
  t.after(async () => { await a.close(); rmSync(root, {recursive: true, force: true}); });
  const request = (path: string, method: string, data: object, signal?: AbortSignal) => fetch(a.base + path, {
    method, headers: {"Content-Type": "application/json"}, body: JSON.stringify(data), signal,
  });
  const path = "/api/projects/planning/overview";
  const range = {start: "2026-04-04T00:00:00.000Z", end: "2026-04-05T00:00:00.000Z", question: "First question"};
  const client = new AbortController();
  const history = async () => (await fetch(a.base + path + "/history")).json();
  try {
    assert.ok((await request("/api/settings/ai", "PUT", {provider: "openai", model: "gpt-4.1", apiKey: "fixture"})).ok);
    const {formVersion} = await (await fetch(a.base + path + '?start=' + range.start + '&end=' + range.end)).json();
    Object.assign(range, {formVersion});
    const disconnected = assert.rejects(request(path, "POST", range, client.signal), {name: "AbortError"});
    await started;
    assert.equal((await request(path, "POST", range)).status, 409);
    client.abort();
    await disconnected;
    await Promise.race([cancelled, delay(2000, undefined, {ref: false}).then(() => assert.fail("LLM transport did not receive cancellation"))]);
    assert.equal((await history()).total, 0);

    const result = await request(path, "POST", {...range, question: "Second question"});
    assert.equal(result.status, 200);
    assert.equal((await result.json()).historyEntry.question, "Second question");
    release();
    assert.deepEqual((await history()).entries.map((entry: {question: string}) => entry.question), ["Second question"]);
    assert.equal(calls, 2);
  } finally { client.abort(); release(); }
});

test('stop acknowledges IPC and warns safely when session.json cannot be replaced', async t => {
  const a = await app();
  t.after(async () => { await a.close(); rmSync(a.root, { recursive: true, force: true }); });
  const { id } = await a.c.startSession({ botName: 'Notes', meetingUrl: 'https://zoom.us/j/12345678901' });
  const path = join(a.c.getSessionDirectory(id), 'session.json');
  renameSync(path, path + '.backup');
  mkdirSync(path);
  const commands: string[] = [];
  a.workers[0].send = (message: { type: string }) => commands.push(message.type);
  const stop = () => fetch(a.base + '/api/sessions/' + id + '/stop', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  for (let i = 0; i < 2; i++) {
    const response = await stop();
    assert.equal(response.status, 202);
    const result = await response.json();
    assert.equal(result.status, 'stopping');
    assert.match(result.warning, /save/i);
    assert.ok(!result.warning.includes(a.root));
    assert.deepEqual(commands, ['stop']);
  }
  rmSync(path, { recursive: true });
  a.workers[0].emit('message', { type: 'done', files: [] });
  a.workers[0].emit('exit');
  const session = await (await fetch(a.base + '/api/sessions/' + id)).json();
  assert.equal(session.status, 'interrupted');
  assert.match(session.error, /before recording/i);
  assert.doesNotMatch(session.error, /save/i);
});

test("D16 overview accepts 8000 UTF-16 units including escaped JSON and keeps other body limits", async t => {
  const a = await app(undefined, undefined, undefined, undefined, async () => assert.fail("Unexpected model request"));
  t.after(async () => { await a.close(); rmSync(a.root, {recursive:true, force:true}); });
  const post = (path: string, body: string) => fetch(a.base + path, {
    method: "POST", headers: {"Content-Type": "application/json"}, body,
  });
  const project = await (await post("/api/projects", JSON.stringify({name:"Empty project"}))).json();
  const path = "/api/projects/" + project.id + "/overview";
  const encode = (question: string) => JSON.stringify({
    start:"2026-04-04T00:00:00Z", end:"2026-04-05T00:00:00Z", question,
  });
  for (const question of ["界".repeat(6000), "я".repeat(8000), "界".repeat(8000), "🌐".repeat(4000), "\u0001".repeat(8000)]) {
    const response = await post(path, encode(question));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).included, 0);
  }
  assert.equal((await post(path, encode("界".repeat(8001)))).status, 400);
  assert.equal((await post(path, encode("ok").padEnd(65536))).status, 200);
  assert.equal((await post(path, encode("ok").padEnd(65537))).status, 413);
  assert.equal((await post("/api/projects", JSON.stringify({name:"Other"}).padEnd(16385))).status, 413);
});

test('storage measurement reports filesystem and saved file categories through authenticated routes', async t => {
  const root = mkdtempSync(join(tmpdir(), 'storage-usage-api-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'recordings', 'fixture');
  const pluginDir = join(root, 'plugins', 'screen-ocr');
  mkdirSync(join(directory, 'audio-parts'), { recursive: true });
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(directory, 'session.json'), JSON.stringify({
    id: 'fixture', status: 'completed', meetingName: 'Storage', createdAt: '2021-01-01T00:00:00Z', files: [],
  }));
  const fixtures = {
    'audio.webm': 'audio', 'audio-parts/000000.webm': 'chunk bytes',
    'audio-parts/000001.webm.partial': 'unclean tail', 'screen.mp4': 'video',
    'screenshot-000000-1767302400000.jpg': 'frame!', 'transcription.json': 'text of transcript',
    'summary.json': 'summary', 'audio-stream.partial.webm': 'raw',
  };
  for (const [file, contents] of Object.entries(fixtures)) writeFileSync(join(directory, file), contents);
  const { jiraTimelineReportKey } = await import('../src/plugins/screen-ocr/scenarios/jira-issue-timeline/report');
  writeFileSync(join(pluginDir, jiraTimelineReportKey('fixture') + '.json'), 'plugin report');
  writeFileSync(join(pluginDir, 'result.json.aborted.tmp'), 'temp');
  symlinkSync('audio.webm', join(directory, 'extra.tmp'));

  const a = await app('password', root);
  try {
    const base = a.base + '/api/settings/storage';
    const headers = { Authorization: 'Basic ' + Buffer.from('assistant:password').toString('base64') };
    assert.equal((await fetch(base + '/usage')).status, 401);
    assert.equal((await fetch(base + '/recovery/preview', { method: 'POST' })).status, 401);
    const response = await fetch(base + '/usage', { headers });
    assert.equal(response.status, 200);
    const { volumes, ...usage } = await response.json();
    assert.ok(volumes[0].totalBytes >= volumes[0].availableBytes && volumes[0].availableBytes > 0);
    assert.deepEqual(usage, {
      finalAudioBytes: 5, recoveryChunkBytes: 11, screenBytes: 5, screenshotBytes: 6,
      transcriptBytes: 18, summaryBytes: 7, temporaryBytes: 19, pluginResultBytes: 13,
    });
    const mutation = { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}' };
    const preview = await fetch(base + '/recovery/preview', mutation);
    assert.equal(preview.status, 200);
    assert.equal((await preview.json()).files, 0);
    assert.equal((await fetch(base + '/recovery/cleanup', mutation)).status, 409);
  } finally { await a.close(); }
});
