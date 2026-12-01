import { Context, ROOT_CONTEXT, SpanStatusCode } from '@opentelemetry/api';
import {
  ReadableSpan,
  SamplingDecision,
  Span,
  SpanProcessor,
  TraceIdRatioBasedSampler,
} from '@opentelemetry/sdk-trace';
import { ATTR_HTTP_RESPONSE_STATUS_CODE } from '@opentelemetry/semantic-conventions';

// Limits the memory and the size of a long trace (e.g. a poll cycle over many repos). Above the limit, only the first
// error span and the local roots of a failed trace are exported. A dropped local root still closes its trace.
const MAX_SPANS_PER_TRACE = 1000;
// Limits the memory of all traces together (e.g. several runs that are open at the same time)
const MAX_BUFFERED_SPANS = 20_000;
// A span can end after the last local root of its trace (e.g. an HTTP call that is not awaited). The last failed
// traces are kept with their span count, so that such a span is still exported.
const MAX_REMEMBERED_FAILED_TRACES = 1000;

// The undici instrumentation marks every HTTP call with a 4xx answer as error, also the expected ones (e.g. the 404
// for a repo without a .carrot.jsonc). Server errors (5xx) and network errors still count, and a failed run logs an
// error, which marks its root span.
const UNDICI_SCOPE = '@opentelemetry/instrumentation-undici';

interface IPendingTrace {
  // The spans that ended before the first error span. A failed trace exports its spans when they end.
  bufferedSpans: ReadableSpan[];
  // Buffered and exported spans
  keptSpanCount: number;
  hasError: boolean;
  // A trace can have more than one local root (e.g. several spans with the same remote parent)
  openLocalRoots: number;
}

/**
 * Exports a trace if its trace id is in the sample ratio or if one of its spans has the error status.
 * The error status is only known when a span ends, therefore the spans of the other traces are buffered: the first
 * error span exports them, and from then on each span of the trace is exported when it ends. A trace whose local roots
 * end without an error is dropped.
 */
export class TailSamplingSpanProcessor implements SpanProcessor {
  private readonly ratioSampler: TraceIdRatioBasedSampler;

  private readonly pendingTraces = new Map<string, IPendingTrace>();

  private readonly keptSpanCountByFailedTraceId = new Map<string, number>();

  private bufferedSpanCount = 0;

  constructor(
    private readonly exportProcessor: SpanProcessor,
    sampleRatio: number,
  ) {
    this.ratioSampler = new TraceIdRatioBasedSampler(sampleRatio);
  }

  public onStart(span: Span, parentContext: Context): void {
    const { traceId } = span.spanContext();
    if (TailSamplingSpanProcessor.isLocalRoot(span) && !this.isInSampleRatio(traceId)) {
      this.openLocalRoot(traceId);
    }
    this.exportProcessor.onStart(span, parentContext);
  }

  public onEnd(span: ReadableSpan): void {
    const { traceId } = span.spanContext();
    const isError = TailSamplingSpanProcessor.isError(span);
    const pendingTrace = this.pendingTraces.get(traceId);
    if (!pendingTrace) {
      // The trace is in the sample ratio, or the span ended after the last local root of its trace
      if (this.isInSampleRatio(traceId) || this.keepLateSpan(traceId, isError)) {
        this.exportProcessor.onEnd(span);
      }
      return;
    }

    const isLocalRoot = TailSamplingSpanProcessor.isLocalRoot(span);
    const isFirstError = isError && !pendingTrace.hasError;
    if (isFirstError) {
      pendingTrace.hasError = true;
      this.releaseBufferedSpans(pendingTrace).forEach((bufferedSpan) => this.exportProcessor.onEnd(bufferedSpan));
    }
    if (pendingTrace.hasError) {
      this.exportSpan(span, pendingTrace, isFirstError || isLocalRoot);
    } else {
      this.bufferSpan(span, pendingTrace);
    }
    if (isLocalRoot) {
      this.closeLocalRoot(traceId, pendingTrace);
    }
  }

  public async forceFlush(): Promise<void> {
    return this.exportProcessor.forceFlush();
  }

  public async shutdown(): Promise<void> {
    this.pendingTraces.clear();
    this.bufferedSpanCount = 0;
    return this.exportProcessor.shutdown();
  }

  private openLocalRoot(traceId: string): void {
    const pendingTrace = this.pendingTraces.get(traceId) ?? {
      bufferedSpans: [],
      keptSpanCount: 0,
      hasError: false,
      openLocalRoots: 0,
    };
    pendingTrace.openLocalRoots++;
    this.pendingTraces.set(traceId, pendingTrace);
  }

  private exportSpan(span: ReadableSpan, pendingTrace: IPendingTrace, isExportedAboveLimit: boolean): void {
    if (pendingTrace.keptSpanCount >= MAX_SPANS_PER_TRACE && !isExportedAboveLimit) {
      return;
    }
    pendingTrace.keptSpanCount++;
    this.exportProcessor.onEnd(span);
  }

  private bufferSpan(span: ReadableSpan, pendingTrace: IPendingTrace): void {
    if (pendingTrace.keptSpanCount >= MAX_SPANS_PER_TRACE || this.bufferedSpanCount >= MAX_BUFFERED_SPANS) {
      return;
    }
    pendingTrace.keptSpanCount++;
    pendingTrace.bufferedSpans.push(span);
    this.bufferedSpanCount++;
  }

  private releaseBufferedSpans(pendingTrace: IPendingTrace): ReadableSpan[] {
    const { bufferedSpans } = pendingTrace;
    pendingTrace.bufferedSpans = [];
    this.bufferedSpanCount -= bufferedSpans.length;
    return bufferedSpans;
  }

  private closeLocalRoot(traceId: string, pendingTrace: IPendingTrace): void {
    pendingTrace.openLocalRoots--;
    if (pendingTrace.openLocalRoots > 0) {
      return;
    }
    this.pendingTraces.delete(traceId);
    this.releaseBufferedSpans(pendingTrace);
    if (pendingTrace.hasError) {
      this.rememberFailedTrace(traceId, pendingTrace.keptSpanCount);
    }
  }

  /**
   * A span that ends after the last local root of its trace is exported if the trace failed, also if the trace fails
   * only by this span, and it counts for the limit of the trace.
   */
  private keepLateSpan(traceId: string, isError: boolean): boolean {
    const keptSpanCount = this.keptSpanCountByFailedTraceId.get(traceId) ?? (isError ? 0 : undefined);
    if (keptSpanCount === undefined || keptSpanCount >= MAX_SPANS_PER_TRACE) {
      return false;
    }
    this.rememberFailedTrace(traceId, keptSpanCount + 1);
    return true;
  }

  private rememberFailedTrace(traceId: string, keptSpanCount: number): void {
    this.keptSpanCountByFailedTraceId.set(traceId, keptSpanCount);
    if (this.keptSpanCountByFailedTraceId.size > MAX_REMEMBERED_FAILED_TRACES) {
      // A Map keeps the insertion order: the first id is the oldest
      const [oldestTraceId] = this.keptSpanCountByFailedTraceId.keys();
      this.keptSpanCountByFailedTraceId.delete(oldestTraceId);
    }
  }

  private isInSampleRatio(traceId: string): boolean {
    return this.ratioSampler.shouldSample(ROOT_CONTEXT, traceId).decision === SamplingDecision.RECORD_AND_SAMPLED;
  }

  private static isError(span: ReadableSpan): boolean {
    if (span.status.code !== SpanStatusCode.ERROR) {
      return false;
    }
    if (span.instrumentationScope.name !== UNDICI_SCOPE) {
      return true;
    }
    const statusCode = span.attributes[ATTR_HTTP_RESPONSE_STATUS_CODE];
    return typeof statusCode !== 'number' || statusCode >= 500;
  }

  private static isLocalRoot(span: ReadableSpan): boolean {
    return !span.parentSpanContext || span.parentSpanContext.isRemote === true;
  }
}
