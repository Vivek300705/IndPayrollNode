import type { components, paths } from "./api.js";

type Method = "get" | "post" | "put" | "patch" | "delete";
type Schemas = components["schemas"];

/** The paths that have this method. */
type Path<M extends Method> = { [P in keyof paths]: paths[P][M] extends { responses: unknown } ? P : never }[keyof paths];

type Json<R> = R extends { content: { "application/json": infer T } } ? T : undefined;
type Answer<O> = O extends { responses: infer R } ? { [S in keyof R & (200 | 201 | 202 | 204)]: Json<R[S]> }[keyof R & (200 | 201 | 202 | 204)] : never;

type Params<O> = O extends { parameters: { path: infer T } } ? { params: T } : {};
type Query<O> = O extends { parameters: { query: infer T } }
  ? { query: T }
  : O extends { parameters: { query?: infer T } }
    ? { query?: T }
    : {};
type Content<T> = T extends { "application/json": infer B } ? B : FormData;
type Body<O> = O extends { requestBody: { content: infer T } }
  ? { body: Content<T> }
  : O extends { requestBody?: { content: infer T } }
    ? { body?: Content<T> }
    : {};
type Options<O> = Params<O> & Query<O> & Body<O>;
type Args<T> = {} extends T ? [options?: T] : [options: T];

interface Repeatable {
  /** Made for you when left out. Pass your own to be safe across a restart as well. */
  idempotencyKey?: string;
}

type ListPath = { [P in Path<"get">]: "meta" extends keyof Answer<paths[P]["get"]> ? P : never }[Path<"get">];
type Item<P extends ListPath> = Answer<paths[P]["get"]> extends { data?: (infer T)[] } ? T : never;

export class IndPayrollError extends Error {
  /** HTTP status. Undefined when there was no answer. */
  status?: number;
  code?: string;
  type?: string;
  fieldErrors?: Schemas["FieldError"][];
  /** Quote this to INDPayroll support. */
  requestId?: string;
  /** Seconds. */
  retryAfter?: number;
}

export interface ClientOptions {
  /** Chosen from the key: indp_test_ keys go to the sandbox. */
  baseUrl?: string;
  /** The INDP-Version to ask for. */
  version?: string;
  /** Milliseconds for one try. */
  timeout?: number;
  maxRetries?: number;
}

export class IndPayroll {
  constructor(options: ({ apiKey: string } | { keyId: string; keySecret: string }) & ClientOptions);
  get<P extends Path<"get">>(path: P, ...options: Args<Options<paths[P]["get"]>>): Promise<Answer<paths[P]["get"]>>;
  post<P extends Path<"post">>(path: P, ...options: Args<Options<paths[P]["post"]> & Repeatable>): Promise<Answer<paths[P]["post"]>>;
  put<P extends Path<"put">>(path: P, ...options: Args<Options<paths[P]["put"]> & Repeatable>): Promise<Answer<paths[P]["put"]>>;
  patch<P extends Path<"patch">>(path: P, ...options: Args<Options<paths[P]["patch"]> & Repeatable>): Promise<Answer<paths[P]["patch"]>>;
  delete<P extends Path<"delete">>(path: P, ...options: Args<Options<paths[P]["delete"]> & Repeatable>): Promise<Answer<paths[P]["delete"]>>;
  list<P extends ListPath>(path: P, ...options: Args<Options<paths[P]["get"]>>): AsyncGenerator<Item<P>, void, undefined>;
  /** The one download that is not a GET. */
  file(path: "/gratuity/export", options: { method: "POST" } & Options<paths["/gratuity/export"]["post"]> & Repeatable): Promise<Blob>;
  file<P extends Path<"get">>(path: P, ...options: Args<Options<paths[P]["get"]>>): Promise<Blob>;
}

export function verifyWebhook(
  rawBody: string | Uint8Array,
  headers: Headers | Record<string, string | string[] | undefined>,
  secret: string,
): Schemas["WebhookDelivery"];

export type { Schemas };
