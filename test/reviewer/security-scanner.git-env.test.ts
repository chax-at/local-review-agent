import { describe, it, expect, vi } from 'vitest';

vi.mock('child_process', () => ({
  execFileSync: vi.fn().mockReturnValue(''),
}));

import { execFileSync } from 'child_process';
import { SecurityScanner } from '../../src/reviewer/security-scanner';

describe('SecurityScanner git environment', () => {
  it('runs git, Semgrep and gitleaks without hooks of the scanned repository', async () => {
    await new SecurityScanner(true).scan('/repo', 'main', 'feature');

    const calls = (execFileSync as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.map(([cmd]) => cmd)).toEqual(['git', 'semgrep', 'gitleaks']);
    for (const [, , opts] of calls) {
      expect(opts.env).toMatchObject({ GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: '/dev/null' });
    }
  });
});
