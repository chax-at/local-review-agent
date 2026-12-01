import { describe, it, expect, beforeEach } from 'vitest';
import {
  type Context,
  ROOT_CONTEXT,
  type Span,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Tracer,
} from '@opentelemetry/api';
import {
  TracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import { TailSamplingSpanProcessor } from '../../src/instrumentation/tail-sampling-span-processor';

const REMOTE_PARENT = trace.setSpanContext(ROOT_CONTEXT, {
  traceId: '0af7651916cd43dd8448eb211c80319c',
  spanId: 'b7ad6b7169203331',
  traceFlags: TraceFlags.SAMPLED,
  isRemote: true,
});

const withParent = (span: Span): Context => trace.setSpan(ROOT_CONTEXT, span);

const endWithError = (span: Span): void => {
  span.setStatus({ code: SpanStatusCode.ERROR });
  span.end();
};

describe('TailSamplingSpanProcessor', () => {
  let exporter: InMemorySpanExporter;
  let provider: TracerProvider;
  let tracer: Tracer;

  const useProcessor = (exportProcessor: SpanProcessor, sampleRatio: number): void => {
    provider = new TracerProvider({
      spanProcessors: [new TailSamplingSpanProcessor(exportProcessor, sampleRatio)],
    });
    tracer = provider.getTracer('test');
  };

  const useRecordingProcessor = (): { endedNames: string[]; calls: string[] } => {
    const endedNames: string[] = [];
    const calls: string[] = [];
    useProcessor(
      {
        onStart: () => {},
        onEnd: (span) => endedNames.push(span.name),
        forceFlush: async () => {
          calls.push('forceFlush');
        },
        shutdown: async () => {
          calls.push('shutdown');
        },
      },
      0,
    );
    return { endedNames, calls };
  };

  const endChildren = (count: number, parent: Span): void => {
    for (let i = 0; i < count; i++) {
      tracer.startSpan('child', {}, withParent(parent)).end();
    }
  };

  const endFailedSpan = (name: string, parent: Span): void => {
    endWithError(tracer.startSpan(name, {}, withParent(parent)));
  };

  const startTracesWithChildren = (traceCount: number, childCount: number): Span[] => {
    const roots = Array.from({ length: traceCount }, () => tracer.startSpan('root'));
    roots.forEach((root) => endChildren(childCount, root));
    return roots;
  };

  const exportedNames = (): string[] =>
    exporter
      .getFinishedSpans()
      .map((span) => span.name)
      .sort();

  beforeEach(() => {
    // Ratio 0: only the traces with an error are exported
    exporter = new InMemorySpanExporter();
    useProcessor(new SimpleSpanProcessor({ exporter }), 0);
  });

  it('drops a trace without an error', () => {
    const root = tracer.startSpan('root');
    tracer.startSpan('child', {}, withParent(root)).end();
    root.end();

    expect(exportedNames()).toEqual([]);
  });

  it('exports the whole trace when a child has an error', () => {
    const root = tracer.startSpan('root');
    tracer.startSpan('child', {}, withParent(root)).end();
    endFailedSpan('failingChild', root);
    root.end();

    expect(exportedNames()).toEqual(['child', 'failingChild', 'root']);
  });

  it('ignores the error status of an HTTP client call with a 4xx answer', () => {
    const undiciTracer = provider.getTracer('@opentelemetry/instrumentation-undici');
    const root = tracer.startSpan('root');
    endWithError(undiciTracer.startSpan('GET', { attributes: { 'http.response.status_code': 404 } }, withParent(root)));
    root.end();

    expect(exportedNames()).toEqual([]);
  });

  it('exports the trace of an HTTP client call with a 5xx answer or a network error', () => {
    const undiciTracer = provider.getTracer('@opentelemetry/instrumentation-undici');
    const serverErrorRoot = tracer.startSpan('serverErrorRoot');
    endWithError(
      undiciTracer.startSpan('GET', { attributes: { 'http.response.status_code': 503 } }, withParent(serverErrorRoot)),
    );
    serverErrorRoot.end();
    const networkErrorRoot = tracer.startSpan('networkErrorRoot');
    endWithError(undiciTracer.startSpan('POST', {}, withParent(networkErrorRoot)));
    networkErrorRoot.end();

    expect(exportedNames()).toEqual(['GET', 'POST', 'networkErrorRoot', 'serverErrorRoot']);
  });

  it('exports a trace without an error when the ratio is 1', () => {
    useProcessor(new SimpleSpanProcessor({ exporter }), 1);
    const root = tracer.startSpan('root');
    tracer.startSpan('child', {}, withParent(root)).end();
    root.end();

    expect(exportedNames()).toEqual(['child', 'root']);
  });

  it('exports a failed trace from its first error span on, before the root ends', () => {
    const reviewRoot = tracer.startSpan('reviewRoot');
    tracer.startSpan('child', {}, withParent(reviewRoot)).end();
    endFailedSpan('failingChild', reviewRoot);
    const otherRoot = tracer.startSpan('otherRoot');
    tracer.startSpan('otherChild', {}, withParent(otherRoot)).end();

    expect(exportedNames()).toEqual(['child', 'failingChild']);

    tracer.startSpan('laterChild', {}, withParent(reviewRoot)).end();
    reviewRoot.end();
    otherRoot.end();
    expect(exportedNames()).toEqual(['child', 'failingChild', 'laterChild', 'reviewRoot']);
  });

  it('exports a span that ends after the root of a failed trace', () => {
    const root = tracer.startSpan('root');
    const lateChild = tracer.startSpan('lateChild', {}, withParent(root));
    endWithError(root);
    lateChild.end();

    expect(exportedNames()).toEqual(['lateChild', 'root']);
  });

  it('drops a span that ends after the root of a trace without an error', () => {
    const root = tracer.startSpan('root');
    const lateChild = tracer.startSpan('lateChild', {}, withParent(root));
    root.end();
    lateChild.end();

    expect(exportedNames()).toEqual([]);
  });

  it('exports a trace that only fails after its root has ended from the error span on', () => {
    const root = tracer.startSpan('root');
    root.end();
    tracer.startSpan('childBeforeError', {}, withParent(root)).end();
    endFailedSpan('failingChild', root);
    tracer.startSpan('childAfterError', {}, withParent(root)).end();

    expect(exportedNames()).toEqual(['childAfterError', 'failingChild']);
  });

  it('ignores an HTTP client call with a 4xx answer that ends after the root', () => {
    const undiciTracer = provider.getTracer('@opentelemetry/instrumentation-undici');
    const root = tracer.startSpan('root');
    root.end();
    endWithError(undiciTracer.startSpan('GET', { attributes: { 'http.response.status_code': 404 } }, withParent(root)));
    tracer.startSpan('childAfterCall', {}, withParent(root)).end();

    expect(exportedNames()).toEqual([]);
  });

  it('remembers the last 1000 failed traces for the spans that end after the root', () => {
    const roots = Array.from({ length: 1001 }, () => {
      const root = tracer.startSpan('root');
      endWithError(root);
      return root;
    });
    exporter.reset();

    tracer.startSpan('lateChildOfTrace1', {}, withParent(roots[0])).end();
    tracer.startSpan('lateChildOfTrace2', {}, withParent(roots[1])).end();
    tracer.startSpan('lateChildOfTrace1001', {}, withParent(roots[1000])).end();

    expect(exportedNames()).toEqual(['lateChildOfTrace1001', 'lateChildOfTrace2']);
  });

  it('buffers at most 1000 spans of a trace but exports its first error span and its root above the limit', () => {
    const root = tracer.startSpan('root');
    endChildren(1500, root);
    endFailedSpan('firstFailingChild', root);
    endFailedSpan('laterFailingChild', root);
    root.end();

    const names = exportedNames();
    expect(names).toHaveLength(1002);
    expect(names).toContain('firstFailingChild');
    expect(names).not.toContain('laterFailingChild');
    expect(names).toContain('root');
  });

  it('exports at most 1000 spans of a failed trace, plus its root', () => {
    const root = tracer.startSpan('root');
    endFailedSpan('failingChild', root);
    endChildren(1500, root);
    root.end();

    // The failing child and 999 children fill the limit of 1000
    const names = exportedNames();
    expect(names).toHaveLength(1001);
    expect(names).toContain('root');
  });

  it('exports at most 1000 spans of a failed trace, also after its root has ended', () => {
    const root = tracer.startSpan('root');
    endWithError(root);
    endChildren(1500, root);

    // The root and 999 children fill the limit of 1000
    expect(exportedNames()).toHaveLength(1000);
  });

  it('buffers at most 20000 spans of all traces together', () => {
    // The first 20 traces fill the buffer, so the children of the last trace are dropped
    const roots = startTracesWithChildren(21, 1000);
    endFailedSpan('failingChild', roots[20]);
    roots[20].end();
    expect(exportedNames()).toEqual(['failingChild', 'root']);

    // The trace before it is exported with its 1000 buffered children, which frees their places in the buffer
    exporter.reset();
    endFailedSpan('failingChild', roots[19]);
    roots[19].end();
    expect(exportedNames()).toHaveLength(1002);

    exporter.reset();
    const nextRoot = tracer.startSpan('nextRoot');
    tracer.startSpan('child', {}, withParent(nextRoot)).end();
    endFailedSpan('failingChild', nextRoot);
    nextRoot.end();
    expect(exportedNames()).toEqual(['child', 'failingChild', 'nextRoot']);
  });

  it('frees the buffered spans of a trace that ends without an error, and no more than these', () => {
    startTracesWithChildren(20, 1000).forEach((root) => root.end());

    // The buffer is empty again and still takes 20000 spans: the children of the last trace are dropped
    const roots = startTracesWithChildren(21, 1000);
    endFailedSpan('failingChild', roots[0]);
    roots[0].end();
    expect(exportedNames()).toHaveLength(1002);

    exporter.reset();
    endFailedSpan('failingChild', roots[20]);
    roots[20].end();
    expect(exportedNames()).toEqual(['failingChild', 'root']);
  });

  it('still counts the local roots that are dropped above the limit', () => {
    const roots = Array.from({ length: 11 }, () => tracer.startSpan('root', {}, REMOTE_PARENT));
    endChildren(1000, roots[0]);
    // Above the limit: dropped, but the last root still closes the trace
    roots.forEach((root) => root.end());

    // An open trace would export its 1000 buffered children with this error span
    endFailedSpan('lateError', roots[0]);

    expect(exportedNames()).toEqual(['lateError']);
  });

  it('drops the buffered spans of a trace without an error on shutdown', async () => {
    const { endedNames } = useRecordingProcessor();
    const reviewRoot = tracer.startSpan('reviewRoot');
    endFailedSpan('failingChild', reviewRoot);
    const otherRoot = tracer.startSpan('otherRoot');
    tracer.startSpan('otherChild', {}, withParent(otherRoot)).end();

    await provider.shutdown();
    // A trace that is still buffered would export its child with this error span
    endFailedSpan('lateFailingChild', otherRoot);

    expect(endedNames).toEqual(['failingChild', 'lateFailingChild']);
  });

  it('passes force flush and shutdown on to the export processor', async () => {
    const { calls } = useRecordingProcessor();

    await provider.forceFlush();
    await provider.shutdown();

    expect(calls).toEqual(['forceFlush', 'shutdown']);
  });

  it('waits for all local roots of a remote trace', () => {
    const firstRoot = tracer.startSpan('firstRoot', {}, REMOTE_PARENT);
    const secondRoot = tracer.startSpan('secondRoot', {}, REMOTE_PARENT);
    tracer.startSpan('firstChild', {}, withParent(firstRoot)).end();
    firstRoot.end();
    endWithError(secondRoot);

    expect(exportedNames()).toEqual(['firstChild', 'firstRoot', 'secondRoot']);
  });
});
