import { AsyncLocalStorage } from 'node:async_hooks'
import {
  context,
  logs,
  SeverityNumber,
  SpanKind as OtelSpanKind,
  SpanStatusCode,
  trace,
  type Span as OtelSpan,
} from 'basalt-server/telemetry'
import { errorName, scrubText, severityFor, toLogAttributes, type LogSeverity } from './otel-format'

// The server's span and log vocabulary over the OpenTelemetry API that basalt-server/telemetry registers
// (src/index.ts starts it). What this module adds is the privacy rule of this service: every attribute, status message
// and log body passes through otel-format.ts, which drops sensitive keys and scrubs address-shaped text, so a call
// site that gets it wrong still cannot ship mail content. A span records an error by type only.
//
// Not used, on purpose: the AI SDK's own `experimental_telemetry`, which records prompts and outputs — mail content
// must never reach a span.
//
// Without a registered provider (dev, tests) the API records nothing; the records built here are still observable
// through `_test`, which is what makes the redaction testable without a collector. Counters travel as named
// structured log events (log.ts's `event`): the dashboards and alerts are ClickStack tiles over spans and logs.

const SCOPE = 'email-gateway'

type AttrValue = string | number | boolean
export type SpanAttributes = Record<string, AttrValue | null | undefined>

// ── IDs ──────────────────────────────────────────────────────────────────────

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Derive a 32-hex OTel trace id from a job id when it is UUID-shaped (dashes stripped), so a
 * job's trace joins its `jobs` row on a value that already exists. Any other id gets a fresh
 * random trace id.
 */
export function traceIdFromJobId(jobId: string): string {
  const hex = jobId.replace(/-/g, '').toLowerCase()
  return /^[0-9a-f]{32}$/.test(hex) ? hex : newTraceId()
}

function newTraceId(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(16)))
}

function newSpanId(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(8)))
}

const nowMs = (): number => performance.timeOrigin + performance.now()

// ── Span ─────────────────────────────────────────────────────────────────────

export type SpanKind = 'internal' | 'server' | 'client'
const KIND: Record<SpanKind, OtelSpanKind> = {
  internal: OtelSpanKind.INTERNAL,
  server: OtelSpanKind.SERVER,
  client: OtelSpanKind.CLIENT,
}

export type StatusCode = 'unset' | 'ok' | 'error'

export interface Span {
  readonly traceId: string
  readonly spanId: string
  setName(name: string): void
  setAttributes(attrs: SpanAttributes): void
  setStatus(code: StatusCode, message?: string): void
  recordException(err: unknown): void
  addEvent(name: string, attrs?: SpanAttributes): void
  end(attrs?: SpanAttributes): void
}

interface SpanEventData {
  name: string
  timeMs: number
  attributes: Record<string, AttrValue>
}

interface InternalSpanData {
  otel: OtelSpan
  traceId: string
  spanId: string
  parentSpanId: string | undefined
  name: string
  kind: SpanKind
  attributes: Record<string, AttrValue>
  statusCode: StatusCode
  statusMessage: string | undefined
  events: SpanEventData[]
  ended: boolean
}

const currentSpan = new AsyncLocalStorage<InternalSpanData>()
const publicSpans = new WeakMap<InternalSpanData, Span>()
const spanData = new WeakMap<Span, InternalSpanData>()

const NOOP_SPAN: Span = {
  traceId: '',
  spanId: '',
  setName() {},
  setAttributes() {},
  setStatus() {},
  recordException() {},
  addEvent() {},
  end() {},
}

function createSpanData(
  name: string,
  kind: SpanKind,
  attrs?: SpanAttributes,
  explicitTraceId?: string,
): InternalSpanData {
  const parent = currentSpan.getStore()
  // An explicit trace id starts a root of that trace; the API only takes a parent context, so the root is parented
  // on a synthetic remote span of the trace and carries no parent in its record.
  const parentContext = explicitTraceId
    ? trace.setSpanContext(context.active(), {
        traceId: explicitTraceId,
        spanId: newSpanId(),
        traceFlags: 1,
        isRemote: true,
      })
    : parent
      ? trace.setSpan(context.active(), parent.otel)
      : context.active()
  const attributes = toLogAttributes({ ...attrs })
  const otel = trace
    .getTracer(SCOPE)
    .startSpan(name, { kind: KIND[kind], startTime: nowMs() }, parentContext)
  // Only a recording span of a registered provider carries ids of its own; without one the ids are made here, so
  // parent and child still link in dev and in tests.
  const own = otel.isRecording() ? otel.spanContext() : undefined
  return {
    otel,
    traceId: own?.traceId ?? explicitTraceId ?? parent?.traceId ?? newTraceId(),
    spanId: own?.spanId ?? newSpanId(),
    parentSpanId: explicitTraceId ? undefined : parent?.spanId,
    name,
    kind,
    attributes,
    statusCode: 'unset',
    statusMessage: undefined,
    events: [],
    ended: false,
  }
}

function toPublicSpan(data: InternalSpanData): Span {
  const cached = publicSpans.get(data)
  if (cached) return cached
  const span: Span = {
    traceId: data.traceId,
    spanId: data.spanId,
    setName(name: string): void {
      data.name = name
    },
    setAttributes(attrs: SpanAttributes): void {
      Object.assign(data.attributes, toLogAttributes({ ...attrs }))
    },
    setStatus(code: StatusCode, message?: string): void {
      data.statusCode = code
      if (message) data.statusMessage = scrubText(message)
    },
    // The type only — never `exception.message` or a stacktrace, which can echo the mail
    // being handled. Debug detail lives in the (console) logs, not on spans.
    recordException(err: unknown): void {
      data.events.push({
        name: 'exception',
        timeMs: nowMs(),
        attributes: { 'exception.type': errorName(err) },
      })
    },
    addEvent(name: string, attrs?: SpanAttributes): void {
      data.events.push({ name, timeMs: nowMs(), attributes: toLogAttributes({ ...attrs }) })
    },
    end(attrs?: SpanAttributes): void {
      if (data.ended) return
      if (attrs) span.setAttributes(attrs)
      data.ended = true
      exportSpan(data)
    },
  }
  publicSpans.set(data, span)
  spanData.set(span, data)
  return span
}

/** The currently active span (via `withSpan`/`withRootSpan`/`activateSpan`), or a no-op span. */
export function getActiveSpan(): Span {
  const data = currentSpan.getStore()
  return data ? toPublicSpan(data) : NOOP_SPAN
}

async function runInSpan<T>(data: InternalSpanData, fn: (span: Span) => Promise<T>): Promise<T> {
  const span = toPublicSpan(data)
  return currentSpan.run(data, async () => {
    try {
      const result = await fn(span)
      if (data.statusCode === 'unset') span.setStatus('ok')
      return result
    } catch (err) {
      // A callback that already described its own failure (status error set) keeps that
      // description — the way for a span whose error text must not be recorded.
      if (data.statusCode !== 'error') {
        span.setStatus('error', errorName(err))
        span.recordException(err)
      }
      throw err
    } finally {
      span.end()
    }
  })
}

/**
 * Run `fn` inside a new child span (parent = whatever span is currently active). Ends the
 * span on settle either way, marking error status + recording the exception on a throw
 * (unless `fn` already set an error status itself), which it then re-throws — this wraps a
 * step, it does not swallow its failure.
 */
export function withSpan<T>(
  name: string,
  attrs: SpanAttributes,
  fn: (span: Span) => Promise<T>,
  kind: SpanKind = 'internal',
): Promise<T> {
  return runInSpan(createSpanData(name, kind, attrs), fn)
}

/**
 * Run `fn` inside a new ROOT span with an explicit trace id (see `traceIdFromJobId`). A
 * status the callback sets itself is kept; otherwise ok on return, error on a throw.
 */
export function withRootSpan<T>(
  params: {
    traceId: string
    name: string
    attrs?: SpanAttributes
    kind?: SpanKind
  },
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const data = createSpanData(params.name, params.kind ?? 'internal', params.attrs, params.traceId)
  return runInSpan(data, fn)
}

/**
 * A span that is not bound to a callback — for lifecycle hooks (Elysia's onRequest /
 * onAfterResponse) where start and end happen in different functions. The caller must
 * `end()` it; call `activateSpan` to make it the active span for the rest of the async
 * flow so spans and logs created below it link to it.
 */
export function startSpan(
  name: string,
  attrs: SpanAttributes = {},
  kind: SpanKind = 'internal',
): Span {
  return toPublicSpan(createSpanData(name, kind, attrs))
}

/**
 * Make `span` the active span for the remainder of the current async flow (`enterWith`).
 * Verified on Bun against Elysia's onRequest hook: the store follows the request's own
 * continuation and does not leak into other requests or timers.
 */
export function activateSpan(span: Span): void {
  const data = spanData.get(span)
  if (data) currentSpan.enterWith(data)
}

// ── Records and hand-off to the OpenTelemetry API ────────────────────────────

export interface SpanRecord {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: SpanKind
  attributes: Record<string, AttrValue>
  status: { code: StatusCode; message?: string }
  events?: Array<{ name: string; attributes: Record<string, AttrValue> }>
}

export interface LogRecord {
  body: string
  severity: LogSeverity
  attributes: Record<string, AttrValue>
  traceId?: string
  spanId?: string
}

/** Test-only observers — fire on every span/log record built, whether or not a provider is registered. */
let spanHook: ((record: SpanRecord) => void) | null = null
let logHook: ((record: LogRecord) => void) | null = null

function spanRecord(data: InternalSpanData): SpanRecord {
  return {
    traceId: data.traceId,
    spanId: data.spanId,
    ...(data.parentSpanId ? { parentSpanId: data.parentSpanId } : {}),
    name: data.name,
    kind: data.kind,
    attributes: data.attributes,
    status: {
      code: data.statusCode,
      ...(data.statusMessage ? { message: data.statusMessage } : {}),
    },
    ...(data.events.length
      ? { events: data.events.map((e) => ({ name: e.name, attributes: e.attributes })) }
      : {}),
  }
}

const STATUS: Record<Exclude<StatusCode, 'unset'>, SpanStatusCode> = {
  ok: SpanStatusCode.OK,
  error: SpanStatusCode.ERROR,
}

function exportSpan(data: InternalSpanData): void {
  try {
    spanHook?.(spanRecord(data))
    const { otel } = data
    otel.updateName(data.name)
    otel.setAttributes(data.attributes)
    for (const event of data.events) otel.addEvent(event.name, event.attributes, event.timeMs)
    if (data.statusCode !== 'unset') {
      otel.setStatus({
        code: STATUS[data.statusCode],
        ...(data.statusMessage ? { message: data.statusMessage } : {}),
      })
    }
    otel.end(nowMs())
  } catch (err) {
    console.warn('[otel] failed to export span:', err)
  }
}

const SEVERITY: Record<LogSeverity, { number: SeverityNumber; text: string }> = {
  info: { number: SeverityNumber.INFO, text: 'INFO' },
  warn: { number: SeverityNumber.WARN, text: 'WARN' },
  error: { number: SeverityNumber.ERROR, text: 'ERROR' },
}

/**
 * Emits one log record, linked to the active span so the line is reachable from its trace.
 * `body` is the event name or log message, the fields travel as attributes. Severity is
 * classified from the name/fields unless the caller states it. Never throws and never blocks.
 */
export function emitOtelLog(
  body: string,
  fields: Record<string, unknown>,
  severity: LogSeverity = severityFor(body, fields),
): void {
  try {
    const active = currentSpan.getStore()
    const record: LogRecord = {
      body: scrubText(body),
      severity,
      attributes: toLogAttributes(fields),
      ...(active ? { traceId: active.traceId, spanId: active.spanId } : {}),
    }
    logHook?.(record)
    logs.getLogger(SCOPE).emit({
      severityNumber: SEVERITY[severity].number,
      severityText: SEVERITY[severity].text,
      body: record.body,
      attributes: record.attributes,
      context: active ? trace.setSpan(context.active(), active.otel) : context.active(),
    })
  } catch (err) {
    console.warn('[otel] failed to emit log record:', err)
  }
}

// ── Test-only seam ───────────────────────────────────────────────────────────
// Tests observe the real span/log records built by the real code path, with no provider registered.
// oxlint-disable-next-line no-underscore-dangle -- established test-seam name, imported by the tests
export const _test = {
  /** Collect every span and log record built until `stop()`. */
  capture(): { spans: SpanRecord[]; logs: LogRecord[]; stop: () => void } {
    const spans: SpanRecord[] = []
    const logRecords: LogRecord[] = []
    spanHook = (record) => spans.push(record)
    logHook = (record) => logRecords.push(record)
    return {
      spans,
      logs: logRecords,
      stop: () => {
        spanHook = null
        logHook = null
      },
    }
  },
}
