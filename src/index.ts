/**
 * @rello-platform/sentry-init
 *
 * Single source of truth for Sentry init across the Rello ecosystem.
 * Consumers bring their own Sentry SDK (@sentry/nextjs for Next.js apps,
 * @sentry/node for Express) and call `initSentry(Sentry, { repo })`.
 *
 * What this package enforces fleet-wide:
 *   - `SENTRY_DSN` gate: if absent, init is a no-op (local dev stays quiet).
 *   - Env-aware `tracesSampleRate`: production=0.1, staging=1.0, dev=0.0.
 *   - One cleaner for everything that leaves the process (errors, ordinary
 *     requests, their spans, breadcrumbs):
 *       - request headers keep only content-type, content-length and
 *         user-agent; cookies, request bodies and query strings are removed;
 *         every address is cut at "?" and "#"; a part of a path that looks
 *         like a token becomes "[token]";
 *       - emails, phone numbers and PII-keyed fields (email/phone/name/
 *         firstName/lastName/mobile/fullName/displayName) are redacted;
 *       - local variables of stack frames are removed; the lines of code
 *         around an error stay.
 *     If the cleaning itself fails, the event is dropped, not sent.
 *   - Standard tag set: at minimum `repo: <slug>` so dashboard slices are
 *     uniform across 13 services.
 *
 * Drift becomes mechanically impossible: there is exactly one scrubber
 * and exactly one sample-rate table. Upgrading the platform's PII policy
 * means bumping this package's version and re-installing, not grepping
 * 13 repos.
 */

export interface SentryInitOptions {
  /**
   * Canonical repo identifier. Use platform slugs where they exist
   * ("rello", "milo-engine", "harvest-home", etc.) — this becomes the
   * `repo` tag on every event for fleet-wide dashboard filtering.
   */
  repo: string;

  /**
   * Override environment. Defaults to `process.env.SENTRY_ENVIRONMENT`,
   * falling back to "development". Accepted values for sample-rate
   * selection: "production", "staging", anything else → dev rate.
   */
  environment?: string;

  /**
   * Additional tags to merge into `initialScope.tags` alongside `repo`.
   * Keep values non-PII (don't put `tenantId` here if tenants are
   * customer-identifying; a hash is fine).
   */
  extraTags?: Record<string, string>;

  /**
   * Override the DSN resolution. Defaults to `process.env.SENTRY_DSN`.
   * Useful for multi-project setups where a repo routes events to a
   * different Sentry project than the env-var default.
   */
  dsn?: string;
}

/**
 * Minimal duck-typed shape both @sentry/nextjs and @sentry/node satisfy.
 * The package does not import either SDK — consumers pass their own.
 */
export interface SentryLike {
  init(options: Record<string, unknown>): void;
}

/**
 * Build the Sentry.init options object without actually calling init.
 * Exported for consumers who need to layer additional options (custom
 * integrations, tracesSampler, etc.) — spread this first, then override.
 */
export function buildSentryOptions(opts: SentryInitOptions): Record<string, unknown> {
  const environment =
    opts.environment ?? process.env.SENTRY_ENVIRONMENT ?? "development";
  const dsn = opts.dsn ?? process.env.SENTRY_DSN;

  return {
    dsn,
    environment,
    tracesSampleRate: resolveSampleRate(environment),
    beforeSend: scrubPiiBeforeSend,
    beforeSendTransaction: cleanEvent,
    beforeSendSpan: cleanSpan,
    beforeBreadcrumb: cleanBreadcrumb,
    initialScope: {
      tags: {
        repo: opts.repo,
        ...(opts.extraTags ?? {}),
      },
    },
  };
}

/**
 * Initialize Sentry with the platform-standard options. No-op if
 * `SENTRY_DSN` is absent (common in local dev) so consumers can call
 * this unconditionally at boot.
 */
export function initSentry(Sentry: SentryLike, opts: SentryInitOptions): void {
  const options = buildSentryOptions(opts);
  if (!options.dsn) return;
  Sentry.init(options);
}

// ---------------------------------------------------------------------------
// Sample-rate policy
// ---------------------------------------------------------------------------

export function resolveSampleRate(environment: string): number {
  if (environment === "production") return 0.1;
  if (environment === "staging") return 1.0;
  return 0.0;
}

// ---------------------------------------------------------------------------
// Cleaner
// ---------------------------------------------------------------------------

// E.164 (+15551234567) and common US-format phone numbers. Deliberately
// narrow to keep false positives (e.g., order IDs, timestamps) minimal.
const PHONE_RE =
  /(?:\+\d{10,15}|\(\d{3}\)\s?\d{3}[-.\s]\d{4}|\d{3}[-.\s]\d{3}[-.\s]\d{4})/g;

// Emails. Not RFC-complete but catches the shapes we'd actually log
// (alice@example.com, kelly.d.sansom+rello@gmail.com, etc.).
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

const PII_KEYS: ReadonlySet<string> = new Set([
  "email",
  "emailAddress",
  "phone",
  "phoneNumber",
  "mobile",
  "mobileNumber",
  "name",
  "firstName",
  "lastName",
  "fullName",
  "displayName",
  "customerEmail",
  "leadEmail",
  "agentEmail",
  "contactEmail",
]);

/** The only request and response headers that are ever sent. */
const ALLOWED_HEADERS: ReadonlySet<string> = new Set([
  "content-type",
  "content-length",
  "user-agent",
]);

// Keys that hold a query string or a fragment on their own.
const QUERY_KEYS: ReadonlySet<string> = new Set([
  "query_string",
  "http.query",
  "url.query",
  "http.fragment",
  "url.fragment",
]);

// Keys that carry a credential wherever they appear (extra, breadcrumb data).
const SECRET_KEY_RE =
  /^(?:(?:proxy-)?authorization|(?:set-)?cookie|x-(?:[a-z0-9]+-)*(?:api-?key|secret|token|key))$/i;

// `http.request.header.x_api_key` and friends, as span and trace attributes.
const HEADER_ATTRIBUTE_RE = /^(?:http\.)?(?:request|response)\.header\.(.+)$/i;

// Values that are an address as a whole.
const ADDRESS_KEYS: ReadonlySet<string> = new Set([
  "url",
  "url.full",
  "url.path",
  "http.url",
  "http.target",
  "http.route",
  "request_path",
  "referer",
  "referrer",
]);

// Names like "GET /path" or "GET https://host/path".
const NAME_KEYS: ReadonlySet<string> = new Set([
  "description",
  "transaction",
  "next.span_name",
]);
const HTTP_NAME_RE =
  /^((?:(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE) )?)((?:[a-z][a-z0-9+.-]*:\/\/|\/).*)$/is;

// Our own source around a stack frame: kept; emails and phones still scrubbed.
const SOURCE_KEYS: ReadonlySet<string> = new Set([
  "context_line",
  "pre_context",
  "post_context",
]);

// Where code lives. Query strings are cut; path parts are left alone, because
// source maps are matched on them.
const CODE_FILE_KEYS: ReadonlySet<string> = new Set([
  "filename",
  "abs_path",
  "code_file",
]);

const URL_IN_TEXT_RE = /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s"'<>`]+/gi;
const PATH_IN_TEXT_RE = /(^|[\s"'`(=:,])(\/(?!\/)[^\s"'<>`]*)/g;
const TRAILING_PUNCTUATION = ").,;:!'\"}";

// Path parts after these are sign-in, share or invitation tokens.
const TOKEN_PARENTS: ReadonlySet<string> = new Set([
  "c",
  "d",
  "verify",
  "invite",
]);
// A route template ("[token]", ":id", "{id}") is not a token.
const PLACEHOLDER_RE = /^(?:\[.*\]|:.*|\{.*\}|\*)$/;
const TOKEN_CHARS_RE = /^[A-Za-z0-9_\-.~%=+]+$/;
const WORD_RE =
  /^(?:[a-z]{1,20}|[A-Z][a-z]{1,19}|[A-Z]{1,12}|[a-z]{2,}(?:[A-Z][a-z]{2,})+|\d{1,8}|v\d{1,3}|\d{1,4}[a-z]{1,2})$/;
const TOKEN_MIN_LENGTH = 24;

export function scrubString(input: string): string {
  // Without an "@" there is no email, and the pattern is slow on a long string
  // that has none (a caller chooses the path and the user-agent).
  const noEmails = input.includes("@") ? input.replace(EMAIL_RE, "[email]") : input;
  return noEmails.replace(PHONE_RE, "[phone]");
}

function looksLikeToken(part: string): boolean {
  if (part.length < TOKEN_MIN_LENGTH || !TOKEN_CHARS_RE.test(part)) return false;
  return !part
    .split(/[-_.~]+/)
    .every((piece) => piece === "" || WORD_RE.test(piece));
}

function cleanPathPart(part: string, previous: string): string {
  if (part === "") return part;
  if (TOKEN_PARENTS.has(previous) && !PLACEHOLDER_RE.test(part)) return "[token]";
  let decoded = part;
  try {
    decoded = decodeURIComponent(part);
  } catch {
    // Not valid percent-encoding: look at it as it is.
  }
  const scrubbed = scrubString(decoded);
  if (scrubbed !== decoded) return scrubbed;
  return looksLikeToken(part) ? "[token]" : part;
}

/** Cut at "?" and "#", drop `user:password@`, and replace token path parts. */
function cleanAddress(value: string): string {
  const cut = value.split(/[?#]/, 1)[0];
  const absolute = /^([a-z][a-z0-9+.-]*:\/\/)([^/]*)(.*)$/is.exec(cut);
  const origin = absolute
    ? absolute[1] + absolute[2].slice(absolute[2].lastIndexOf("@") + 1)
    : "";
  const parts = (absolute ? absolute[3] : cut).split("/");
  return (
    origin +
    parts
      .map((part, i) => cleanPathPart(part, i > 0 ? parts[i - 1] : ""))
      .join("/")
  );
}

/** Clean an address found inside a sentence, keeping the punctuation after it. */
function cleanFound(found: string): string {
  let end = found.length;
  while (end > 0 && TRAILING_PUNCTUATION.includes(found[end - 1])) end--;
  return cleanAddress(found.slice(0, end)) + found.slice(end);
}

function cleanText(input: string): string {
  return scrubString(
    input
      .replace(URL_IN_TEXT_RE, cleanFound)
      .replace(
        PATH_IN_TEXT_RE,
        (_all, before: string, path: string) => before + cleanFound(path),
      ),
  );
}

function cleanStringAt(key: string, value: string): string {
  if (SOURCE_KEYS.has(key)) return scrubString(value);
  if (CODE_FILE_KEYS.has(key)) {
    const file = value.includes("://") ? value.split(/[?#]/, 1)[0] : value;
    return scrubString(file);
  }
  if (ADDRESS_KEYS.has(key)) return scrubString(cleanAddress(value));
  if (NAME_KEYS.has(key)) {
    const http = HTTP_NAME_RE.exec(value);
    if (http) return scrubString(http[1] + cleanAddress(http[2]));
  }
  return cleanText(value);
}

// Caps keep circular or enormous objects (a console.error of a whole client)
// from blowing the stack or stalling the request. What is past a cap is not
// sent at all.
const MAX_DEPTH = 16;
const MAX_EVENT_VALUES = 200_000;
const MAX_BREADCRUMB_VALUES = 5_000;

interface Walk {
  left: number;
  ancestors: Set<object>;
}

function allowedHeaders(headers: unknown, walk: Walk): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return out;
  for (const [header, value] of Object.entries(headers)) {
    if (ALLOWED_HEADERS.has(header.toLowerCase())) {
      out[header] = clean(value, header, walk, 0);
    }
  }
  return out;
}

/**
 * Returns a cleaned COPY. Nothing the caller passed is changed: the objects in
 * an event or a breadcrumb can be the app's own (a `console.error` argument).
 */
function clean(value: unknown, key: string, walk: Walk, depth: number): unknown {
  if (typeof value === "string") return cleanStringAt(key, value);
  if (typeof value === "bigint") return String(value);
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (value === null || typeof value !== "object") return value;
  if (depth > MAX_DEPTH || walk.left <= 0) return "[truncated]";
  if (walk.ancestors.has(value)) return "[circular]";
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return "[binary]";
  walk.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        walk.left--;
        return clean(item, key, walk, depth + 1);
      });
    }
    const toJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJson === "function") {
      return clean(toJson.call(value), key, walk, depth + 1);
    }
    const source = (
      value instanceof Error
        ? { ...value, name: value.name, message: value.message, stack: value.stack }
        : value
    ) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const childKey of Object.keys(source)) {
      walk.left--;
      const lower = childKey.toLowerCase();
      if (QUERY_KEYS.has(lower) || SECRET_KEY_RE.test(lower)) continue;
      if (lower === "cookies" || lower === "http.client_ip") continue;
      // Local variables of a stack frame.
      if (childKey === "vars" && key === "frames") continue;
      const header = HEADER_ATTRIBUTE_RE.exec(childKey);
      if (header && !ALLOWED_HEADERS.has(header[1].toLowerCase().replace(/_/g, "-"))) {
        continue;
      }
      const child = source[childKey];
      if (lower === "headers") {
        out[childKey] = allowedHeaders(child, walk);
      } else if (
        PII_KEYS.has(childKey) &&
        (typeof child === "string" || typeof child === "number")
      ) {
        out[childKey] = "[redacted]";
      } else {
        out[childKey] = clean(child, childKey, walk, depth + 1);
      }
    }
    return out;
  } finally {
    walk.ancestors.delete(value);
  }
}

function newWalk(left: number): Walk {
  return { left, ancestors: new Set() };
}

// Says that something was not sent. The error's own message is left out: it
// could quote the very data that was being cleaned.
function reportDropped(what: string, err: unknown): void {
  const kind = err instanceof Error ? err.constructor.name : typeof err;
  console.warn(`[sentry-init] ${what} not sent: cleaning it failed (${kind})`);
}

/**
 * `beforeSend` and `beforeSendTransaction`. Returns a cleaned copy of the
 * event, or `null` (the event is dropped) if the cleaning fails.
 */
export function cleanEvent<T extends object>(event: T): T | null {
  try {
    const { request, sdkProcessingMetadata, ...rest } = event as Record<string, unknown>;
    const walk = newWalk(MAX_EVENT_VALUES);
    const out = clean(rest, "", walk, 0) as Record<string, unknown>;
    if (request && typeof request === "object") {
      // Only these three. Body, cookies and query string never go.
      const { method, url, headers } = request as Record<string, unknown>;
      out.request = {
        ...(typeof method === "string" ? { method } : {}),
        ...(typeof url === "string" ? { url: cleanStringAt("url", url) } : {}),
        ...(headers ? { headers: allowedHeaders(headers, walk) } : {}),
      };
    }
    // The SDK's own working data: never sent, and it holds live scopes, so it
    // is not walked. The one part that reaches the envelope header is cleaned.
    if (sdkProcessingMetadata !== undefined) {
      const metadata = sdkProcessingMetadata as Record<string, unknown>;
      const context = metadata.dynamicSamplingContext as
        | Record<string, unknown>
        | undefined;
      out.sdkProcessingMetadata =
        typeof context?.transaction === "string"
          ? {
              ...metadata,
              dynamicSamplingContext: {
                ...context,
                transaction: cleanStringAt("transaction", context.transaction),
              },
            }
          : metadata;
    }
    return out as T;
  } catch (err) {
    reportDropped("an event was", err);
    return null;
  }
}

/** The `beforeSend` hook. Same cleaner as for ordinary requests. */
export const scrubPiiBeforeSend = cleanEvent;

/** `beforeBreadcrumb`. Returns `null` (no breadcrumb) if the cleaning fails. */
export function cleanBreadcrumb<T extends object>(breadcrumb: T): T | null {
  try {
    return clean(breadcrumb, "", newWalk(MAX_BREADCRUMB_VALUES), 0) as T;
  } catch (err) {
    reportDropped("a breadcrumb was", err);
    return null;
  }
}

/**
 * `beforeSendSpan`. The SDK does not let a span be dropped here, so a span that
 * cannot be cleaned keeps only its ids and times.
 */
export function cleanSpan<T extends object>(span: T): T {
  try {
    return clean(span, "", newWalk(MAX_EVENT_VALUES), 0) as T;
  } catch (err) {
    reportDropped("a span's details were", err);
    const { span_id, trace_id, parent_span_id, start_timestamp, timestamp } =
      span as Record<string, unknown>;
    return {
      span_id,
      trace_id,
      parent_span_id,
      start_timestamp,
      timestamp,
      data: {},
    } as T;
  }
}
