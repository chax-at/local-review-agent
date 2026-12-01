import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock fs so pollCycle's temp-dir cleanup doesn't touch the real filesystem.
vi.mock('fs', () => ({
  existsSync: vi.fn().mockReturnValue(false),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  rmSync: vi.fn(),
  readFileSync: vi.fn(),
}));

import { PollerService } from '../../src/poller/poller.service';
import { REVIEW_SKIPPED_MARKER, buildReviewSkippedComment, findMergePrReason } from '../../src/poller/review-skip';
import { reviewCommitMarker } from '../../src/reviewer/review-marker';
import type { IActivity } from '../../src/provider/provider.types';
import type { IPrState } from '../../src/types';

const MARKERS = ['main to release merge'];

describe('findMergePrReason', () => {
  const pr = { title: 'Add export', description: 'Adds the export list.', sourceBranch: 'feature/export' };

  it('returns null for a normal PR', () => {
    expect(findMergePrReason(pr, MARKERS)).toBeNull();
  });

  it.each(['main', 'master'])('finds a PR that comes from %s', (sourceBranch) => {
    expect(findMergePrReason({ ...pr, sourceBranch }, MARKERS)).toContain(sourceBranch);
  });

  it('finds the marker text in the title, case-insensitive', () => {
    expect(findMergePrReason({ ...pr, title: 'Main to Release merge 2026-11' }, MARKERS)).not.toBeNull();
  });

  it('finds the marker text in the description', () => {
    expect(findMergePrReason({ ...pr, description: 'This is a main to release merge.' }, MARKERS)).not.toBeNull();
  });

  it('does not treat a branch that only starts with main as the main branch', () => {
    expect(findMergePrReason({ ...pr, sourceBranch: 'main-menu-fix' }, MARKERS)).toBeNull();
  });
});

describe('auto-review of merge PRs', () => {
  const basePr = {
    id: 7,
    title: 'Add export',
    description: '',
    draft: false,
    authorUsername: 'human',
    sourceBranch: 'feature-7',
    sourceCommit: 'commit-7',
    targetBranch: 'release',
    reviewerUsernames: [] as string[],
  };

  const setup = (
    pr: typeof basePr,
    opts: {
      commitCount?: number;
      comments?: Array<{ text: string; authorUsername: string }>;
      maxCommits?: number;
      activities?: IActivity[];
      /** false: the repo has no config file. */
      configured?: boolean;
    },
  ) => {
    const git = {
      resetFetchMemo: vi.fn(),
      cloneOrFetch: vi.fn(),
      countCommits: vi.fn().mockReturnValue(opts.commitCount ?? 3),
      getFileFromBranch: vi.fn().mockReturnValue(null),
    };
    const reviewer = { reviewPr: vi.fn().mockResolvedValue(undefined) };
    const provider = {
      listProjects: vi.fn().mockResolvedValue([{ key: 'P' }]),
      listRepos: vi.fn().mockResolvedValue([{ slug: 'r' }]),
      getOpenPullRequests: vi.fn().mockResolvedValue([pr]),
      getLatestCommitTimestampMs: vi.fn().mockResolvedValue(Date.now()),
      getActivities: vi.fn().mockResolvedValue(opts.activities ?? []),
      getComment: vi.fn().mockResolvedValue(null),
      getComments: vi.fn().mockResolvedValue(opts.comments ?? []),
      postGeneralComment: vi.fn().mockResolvedValue(1),
      replyToComment: vi.fn().mockResolvedValue(undefined),
    };
    const carrotConfig = {
      clearCache: vi.fn(),
      resetCycleCarrotGaps: vi.fn(),
      getCycleCarrotGaps: vi.fn().mockReturnValue({ missingFile: [], invalidFile: [] }),
      getConfig: vi
        .fn()
        .mockResolvedValue(
          opts.configured === false ? null : { prReview: true, rulesFiles: [], generateFixPrompts: false },
        ),
    };
    const router = {
      route: vi.fn().mockResolvedValue({ tool: 'ignore', message: '', reasoning: 'test' }),
      firstAvailableLlm: undefined,
    };
    const state = {
      pruneStale: vi.fn(),
      load: vi.fn(),
      save: vi.fn(),
      getPrState: vi.fn().mockReturnValue(undefined),
      setPrState: vi.fn(),
    };
    const poller = new PollerService(
      provider as never,
      state as never,
      reviewer as never,
      carrotConfig as never,
      git as never,
      router as never,
      'carrot',
      1000,
      () => {},
      null,
      { markers: MARKERS, maxCommits: opts.maxCommits ?? 100 },
    );
    const run = (): Promise<void> => (poller as unknown as { pollCycle(): Promise<void> }).pollCycle();
    return { run, git, reviewer, provider, state, router };
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reviews a normal PR that is under the commit limit', async () => {
    const { run, reviewer, provider } = setup(basePr, { commitCount: 100 });
    await run();
    expect(reviewer.reviewPr).toHaveBeenCalledTimes(1);
    expect(provider.postGeneralComment).not.toHaveBeenCalled();
  });

  it('skips a PR from the main branch without a comment and without a commit count', async () => {
    const { run, reviewer, provider, git, state } = setup({ ...basePr, sourceBranch: 'master' }, { commitCount: 500 });
    await run();
    expect(reviewer.reviewPr).not.toHaveBeenCalled();
    expect(provider.postGeneralComment).not.toHaveBeenCalled();
    expect(git.countCommits).not.toHaveBeenCalled();
    // The commit is recorded as handled, so the next cycle does not look at the PR again.
    expect(state.setPrState).toHaveBeenCalledWith(
      'P/r',
      '7',
      expect.objectContaining({ lastReviewedCommit: 'commit-7' }),
    );
  });

  it('skips a PR from a merge branch that carries the marker text, without a comment', async () => {
    const pr = { ...basePr, sourceBranch: 'merge/master-into-release', description: 'Main to release merge.' };
    const { run, reviewer, provider } = setup(pr, { commitCount: 500 });
    await run();
    expect(reviewer.reviewPr).not.toHaveBeenCalled();
    expect(provider.postGeneralComment).not.toHaveBeenCalled();
  });

  it('posts one comment instead of a review when the PR is over the commit limit', async () => {
    const { run, reviewer, provider, git, state } = setup(basePr, { commitCount: 101 });
    await run();
    expect(git.countCommits).toHaveBeenCalledWith('P', 'r', 'release', 'feature-7');
    expect(reviewer.reviewPr).not.toHaveBeenCalled();
    expect(provider.postGeneralComment).toHaveBeenCalledTimes(1);
    const text = provider.postGeneralComment.mock.calls[0][3] as string;
    expect(text).toContain('101 commits');
    expect(text).toContain('mention me in a comment');
    expect(text).toContain(REVIEW_SKIPPED_MARKER);
    expect(state.setPrState).toHaveBeenCalledWith(
      'P/r',
      '7',
      expect.objectContaining({ lastReviewedCommit: 'commit-7' }),
    );
  });

  it('does not post the comment again when the PR already has it (lost local state)', async () => {
    const comments = [{ text: buildReviewSkippedComment(101, 100), authorUsername: 'carrot' }];
    const { run, reviewer, provider } = setup(basePr, { commitCount: 101, comments });
    await run();
    expect(reviewer.reviewPr).not.toHaveBeenCalled();
    expect(provider.postGeneralComment).not.toHaveBeenCalled();
  });

  it('ignores the hidden marker in a comment of another user', async () => {
    const comments = [{ text: REVIEW_SKIPPED_MARKER, authorUsername: 'human' }];
    const { run, provider } = setup(basePr, { commitCount: 101, comments });
    await run();
    expect(provider.postGeneralComment).toHaveBeenCalledTimes(1);
  });

  it('posts no comment when a mention review of this commit is already on the PR', async () => {
    const comments = [{ text: `Review summary ${reviewCommitMarker('commit-7')}`, authorUsername: 'carrot' }];
    const { run, reviewer, provider } = setup(basePr, { commitCount: 101, comments });
    await run();
    expect(reviewer.reviewPr).not.toHaveBeenCalled();
    expect(provider.postGeneralComment).not.toHaveBeenCalled();
  });

  it('counts a failed comment post as a failed attempt and keeps the mentions of the cycle', async () => {
    const mention: IActivity = {
      id: 100,
      comment: { id: 100, text: '@carrot thanks', authorUsername: 'human', replies: [] },
    };
    const { run, reviewer, provider, state, router } = setup(basePr, { commitCount: 101, activities: [mention] });
    provider.postGeneralComment.mockResolvedValue(null);
    await run();
    expect(router.route).toHaveBeenCalledTimes(1);
    expect(reviewer.reviewPr).not.toHaveBeenCalled();
    // Not recorded as handled: the next cycle tries the comment again, and does not dispatch the mention again.
    const written = state.setPrState.mock.calls.map((call) => call[2] as IPrState);
    expect(written.every((s) => s.lastReviewedCommit === '')).toBe(true);
    expect(written.some((s) => s.processedMentionIds?.includes(100))).toBe(true);
    expect(written.at(-1)).toEqual(expect.objectContaining({ reviewFailures: 1 }));
  });

  it('counts a failed read of the PR comments as a failed attempt', async () => {
    const { run, reviewer, provider, state } = setup(basePr, { commitCount: 101 });
    provider.getComments.mockRejectedValue(new Error('provider down'));
    await run();
    expect(reviewer.reviewPr).not.toHaveBeenCalled();
    expect(state.setPrState).toHaveBeenCalledWith(
      'P/r',
      '7',
      expect.objectContaining({ lastReviewedCommit: '', reviewFailures: 1 }),
    );
  });

  it('still dispatches a mention on a PR that it does not auto-review', async () => {
    const mention: IActivity = {
      id: 100,
      comment: { id: 100, text: '@carrot review', authorUsername: 'human', replies: [] },
    };
    const { run, reviewer, router } = setup({ ...basePr, sourceBranch: 'master' }, { activities: [mention] });
    router.route.mockResolvedValue({ tool: 'review', message: 'review', reasoning: 'test' });
    await run();
    expect(reviewer.reviewPr).toHaveBeenCalledTimes(1);
  });

  describe('in a repo without a config file, with the bot as reviewer', () => {
    const reviewerPr = { ...basePr, reviewerUsernames: ['carrot'] };

    it('reviews a PR over the commit limit, because nobody could ask by mention', async () => {
      const { run, reviewer, provider, git } = setup(reviewerPr, { commitCount: 500, configured: false });
      await run();
      expect(git.countCommits).not.toHaveBeenCalled();
      expect(provider.postGeneralComment).not.toHaveBeenCalled();
      expect(reviewer.reviewPr).toHaveBeenCalledTimes(1);
    });

    it('still skips a PR from the main branch', async () => {
      const { run, reviewer } = setup({ ...reviewerPr, sourceBranch: 'main' }, { configured: false });
      await run();
      expect(reviewer.reviewPr).not.toHaveBeenCalled();
    });
  });

  it('reviews when the fetch of the repository fails', async () => {
    const { run, reviewer, git } = setup(basePr, {});
    git.cloneOrFetch.mockImplementation(() => {
      throw new Error('fetch failed');
    });
    await run();
    expect(reviewer.reviewPr).toHaveBeenCalledTimes(1);
  });

  it('reviews when the commit limit is turned off', async () => {
    const { run, reviewer, git } = setup(basePr, { commitCount: 500, maxCommits: 0 });
    await run();
    expect(git.countCommits).not.toHaveBeenCalled();
    expect(reviewer.reviewPr).toHaveBeenCalledTimes(1);
  });

  it('reviews when the commit count is not a number', async () => {
    const { run, reviewer, provider } = setup(basePr, { commitCount: Number.NaN });
    await run();
    expect(reviewer.reviewPr).toHaveBeenCalledTimes(1);
    expect(provider.postGeneralComment).not.toHaveBeenCalled();
  });

  it('reviews when the commit count fails', async () => {
    const { run, reviewer, git, provider } = setup(basePr, {});
    git.countCommits.mockImplementation(() => {
      throw new Error('unknown revision');
    });
    await run();
    expect(reviewer.reviewPr).toHaveBeenCalledTimes(1);
    expect(provider.postGeneralComment).not.toHaveBeenCalled();
  });
});
