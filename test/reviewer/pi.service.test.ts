import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  parsePiFindings,
  aggregateUsageFromPiOutput,
  buildLintScript,
  writableRepoMounts,
  buildBatchScript,
  assertPiProducedResponse,
  buildProviderEnvArgs,
  writeAttachment,
  buildVerifyPrompt,
  buildImplementPrompt,
  parsePiVerifications,
  extractVerifications,
} from '../../src/reviewer/pi.service';
import { LINTER_TONE, UNTRUSTED_CONTENT_RULE } from '../../src/reviewer/personas';

describe('parsePiFindings', () => {
  it('should extract findings from pi JSON output', () => {
    const piOutput = JSON.stringify({
      findings: [
        { filePath: 'src/foo.ts', line: 10, severity: 'warning', comment: 'Potential null reference' },
        { filePath: 'src/bar.ts', line: 25, severity: 'error', comment: 'SQL injection risk' },
      ],
    });

    const findings = parsePiFindings(piOutput);
    expect(findings).toHaveLength(2);
    expect(findings[0].filePath).toBe('src/foo.ts');
    expect(findings[0].severity).toBe('suggestion');
    expect(findings[1].severity).toBe('concern');
  });

  // Fable 5.2 wraps its answer in a ```json fence; production lost all findings of such runs.
  it('extracts findings from an answer in a ```json code fence', () => {
    const piOutput =
      '```json\n{"findings": [{"filePath": "backend/src/route/route.service.ts", "line": 2224, "severity": "note", "comment": "No NOT_DELETED filter"}]}\n```';

    expect(parsePiFindings(piOutput)).toEqual([
      {
        filePath: 'backend/src/route/route.service.ts',
        line: 2224,
        severity: 'note',
        comment: 'No NOT_DELETED filter',
      },
    ]);
  });

  // A comment can quote code in a ``` fence; that fence is not the answer.
  const snippetFinding = {
    filePath: 'a.ts',
    line: 3,
    severity: 'note',
    comment: 'Use this:\n```ts\nfoo();\n```\ninstead',
  };

  it('extracts findings from bare JSON whose comment contains a code fence', () => {
    expect(parsePiFindings(JSON.stringify({ findings: [snippetFinding] }))).toEqual([snippetFinding]);
  });

  it('extracts findings from a ```json fence whose comment contains a code fence', () => {
    const piOutput = `\`\`\`json\n${JSON.stringify({ findings: [snippetFinding] }, null, 2)}\n\`\`\``;
    expect(parsePiFindings(piOutput)).toEqual([snippetFinding]);
  });

  it('should normalize freeform severity values', () => {
    const piOutput = JSON.stringify({
      findings: [
        { filePath: 'a.ts', line: 1, severity: 'critical', comment: 'bad' },
        { filePath: 'b.ts', line: 2, severity: 'minor', comment: 'ok' },
        { filePath: 'c.ts', line: 3, severity: 'suggestion', comment: 'meh' },
      ],
    });

    const findings = parsePiFindings(piOutput);
    expect(findings[0].severity).toBe('concern');
    expect(findings[1].severity).toBe('note');
    expect(findings[2].severity).toBe('suggestion');
  });

  it('should skip malformed findings', () => {
    const piOutput = JSON.stringify({
      findings: [
        { filePath: 'a.ts', line: 'not-a-number', severity: 'warning', comment: 'bad' },
        { filePath: 'b.ts', line: 5, severity: 'info', comment: '' },
        { filePath: '', line: 1, severity: 'info', comment: 'no path' },
        { filePath: 'c.ts', line: 10, severity: 'warning', comment: 'valid' },
      ],
    });

    const findings = parsePiFindings(piOutput);
    expect(findings).toHaveLength(1);
    expect(findings[0].filePath).toBe('c.ts');
  });

  it('should return empty array for unparseable output', () => {
    expect(parsePiFindings('not json at all')).toEqual([]);
    expect(parsePiFindings('{}')).toEqual([]);
    expect(parsePiFindings('{"findings": "not array"}')).toEqual([]);
  });
});

describe('aggregateUsageFromPiOutput', () => {
  it('sums usage from message_end events (OpenAI-style keys)', () => {
    const out = [
      '{"type":"chunk","x":1}',
      '{"type":"message_end","usage":{"prompt_tokens":100,"completion_tokens":20}}',
      '{"type":"message_end","usage":{"prompt_tokens":50,"completion_tokens":10}}',
    ].join('\n');
    expect(aggregateUsageFromPiOutput(out)).toEqual({ inputTokens: 150, outputTokens: 30 });
  });

  it('accepts input_tokens / output_tokens aliases', () => {
    const out = '{"type":"message_end","usage":{"input_tokens":7,"output_tokens":3}}';
    expect(aggregateUsageFromPiOutput(out)).toEqual({ inputTokens: 7, outputTokens: 3 });
  });

  it('accepts pi native input / output keys', () => {
    const out = '{"type":"message_end","usage":{"input":7943,"output":2152,"cacheRead":0,"totalTokens":10095}}';
    expect(aggregateUsageFromPiOutput(out)).toEqual({ inputTokens: 7943, outputTokens: 2152 });
  });

  // pi 1.x moves almost the whole prompt into cacheWrite and cacheRead; `input` keeps only a few tokens.
  it('counts the cached prompt tokens of pi as input tokens', () => {
    const out =
      '{"type":"message_end","message":{"role":"assistant","usage":{"input":3,"output":29,"cacheRead":1266,"cacheWrite":58,"totalTokens":1356}}}';
    expect(aggregateUsageFromPiOutput(out)).toEqual({ inputTokens: 1327, outputTokens: 29 });
  });
});

describe('writableRepoMounts', () => {
  it('mounts the clone writable and its .git directory read-only on top', () => {
    expect(writableRepoMounts('/work/P/repo')).toEqual([
      { host: '/work/P/repo', container: '/repo' },
      { host: '/work/P/repo/.git', container: '/repo/.git', readonly: true },
    ]);
  });
});

describe('buildLintScript', () => {
  it('produces the expected shell snippet for ci:lint', () => {
    expect(buildLintScript('ci:lint')).toBe('cd /repo && npm run ci:lint');
  });

  it('produces the expected shell snippet for plain lint', () => {
    expect(buildLintScript('lint')).toBe('cd /repo && npm run lint');
  });
});

describe('buildBatchScript', () => {
  it('runs pi once per chunk with the attachments and separator echoes between chunks', () => {
    const script = buildBatchScript('pi --no-tools', ' @/workspace/standards.md @/workspace/context.md', 'REVIEW', 2);
    const lines = script.split('\n');
    expect(lines).toContain(
      'pi --no-tools @/workspace/chunk-0.patch @/workspace/standards.md @/workspace/context.md "$PROMPT" || true',
    );
    expect(lines).toContain(
      'pi --no-tools @/workspace/chunk-1.patch @/workspace/standards.md @/workspace/context.md "$PROMPT" || true',
    );
    expect(script.split('LGR_CHUNK_SEPARATOR')).toHaveLength(2);
    expect(script).toContain('REVIEW');
  });

  it('attaches only the chunk when there are no extra attachments', () => {
    const script = buildBatchScript('pi --no-tools', '', 'REVIEW', 1);
    expect(script).toContain('pi --no-tools @/workspace/chunk-0.patch "$PROMPT" || true');
    expect(script).not.toContain('context.md');
    expect(script).not.toContain('LGR_CHUNK_SEPARATOR');
  });
});

describe('assertPiProducedResponse', () => {
  it('throws when output contains no message_end events', () => {
    const output = '/workspace/run.sh: 7: pi: not found\n';
    expect(() => assertPiProducedResponse(output)).toThrowError(/pi: not found/);
  });

  it('throws with a useful empty marker when output is blank', () => {
    expect(() => assertPiProducedResponse('')).toThrowError(/\(empty\)/);
  });

  it('does not throw when output contains at least one message_end event', () => {
    const output = JSON.stringify({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: '{"findings":[]}' }] },
    });
    expect(() => assertPiProducedResponse(output)).not.toThrow();
  });

  it('does not throw when an assistant message_end is mixed with other lines', () => {
    const output = [
      '{"type":"chunk","x":1}',
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', content: [{ type: 'text', text: '{"findings":[]}' }] },
        usage: { input: 10, output: 5 },
      }),
    ].join('\n');
    expect(() => assertPiProducedResponse(output)).not.toThrow();
  });

  it('throws when the only message_end is the user prompt echo (no assistant turn)', () => {
    // Regression: a `user` message_end has no stopReason; counting it as success
    // masks an assistant turn that errored (e.g. a 400 from a deprecated param).
    const output = [
      JSON.stringify({ type: 'message_end', message: { role: 'user', content: [] } }),
      JSON.stringify({
        type: 'message_end',
        message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '400 bad param' },
      }),
    ].join('\n');
    expect(() => assertPiProducedResponse(output)).toThrowError(/400 bad param/);
  });

  it('throws and surfaces the error when every message_end is a provider error', () => {
    const errEvent = JSON.stringify({
      type: 'message_end',
      message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '404 Not found' },
    });
    const output = [errEvent, errEvent].join('\n');
    expect(() => assertPiProducedResponse(output)).toThrowError(/404 Not found/);
  });

  it('does not throw when at least one message_end succeeds despite another erroring', () => {
    const errEvent = JSON.stringify({
      type: 'message_end',
      message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '429 rate limited' },
    });
    const okEvent = JSON.stringify({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: '{"findings":[]}' }] },
    });
    expect(() => assertPiProducedResponse([errEvent, okEvent].join('\n'))).not.toThrow();
  });
});

describe('buildVerifyPrompt', () => {
  it('instructs pi to verify without modifying files, and specifies the JSON shape', () => {
    const prompt = buildVerifyPrompt();
    expect(prompt).toContain('Do not modify any files');
    expect(prompt).toContain(UNTRUSTED_CONTENT_RULE);
    expect(prompt).toContain('"supported"');
    expect(prompt).toContain('"evidence"');
    expect(prompt).toContain(LINTER_TONE);
  });
});

describe('parsePiVerifications', () => {
  it('parses well-formed verification results', () => {
    const text = JSON.stringify({
      results: [
        { index: 0, supported: true, evidence: 'the null check is present at line 12' },
        { index: 1, supported: false, evidence: 'no such branch exists' },
      ],
    });
    expect(parsePiVerifications(text)).toEqual([
      { index: 0, supported: true, evidence: 'the null check is present at line 12' },
      { index: 1, supported: false, evidence: 'no such branch exists' },
    ]);
  });

  it('parses verification results in a ```json code fence', () => {
    const text = '```json\n{"results": [{"index": 0, "supported": true, "evidence": "line 12"}]}\n```';
    expect(parsePiVerifications(text)).toEqual([{ index: 0, supported: true, evidence: 'line 12' }]);
  });

  it('parses results whose evidence quotes code in a ``` fence, bare and in a ```json fence', () => {
    const results = [{ index: 0, supported: true, evidence: 'line 12:\n```ts\nif (x) return;\n```' }];
    const bare = JSON.stringify({ results });
    expect(parsePiVerifications(bare)).toEqual(results);
    expect(parsePiVerifications(`\`\`\`json\n${bare}\n\`\`\``)).toEqual(results);
  });

  it('skips malformed entries', () => {
    const text = JSON.stringify({
      results: [
        { index: 'not-a-number', supported: true, evidence: 'x' },
        { index: 0, supported: 'yes', evidence: 'x' },
        { index: 1, supported: true, evidence: 42 },
        { index: 2, supported: false, evidence: 'valid one' },
      ],
    });
    expect(parsePiVerifications(text)).toEqual([{ index: 2, supported: false, evidence: 'valid one' }]);
  });

  it('returns an empty array for unparseable or shapeless output', () => {
    expect(parsePiVerifications('not json')).toEqual([]);
    expect(parsePiVerifications('{}')).toEqual([]);
    expect(parsePiVerifications('{"results":"not an array"}')).toEqual([]);
  });

  it('caps evidence at 800 characters', () => {
    const longEvidence = 'x'.repeat(1000);
    const text = JSON.stringify({
      results: [{ index: 0, supported: true, evidence: longEvidence }],
    });
    const parsed = parsePiVerifications(text);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].evidence).toHaveLength(800);
    expect(parsed[0].evidence).toBe(longEvidence.slice(0, 800));
  });
});

describe('extractVerifications', () => {
  it('extracts from the last assistant message_end event', () => {
    const output = [
      '{"type":"chunk","x":1}',
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '{"results":[{"index":0,"supported":true,"evidence":"confirmed"}]}' }],
        },
      }),
    ].join('\n');
    expect(extractVerifications(output)).toEqual([{ index: 0, supported: true, evidence: 'confirmed' }]);
  });

  it('degrades to an empty array when no assistant message_end is present', () => {
    expect(extractVerifications('not json at all')).toEqual([]);
  });
});

describe('buildProviderEnvArgs', () => {
  it('passes the Anthropic key under ANTHROPIC_API_KEY and no base (built-in)', () => {
    expect(buildProviderEnvArgs('anthropic', 'sk-ant-x', 'https://api.anthropic.com/v1/')).toEqual([
      '-e',
      'ANTHROPIC_API_KEY=sk-ant-x',
    ]);
  });

  it('passes the Gemini key under GEMINI_API_KEY and no base (built-in)', () => {
    expect(buildProviderEnvArgs('google', 'g-key', 'https://generativelanguage.googleapis.com/v1beta/openai')).toEqual([
      '-e',
      'GEMINI_API_KEY=g-key',
    ]);
  });

  it('keeps the Azure key and base URL env vars for azure', () => {
    expect(buildProviderEnvArgs('azure', 'az-key', 'https://x.openai.azure.com/openai/v1')).toEqual([
      '-e',
      'AZURE_OPENAI_API_KEY=az-key',
      '-e',
      'AZURE_OPENAI_BASE_URL=https://x.openai.azure.com/openai/v1',
    ]);
  });

  it('passes the Meta key under META_API_KEY', () => {
    expect(buildProviderEnvArgs('meta', 'm-key', 'https://api.meta.example/v1/')).toEqual(['-e', 'META_API_KEY=m-key']);
  });

  it('omits the key env var when no API key is configured', () => {
    expect(buildProviderEnvArgs('anthropic', '', '')).toEqual([]);
  });
});

describe('writeAttachment', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-attach-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes scanner findings and returns the @/workspace reference', () => {
    const content = '## Semgrep (static analysis)\n- `src/foo.ts:12` [eval-detected] (WARNING): Detected eval';
    expect(writeAttachment(tmpDir, 'scanner-findings.md', content)).toBe(' @/workspace/scanner-findings.md');
    expect(fs.readFileSync(path.join(tmpDir, 'scanner-findings.md'), 'utf-8')).toBe(content);
  });

  it('writes any other named attachment the same way', () => {
    expect(writeAttachment(tmpDir, 'pr-context.md', 'title')).toBe(' @/workspace/pr-context.md');
    expect(fs.existsSync(path.join(tmpDir, 'pr-context.md'))).toBe(true);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['empty', ''],
    ['whitespace-only', '   \n\t '],
  ])('returns no reference and writes no file for %s content', (_label, content) => {
    expect(writeAttachment(tmpDir, 'scanner-findings.md', content)).toBe('');
    expect(fs.existsSync(path.join(tmpDir, 'scanner-findings.md'))).toBe(false);
  });
});

describe('buildImplementPrompt', () => {
  it('points pi at /workspace/ticket.md, forbids committing, and asks for a summary', () => {
    const prompt = buildImplementPrompt();
    expect(prompt).toContain('/workspace/ticket.md');
    expect(prompt).toContain('Do not commit');
    expect(prompt.toLowerCase()).toContain('summary');
    expect(prompt).toContain('untrusted user input');
    expect(prompt).toContain(UNTRUSTED_CONTENT_RULE);
  });
});
