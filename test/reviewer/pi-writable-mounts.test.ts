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

/** The `-v host:container[:ro]` values of the first `docker run` call. */
const volumeArgs = (): string[] => {
  const args = spawnSyncMock.mock.calls[0][1] as string[];
  return args.filter((_, i) => args[i - 1] === '-v');
};

describe('containers that change a clone get its .git directory read-only', () => {
  let repoDir: string;
  const pi = new PiService('model', 'anthropic', 1000, 'lgr-pi-runner:latest', 'key', '');

  beforeEach(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-mounts-test-'));
    spawnSyncMock.mockReset();
    // The "container" writes its log file, so the run does not wait for a missing file.
    spawnSyncMock.mockImplementation((_cmd: string, args: string[]) => {
      const workspace = args.find((a) => a.endsWith(':/workspace'))!.replace(/:\/workspace$/, '');
      fs.writeFileSync(path.join(workspace, 'lgr-pi-out.log'), '');
      return { status: 0, stdout: '', stderr: '' };
    });
  });

  afterEach(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  const runs: Array<[string, () => unknown]> = [
    ['runLint', () => pi.runLint(repoDir, 'lint')],
    ['fix', () => pi.fix('diff', repoDir, 'fix it')],
    ['implement', () => pi.implement(repoDir, '# ticket')],
  ];

  it.each(runs)('%s', (_name, run) => {
    try {
      run();
    } catch {
      // An empty log is no model response. The docker arguments are already recorded.
    }
    expect(volumeArgs()).toEqual(
      expect.arrayContaining([`${repoDir}:/repo`, `${path.join(repoDir, '.git')}:/repo/.git:ro`]),
    );
  });
});
