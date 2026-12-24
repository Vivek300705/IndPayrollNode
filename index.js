import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const LIVE = "https://api.indpayroll.com/v1";
const SANDBOX = "https://sandbox-api.indpayroll.com/v1";
const MAX_WAIT_MS = 60_000;

export class IndPayrollError extends Error {
  constructor(message, { status, code, type, fieldErrors, requestId, retryAfter, cause } = {}) {
    super(message, { cause });
    this.name = "IndPayrollError";
    this.status = status; // undefined when there was no answer
    this.code = code;
    this.type = type;
    this.fieldErrors = fieldErrors;
    this.requestId = requestId; // quote this to INDPayroll support
    this.retryAfter = retryAfter; // seconds
  }
}

// ":" stays readable, because the docs write employee references as ext:emp-1001.
const segment = (name, value) => {
  const text = String(value ?? "");
  if (!text || text === "." || text === "..") throw new TypeError(`"${name}" is missing or not usable in a path`);
  return encodeURIComponent(text).replaceAll("%3A", ":");
};

export class IndPayroll {
  #keys;
  #options;

  /** Pass { apiKey }, or { keyId, keySecret } to sign every request. A test key always goes to the sandbox. */
  constructor({ apiKey, keyId, keySecret, ...options }) {
    if (!apiKey && !(keyId && keySecret)) throw new TypeError("IndPayroll needs apiKey, or keyId and keySecret");
    this.#keys = { apiKey, keyId, keySecret };
    const isTest = (apiKey ?? keyId).startsWith("indp_test_");
    this.#options = { baseUrl: isTest ? SANDBOX : LIVE, version: "2026-09-01", timeout: 60_000, maxRetries: 3, ...options };
  }

  get(path, options) {
    return this.#json("GET", path, options);
  }
  post(path, options) {
    return this.#json("POST", path, options);
  }
  put(path, options) {
    return this.#json("PUT", path, options);
  }
  patch(path, options) {
    return this.#json("PATCH", path, options);
  }
  delete(path, options) {
    return this.#json("DELETE", path, options);
  }

  /** Every item of a list, page by page. */
  async *list(path, options = {}) {
    for (let page = 1; ; page++) {
      const { data, meta } = await this.get(path, { ...options, query: { per_page: 200, ...options.query, page } });
      yield* data;
      if (!meta || page >= meta.total_pages) return;
    }
  }

  /** Payslips, ECR files, registers and other downloads, as a Blob. */
  async file(path, { method = "GET", ...options } = {}) {
    return (await this.#request(method, path, options)).blob();
  }

  async #json(method, path, options) {
    const response = await this.#request(method, path, options);
    const text = await response.text();
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch (cause) {
      throw new IndPayrollError(`${path} answered with a file, not JSON. Use file() for downloads.`, {
        status: response.status,
        code: "not_json",
        cause,
      });
    }
  }

  async #request(method, path, { params, query = {}, body, idempotencyKey } = {}) {
    const url = new URL(this.#options.baseUrl + path.replace(/\{(\w+)\}/g, (_, name) => segment(name, params?.[name])));
    for (const [name, value] of Object.entries(query)) if (value != null) url.searchParams.set(name, value);

    const headers = { "indp-version": this.#options.version };
    let bytes;
    if (body instanceof FormData) {
      // Turned into bytes once, so the signature covers them and a retry sends exactly the same.
      const form = new Response(body);
      bytes = Buffer.from(await form.arrayBuffer());
      headers["content-type"] = form.headers.get("content-type");
    } else if (body !== undefined) {
      bytes = Buffer.from(JSON.stringify(body));
      headers["content-type"] = "application/json";
    }
    // One key for all tries: INDPayroll then acts once, even when an answer gets lost.
    if (method !== "GET") headers["idempotency-key"] = idempotencyKey ?? randomUUID();

    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#once(method, url, headers, bytes);
      } catch (error) {
        const retryable = !error.status || error.status === 429 || error.status >= 500;
        const backoff = Math.min(30_000, 500 * 2 ** attempt) * (0.5 + Math.random() / 2);
        const wait = Math.max(backoff, (error.retryAfter ?? 0) * 1000);
        if (!retryable || attempt >= this.#options.maxRetries || wait > MAX_WAIT_MS) throw error;
        await sleep(wait);
      }
    }
  }

  async #once(method, url, headers, body) {
    let response;
    try {
      response = await fetch(url, {
        method,
        body,
        headers: { ...headers, ...this.#credentials(method, url, body) },
        signal: AbortSignal.timeout(this.#options.timeout),
      });
      if (response.ok) {
        // Read here, so a download that breaks off is retried too.
        const content = await response.arrayBuffer();
        return new Response(content.byteLength ? content : null, response);
      }
    } catch (cause) {
      throw new IndPayrollError(`No answer from INDPayroll: ${cause.message}`, { code: "no_answer", cause });
    }
    const { error = {} } = (await response.json().catch(() => null)) ?? {};
    throw new IndPayrollError(error.message ?? `INDPayroll answered ${response.status}`, {
      status: response.status,
      code: error.code,
      type: error.type,
      fieldErrors: error.field_errors,
      requestId: error.request_id ?? response.headers.get("x-request-id") ?? undefined,
      retryAfter: Number(response.headers.get("retry-after")) || undefined,
    });
  }

  // Made again for every try: a signature is only good for 300 seconds.
  #credentials(method, url, body) {
    const { apiKey, keyId, keySecret } = this.#keys;
    if (apiKey) return { authorization: `Bearer ${apiKey}` };
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const hash = createHash("sha256").update(body ?? "").digest("hex");
    const text = [timestamp, method, url.pathname + url.search, hash].join(".");
    return {
      "x-indp-key": keyId,
      "x-indp-timestamp": timestamp,
      "x-indp-signature": createHmac("sha256", keySecret).update(text).digest("hex"),
    };
  }
}

/**
 * Checks a webhook and returns its event. Throws when it is not from INDPayroll or is over 5 minutes old.
 * rawBody must be the body exactly as received. headers are Node's request.headers, or a Headers object.
 */
export function verifyWebhook(rawBody, headers, secret) {
  const header = (name) => (typeof headers.get === "function" ? headers.get(name) : headers[name]) ?? "";
  const timestamp = header("x-indp-timestamp");
  const given = Buffer.from(header("x-indp-signature").replace(/^sha256=/, ""));
  const expected = Buffer.from(createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex"));
  const genuine = given.length === expected.length && timingSafeEqual(given, expected);
  if (!genuine || !(Math.abs(Date.now() / 1000 - timestamp) <= 300)) {
    throw new IndPayrollError("Not a valid INDPayroll webhook", { code: "invalid_signature" });
  }
  return JSON.parse(Buffer.from(rawBody).toString());
}
