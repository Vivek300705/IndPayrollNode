# INDPayroll for Node (unofficial sample)

A typed Node client for the [INDPayroll](https://www.indpayroll.com/docs/api) Payroll Engine API. Built from the public docs by Vivek Kumar Sulaniya. Not affiliated with INDPayroll.

One file, no dependencies. All 171 endpoints are typed from INDPayroll's OpenAPI description, so your editor completes paths, inputs and answers. Node 18 or later.

```
npm install github:Vivek300705/IndPayrollNode
```

```js
import { writeFile } from "node:fs/promises";
import { IndPayroll } from "indpayroll-node";

const indp = new IndPayroll({ apiKey: process.env.INDP_API_KEY });

const preview = await indp.post("/payroll-runs/preview", {
  body: { organization_id: 42, period_start: "2026-09-01", period_end: "2026-09-30" },
});
console.log(preview.totals.net_payable);

for await (const employee of indp.list("/employees", { query: { status: "active" } })) {
  console.log(employee.first_name);
}

await indp.post("/payroll-runs/{id}/mark-paid", {
  params: { id: "run_2026_09_0042" },
  body: { paid_on: "2026-10-05" },
  idempotencyKey: "markpaid-run-2026-09-0042",
});

const ecr = await indp.file("/statutory/pf/ecr", { query: { month: 9, year: 2026, format: "txt" } });
await writeFile("pf-ecr-2026-09.txt", ecr.stream());
```

## What it handles for you

- **Nothing happens twice.** No answer, 429 and 5xx are retried up to 3 times. Every change carries one `Idempotency-Key` for all its tries. One is made for you; pass your own for `calculate`, `mark-paid` and `reverse`, so a restart is safe too.
- **Long limits.** The payroll pool allows 60 runs an hour. A `Retry-After` over a minute is thrown with `retryAfter` instead of blocking your process.
- **Signed requests.** Pass `{ keyId, keySecret }` instead of `apiKey`. The path, query and exact body are signed again for every try, uploads included.
- **Sandbox.** An `indp_test_` key always goes to the sandbox.
- **Pages and files.** `list()` walks every page. `file()` returns payslips, ECR files and registers as a `Blob`.

A refusal throws an `IndPayrollError` with `status`, `code` (such as `salary_structure_missing`), `fieldErrors`, `requestId` and `retryAfter`.

## Webhooks

```js
import { verifyWebhook } from "indpayroll-node";

app.post("/indpayroll", express.raw({ type: "application/json" }), (req, res) => {
  const event = verifyWebhook(req.body, req.headers, process.env.INDP_WEBHOOK_SECRET);
  res.sendStatus(200);
});
```

It throws when the signature is wrong or over 5 minutes old. Events can arrive twice, so skip an `event.id` you have seen.

## Tests and types

`npm test` runs against a local stand-in, so it needs no key. It has not been run against the real sandbox yet. `npm run types` rebuilds `api.d.ts` when the API description changes. That file is INDPayroll's own description in TypeScript form.
