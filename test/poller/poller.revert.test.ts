import { describe, it, expect, vi } from 'vitest';
import { PollerService } from '../../src/poller/poller.service';

describe('revert of a commit', () => {
  it('shows the git error text in the PR comment when the revert fails', async () => {
    const git = {
      execGit: vi.fn().mockImplementationOnce(() => {
        throw new Error('Command failed: git revert --no-edit abc1234\nerror: could not revert abc1234');
      }),
    };
    const provider = { postGeneralComment: vi.fn().mockResolvedValue(1) };
    const poller = new PollerService(
      provider as never,
      {} as never,
      {} as never,
      {} as never,
      git as never,
      {} as never,
      'carrot',
      1000,
      () => {},
    );

    const result = await (poller as unknown as { doRevert(...args: unknown[]): Promise<string> }).doRevert(
      'P',
      'r',
      5,
      'feature',
      '/repo',
      'abc1234def',
    );

    expect(git.execGit).toHaveBeenLastCalledWith(['revert', '--abort'], expect.any(Object));
    expect(provider.postGeneralComment.mock.calls[0][3]).toContain('could not revert abc1234');
    expect(result).toContain('Cannot revert `abc1234`');
  });
});
