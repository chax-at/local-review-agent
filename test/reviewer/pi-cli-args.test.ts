import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('child_process', () => ({
  spawnSync: vi.fn(),
  execFileSync: vi.fn(),
  execSync: vi.fn(),
}));

import { spawnSync } from 'child_process';
import { PiService } from '../../src/reviewer/pi.service';

const spawnSyncMock = spawnSync as unknown as ReturnType<typeof vi.fn>;

const assistantEnd = JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '{"findings":[],"results":[]}' }] },
});

describe('pi command line and container environment', () => {
  let repoDir: string;
  let runScripts: string[];
  // A .env written for pi 0.x still names the old provider ID.
  const pi = new PiService(
    'gpt-6.2-sol',
    'azure-openai-responses',
    1000,
    'lgr-pi-runner:latest',
    'az-key',
    'https://x.openai.azure.com/openai/v1',
  );

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-cli-args-'));
    runScripts = [];
    spawnSyncMock.mockReset();
    // The "container" records the script it would run and writes a valid model response.
    spawnSyncMock.mockImplementation((_cmd: string, args: string[]) => {
      const workspace = args.find((a) => a.endsWith(':/workspace'))!.replace(/:\/workspace$/, '');
      runScripts.push(fs.readFileSync(path.join(workspace, 'run.sh'), 'utf-8'));
      fs.writeFileSync(path.join(workspace, 'lgr-pi-out.log'), `${assistantEnd}\n`);
      return { status: 0, stdout: '', stderr: '' };
    });
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  const runs: Array<[string, () => unknown]> = [
    ['reviewBatch', () => pi.reviewBatch(['diff'])],
    ['verifyFindings', () => pi.verifyFindings([{ index: 0, filePath: 'a.ts', line: 1, comment: 'x' }], repoDir)],
    ['fix', () => pi.fix('diff', repoDir, 'fix it')],
    ['implement', () => pi.implement(repoDir, '# ticket')],
  ];

  it.each(runs)('%s calls pi with the renamed provider and without project resources', (_name, run) => {
    run();

    expect(runScripts).toHaveLength(1);
    expect(runScripts[0]).toContain('pi --mode json --provider azure --model gpt-6.2-sol --no-session --no-approve');
  });

  it('keeps a provider ID that pi did not rename', () => {
    new PiService('claude-fable-5-2', 'anthropic', 1000, 'lgr-pi-runner:latest', 'k', '').reviewBatch(['diff']);

    expect(runScripts[0]).toContain('--provider anthropic --model claude-fable-5-2');
  });

  it('passes the Azure credentials and turns off the network activity of pi itself', () => {
    pi.reviewBatch(['diff']);

    expect(spawnSyncMock.mock.calls[0][1]).toEqual(
      expect.arrayContaining([
        'AZURE_OPENAI_API_KEY=az-key',
        'AZURE_OPENAI_BASE_URL=https://x.openai.azure.com/openai/v1',
        'PI_OFFLINE=1',
      ]),
    );
  });
});
