import { describe, it, expect, afterEach } from 'vitest';
import LogSink from '@chax-at/log-sink';
import { logs } from '@opentelemetry/api';
import { InMemoryLogRecordExporter, LoggerProvider, SimpleLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { configureLogSink } from '../../src/log/logsink.init';

describe('configureLogSink', () => {
  afterEach(() => {
    LogSink.reset();
    logs.disable();
  });

  it('sends a log to the logger provider that the OpenTelemetry SDK registers', async () => {
    const exporter = new InMemoryLogRecordExporter();
    logs.setGlobalLoggerProvider(new LoggerProvider({ processors: [new SimpleLogRecordProcessor({ exporter })] }));

    await configureLogSink();
    LogSink.error('PR #1: review failed', 'reviewer');

    await expect
      .poll(() => exporter.getFinishedLogRecords().map((record) => record.body))
      .toEqual(['PR #1: review failed']);
  });
});
