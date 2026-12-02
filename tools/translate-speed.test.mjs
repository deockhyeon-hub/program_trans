import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import worker from "../worker/index.js";

const db = new DatabaseSync(":memory:");
const env = {
  GEMINI_API_KEY: "fake",
  ANTHROPIC_API_KEY: "fake",
  GEMINI_FIRST_TEXT_MS: "50",
  GEMINI_FIRST_IMAGE_MS: "80",
  GEMINI_IDLE_MS: "60",
  DB: {
    prepare(sql) {
      let params = [];
      return {
        bind(...values) { params = values; return this; },
        first() { return db.prepare(sql).get(...params); },
        all() {
          const statement = db.prepare(sql);
          if (!statement.columns().length) return { results: [], ...statement.run(...params) };
          return { results: statement.all(...params) };
        },
        async run() { return db.prepare(sql).run(...params); },
      };
    },
    async batch(statements) { return statements.map((statement) => statement.all()); },
  },
};

const origin = "https://worker.test";
async function call(path, body, token = "member") {
  const pending = [];
  const response = await worker.fetch(new Request(origin + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  }), env, { waitUntil: (promise) => pending.push(promise) });
  const raw = await response.text();
  for (const promise of pending) await promise;
  return {
    status: response.status,
    data: body?.stream ? raw.trim().split("\n").map(JSON.parse) : JSON.parse(raw),
  };
}

const digest = async (value) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))).toString("base64");
assert.equal((await call("/api/auth/needs-invite")).status, 200);
for (const role of ["member", "admin"]) {
  db.prepare("INSERT INTO users (id, email, name, role, created_at, salt, password_hash) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(role, `${role}@example.test`, role, role, Date.now(), "", "");
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)").run(await digest(role), role, Date.now(), Date.now() + 60_000);
}

const encoder = new TextEncoder();
function sse(events, keepOpen = false, repeat, splitBeforeStop = false) {
  let interval;
  return new Response(new ReadableStream({
    start(controller) {
      const send = (event) => {
        const data = `data: ${JSON.stringify(event)}`;
        if (splitBeforeStop && event.type === "message_delta") {
          controller.enqueue(encoder.encode(`${data}\r\n\r`));
          controller.enqueue(encoder.encode("\n"));
        } else {
          controller.enqueue(encoder.encode(`${data}\n\n`));
        }
      };
      events.forEach(send);
      if (repeat) interval = setInterval(() => send(repeat), 5);
      if (!keepOpen) controller.close();
    },
    cancel() { clearInterval(interval); },
  }));
}

const candidate = (text, thought = false) => ({ candidates: [{ content: { parts: [{ text, thought }] } }] });
const translation = (text) => JSON.stringify({ direction: "ko->target", translation: text });
const gemini = {
  ...candidate(translation("Gemini")),
  modelVersion: "gemini-test",
  usageMetadata: { promptTokenCount: 14, candidatesTokenCount: 4, thoughtsTokenCount: 2 },
};
const claude = (text, complete = true, splitBeforeStop = false) => sse([
  { type: "message_start", message: { model: "claude-test", usage: { input_tokens: 12 } } },
  { type: "content_block_delta", delta: { type: "text_delta", text } },
  { type: "message_delta", usage: { output_tokens: 3 } },
  ...(complete ? [{ type: "message_stop" }] : []),
], false, undefined, splitBeforeStop);

const streamRequest = { text: "안녕하세요", stream: true };
const logRows = () => db.prepare("SELECT * FROM translate_log ORDER BY id").all();
const result = (events) => events.find(({ type }) => type === "done")?.result;

test("번역 속도", { timeout: 5000 }, async (t) => {
  t.mock.method(Math, "random", () => 0);
  let geminiReply;
  let claudeCalls = 0;
  let claudeReply = (ocr) => claude(ocr ? "original" : translation("Claude"));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.includes("googleapis.com")) return geminiReply(init.signal, !body.generationConfig.responseJsonSchema);
    claudeCalls += 1;
    return claudeReply(body.max_tokens === 6000);
  });

  await t.test("Gemini가 바로 답하고 실제 모델과 토큰을 한 줄로 저장한다", async () => {
    geminiReply = () => sse([gemini]);
    const { data } = await call("/api/translate", streamRequest);
    assert.equal(result(data).translation, "Gemini");
    assert.equal(claudeCalls, 0);
    const rows = logRows();
    assert.equal(rows.length, 1);
    const { kind, model, first_ms, total_ms, in_tok, out_tok, thoughts, error_reason } = rows[0];
    assert.equal(kind, "text");
    assert.equal(model, "gemini-test");
    assert.ok(first_ms >= 0 && first_ms <= total_ms);
    assert.deepEqual([in_tok, out_tok, thoughts, error_reason], [14, 6, 2, null]);
  });

  await t.test("연결 중 또는 응답 본문이 조용하면 50ms 마감에 Claude로 간다", async () => {
    const noHeaders = (signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    for (const reply of [noHeaders, () => sse([], true)]) {
      geminiReply = reply;
      const { data } = await call("/api/translate", streamRequest);
      assert.equal(result(data).translation, "Claude");
      assert.equal(result(data).fallback.reason, "first timeout");
      assert.ok(result(data).timing.first >= 45);
      assert.equal(logRows().at(-1).fallback_reason, "first timeout");
    }
  });

  await t.test("생각과 번역문 앞의 JSON 조각은 첫 글자 마감을 늘리지 않는다", async () => {
    geminiReply = () => sse([candidate('{"direction":"ko->target","translation":" ')], true, candidate("thinking", true));
    const { data } = await call("/api/translate", streamRequest);
    assert.equal(result(data).fallback.reason, "first timeout");
    assert.equal(result(data).translation, "Claude");
    assert.ok(result(data).timing.first >= 45);
  });

  await t.test("번역 글이 나온 뒤 60ms 멈추면 글을 지우고 Claude로 다시 쓴다", async () => {
    geminiReply = () => sse([candidate('{"translation":"Partial')], true, candidate("thinking", true));
    const { data } = await call("/api/translate", streamRequest);
    assert.equal(result(data).fallback.reason, "idle timeout");
    assert.equal(result(data).translation, "Claude");
    assert.ok(result(data).timing.total - result(data).timing.first >= 50);
    assert.deepEqual(data.filter(({ type }) => ["delta", "reset"].includes(type)), [
      { type: "delta", text: "Partial" },
      { type: "reset" },
      { type: "delta", text: "Claude" },
    ]);
  });

  await t.test("사진 번역과 받아 적기 시간을 각각 기록한다", async () => {
    const before = logRows().length;
    geminiReply = (_signal, ocr) => ocr ? sse([], true) : sse([gemini]);
    const { data } = await call("/api/translate", {
      ...streamRequest, images: [{ mediaType: "image/png", data: "AA==" }],
    });
    assert.equal(result(data).translation, "Gemini");
    assert.equal(data.find(({ type }) => type === "source")?.text, "original");
    const rows = logRows().slice(before);
    assert.deepEqual(rows.map(({ kind, model, fallback_reason }) => [kind, model, fallback_reason]), [
      ["image", "gemini-test", null],
      ["ocr", "claude-test", "first timeout"],
    ]);
    assert.ok(rows[1].first_ms >= 75);
  });

  await t.test("사진 single 모드에서 원문이 첫 마감을 넘어 이어져도 번역을 기다린다", async () => {
    const before = claudeCalls;
    geminiReply = () => new Response(ReadableStream.from((async function* () {
      const chunks = ['{"extracted_text":"one', " two", " three", " four", '","translation":"Gemini"}'];
      for (const [index, chunk] of chunks.entries()) {
        if (index) await delay(30);
        yield encoder.encode(`data: ${JSON.stringify(candidate(chunk))}\n\n`);
      }
    })()));
    const { data } = await call("/api/translate", {
      ...streamRequest, imageMode: "single", images: [{ mediaType: "image/png", data: "AA==" }],
    }, "admin");
    assert.equal(result(data)?.translation, "Gemini");
    assert.equal(result(data).extractedText, "one two three four");
    assert.equal(claudeCalls, before);
    assert.ok(logRows().at(-1).first_ms >= Number(env.GEMINI_FIRST_IMAGE_MS));
  });

  await t.test("Claude 끝 신호 앞 줄바꿈이 나뉘어도 사진 번역과 받아 적기가 끝난다", async () => {
    const before = claudeCalls;
    geminiReply = () => new Response("{}", { status: 503 });
    claudeReply = (ocr) => claude(ocr ? "original" : translation("Claude"), true, true);
    const { data } = await call("/api/translate", {
      ...streamRequest, images: [{ mediaType: "image/png", data: "AA==" }],
    });
    assert.equal(result(data)?.translation, "Claude");
    assert.equal(data.find(({ type }) => type === "source")?.text, "original");
    assert.equal(claudeCalls - before, 2);
  });

  await t.test("Claude 받아 적기가 두 번 다 끝 신호 없이 끊기면 원문을 비우고 실패를 기록한다", async () => {
    const before = claudeCalls;
    geminiReply = (_signal, ocr) => ocr ? sse([], true) : sse([gemini]);
    claudeReply = () => claude("partial", false);
    const { data } = await call("/api/translate", {
      ...streamRequest, images: [{ mediaType: "image/png", data: "AA==" }],
    });
    assert.equal(claudeCalls - before, 2);
    assert.equal(result(data).translation, "Gemini");
    assert.equal(data.find(({ type }) => type === "source")?.text || "", "");
    const { kind, error_reason } = logRows().at(-1);
    assert.deepEqual([kind, error_reason], ["ocr", "network_error"]);
  });

  await t.test("최종 실패와 예비 전환 이유를 함께 한 줄로 남긴다", async () => {
    const before = logRows().length;
    geminiReply = () => sse([], true);
    claudeReply = () => new Response("{}", { status: 403 });
    const { data } = await call("/api/translate", { text: "안녕하세요" });
    assert.ok(data.error);
    const rows = logRows().slice(before);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].model, "claude-sonnet-5");
    assert.equal(rows[0].fallback_reason, "first timeout");
    assert.equal(rows[0].error_reason, "http_403");
    assert.equal(rows[0].first_ms, null);
    assert.ok(rows[0].total_ms >= 45);
  });

  await t.test("일반 직원은 속도 요약을 읽을 수 없다", async () => {
    assert.equal((await call("/api/admin/speed?days=7")).status, 403);
  });

  await t.test("관리자 요약의 가운데값, 90%, 최대, 예비 이유, 10초 초과 수가 맞다", async () => {
    db.exec("DELETE FROM translate_log");
    const insert = db.prepare(`
      INSERT INTO translate_log (user_id, at, kind, model, fallback_reason, first_ms, total_ms, in_tok, out_tok, thoughts)
      VALUES ('member', ?, 'text', 'test', ?, ?, ?, 0, 0, 0)
    `);
    const now = Date.now();
    insert.run(now, null, 100, 1000);
    insert.run(now, null, 200, 5000);
    insert.run(now, "idle timeout", 300, 10000);
    insert.run(now, "first timeout", null, 12000);
    insert.run(now - 31 * 86400000, null, 500, 99000);
    const { status, data } = await call("/api/admin/speed?days=7", null, "admin");
    assert.equal(status, 200);
    assert.equal(data.days, 7);
    assert.deepEqual(data.byKind.text, {
      count: 4, first: { median: 200, p90: 300, max: 300 },
      total: { median: 7500, p90: 12000, max: 12000 },
      fallbacks: 2, fallbackReasons: { "first timeout": 1, "idle timeout": 1 }, over10s: 1,
    });
    assert.equal(data.byKind.image.count, 0);
  });

  await t.test("30일 지난 줄을 지우고, 기록에 실패해도 번역을 돌려준다", async () => {
    geminiReply = () => sse([gemini]);
    assert.equal((await call("/api/translate", { text: "안녕하세요" })).data.translation, "Gemini");
    assert.equal(logRows().length, 5);
    assert.equal(logRows().at(-1).first_ms >= 0, true);
    db.exec("DROP TABLE translate_log");
    assert.equal((await call("/api/translate", { text: "안녕하세요" })).data.translation, "Gemini");
  });
});
