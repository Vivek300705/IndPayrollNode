import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import { IndPayroll, IndPayrollError, verifyWebhook } from "./index.js";

let calls, answers, server, baseUrl, indp;
before(async () => {
  server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    const next = answers.shift() ?? [200, { ok: true }];
    if (next === "lost") return req.socket.destroy();
    const [status, answer, headers] = next;
    res.writeHead(status, headers).end(typeof answer === "object" ? JSON.stringify(answer) : answer);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  indp = new IndPayroll({ apiKey: "indp_test_x", baseUrl, timeout: 2000 });
});
after(() => server.close());
beforeEach(() => {
  calls = [];
  answers = [];
});

test("marking a run paid survives a lost answer, with one idempotency key", async () => {
  answers = ["lost", [503, "<html>"], [200, { id: "run_1" }]];
  const options = { params: { id: "run_1" }, body: { paid_on: "2026-10-05" } };
  assert.deepEqual(await indp.post("/payroll-runs/{id}/mark-paid", options), { id: "run_1" });
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map(({ headers }) => headers["idempotency-key"])).size, 1);
  assert.equal(calls[2].url, "/v1/payroll-runs/run_1/mark-paid");
  assert.equal(calls[2].body, '{"paid_on":"2026-10-05"}');
  assert.equal(calls[2].headers.authorization, "Bearer indp_test_x");
  assert.equal(calls[2].headers["indp-version"], "2026-09-01");
  await indp.post("/payroll-runs/{id}/mark-paid", { ...options, idempotencyKey: "markpaid-1" });
  assert.equal(calls[3].headers["idempotency-key"], "markpaid-1");
});

test("a refusal is not repeated and keeps the code, fields and request id", async () => {
  const error = { type: "validation_error", code: "invalid", message: "Bad date", request_id: "req_1", field_errors: [{ field: "a.b", message: "No" }] };
  answers = [[400, { error }]];
  await assert.rejects(indp.post("/employees", { body: {} }), (caught) => {
    assert(caught instanceof IndPayrollError);
    assert.deepEqual([caught.status, caught.code, caught.message, caught.requestId, caught.fieldErrors], [400, "invalid", "Bad date", "req_1", error.field_errors]);
    return true;
  });
  assert.equal(calls.length, 1);
});

test("a short Retry-After is waited out, and a long one is handed back", async () => {
  answers = [[429, {}, { "retry-after": "1" }]];
  const start = Date.now();
  await indp.get("/me");
  assert(Date.now() - start >= 990);
  answers = [[429, {}, { "retry-after": "1800", "x-request-id": "req_2" }]];
  await assert.rejects(indp.get("/me"), { status: 429, retryAfter: 1800, requestId: "req_2" });
});

test("signed requests cover the path, the query and the exact body, and carry no bearer key", async () => {
  const signed = new IndPayroll({ keyId: "indp_test_id", keySecret: "secret", baseUrl });
  await signed.get("/employees", { query: { updated_since: "2026-09-01T00:00:00Z", organization_id: 42, search: undefined } });
  await signed.post("/employees", { body: { first_name: "अदिति" } });
  const form = new FormData();
  form.set("file", new Blob(["a,b\n1,2"]), "rows.csv");
  answers = [[503, {}], [202, { job_id: "1" }]];
  await signed.post("/imports", { body: form });
  assert.equal(calls[0].url, "/v1/employees?updated_since=2026-09-01T00%3A00%3A00Z&organization_id=42");
  for (const { method, url, headers, body } of calls) {
    const text = [headers["x-indp-timestamp"], method, url, createHash("sha256").update(body).digest("hex")].join(".");
    assert.equal(headers["x-indp-signature"], createHmac("sha256", "secret").update(text).digest("hex"));
    assert.equal(headers["x-indp-key"], "indp_test_id");
    assert.equal(headers.authorization, undefined);
  }
  assert.match(calls[2].headers["content-type"], /^multipart\/form-data; boundary=/);
  assert.match(calls[2].body, /a,b\n1,2/);
  assert.equal(calls[2].body, calls[3].body);
});

test("path values: ext: references stay readable, and nothing can climb out of its place", async () => {
  await indp.get("/employees/{id}", { params: { id: "ext:emp/10 01" } });
  assert.equal(calls[0].url, "/v1/employees/ext:emp%2F10%2001");
  for (const id of ["..", ".", "", undefined]) await assert.rejects(indp.get("/employees/{id}", { params: { id } }), TypeError);
  assert.equal(calls.length, 1);
});

test("list reads every page", async () => {
  answers = [[200, { data: [1, 2], meta: { page: 1, total_pages: 2 } }], [200, { data: [3], meta: { page: 2, total_pages: 2 } }]];
  const seen = [];
  for await (const item of indp.list("/employees", { query: { status: "active" } })) seen.push(item);
  assert.deepEqual(seen, [1, 2, 3]);
  assert.deepEqual(calls.map(({ url }) => url), ["/v1/employees?per_page=200&status=active&page=1", "/v1/employees?per_page=200&status=active&page=2"]);
});

test("files come back untouched, and asking for one as JSON explains itself", async () => {
  answers = [[200, "ECR#~#1", { "content-type": "text/plain" }], [200, "ECR#~#1"]];
  const file = await indp.file("/statutory/pf/ecr", { query: { month: 9, year: 2026, format: "txt" } });
  assert.equal(file.type, "text/plain");
  assert.equal(await file.text(), "ECR#~#1");
  await assert.rejects(indp.get("/statutory/pf/ecr"), { code: "not_json" });
  answers = [[204]];
  assert.equal(await indp.delete("/webhooks/{id}", { params: { id: "1" } }), undefined);
  await indp.file("/gratuity/export", { method: "POST", body: {} });
  assert.equal(calls.at(-1).method, "POST");
});

test("a test key goes to the sandbox and a live key does not", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (url) => (seen.push(String(url)), new Response("{}")));
  await new IndPayroll({ apiKey: "indp_test_x" }).get("/me");
  await new IndPayroll({ keyId: "indp_test_x", keySecret: "s" }).get("/me");
  await new IndPayroll({ apiKey: "indp_live_x" }).get("/me");
  assert.deepEqual(seen, ["https://sandbox-api.indpayroll.com/v1/me", "https://sandbox-api.indpayroll.com/v1/me", "https://api.indpayroll.com/v1/me"]);
  assert.throws(() => new IndPayroll({ keyId: "x" }), TypeError);
});

test("webhooks: only a fresh, untouched body with the right secret passes", () => {
  const body = '{"id":"evt_1","type":"payroll.run.paid","data":{"note":"₹"}}';
  const now = Math.floor(Date.now() / 1000);
  const sign = (t, secret = "s") => ({
    "x-indp-timestamp": String(t),
    "x-indp-signature": `sha256=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`,
  });
  assert.equal(verifyWebhook(body, sign(now), "s").type, "payroll.run.paid");
  assert.equal(verifyWebhook(new TextEncoder().encode(body), new Headers(sign(now)), "s").data.note, "₹");
  for (const [text, headers] of [[body, sign(now, "other")], [`${body} `, sign(now)], [body, sign(now - 301)], [body, sign("abc")], [body, {}]]) {
    assert.throws(() => verifyWebhook(text, headers, "s"), { code: "invalid_signature" });
  }
});
