import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('fs', () => ({
  existsSync: vi.fn().mockReturnValue(false),
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  rmSync: vi.fn(),
  readFileSync: vi.fn(),
}));

import { MAX_AUTO_REVIEW_ATTEMPTS, MAX_MENTION_ATTEMPTS, PollerService } from '../../src/poller/poller.service';
import type { IActivity } from '../../src/provider/provider.types';
import type { IPrState } from '../../src/types';

const pr = {
  id: 8,
  draft: false,
  authorUsername: 'human',
  sourceBranch: 'feature-8',
  sourceCommit: 'commit-8',
  targetBranch: 'main',
};

const mentionActivity = (id: number): IActivity => ({
  id,
  comment: { id, text: '@bot check the branch', authorUsername: 'human', replies: [] },
});

/** A promise that never settles: the work that was running when the process died. */
const never = (): Promise<never> => new Promise<never>(() => {});

/**
 * One configured repo with one PR. Only what `save()` wrote survives a crash: `boot()` starts a new poller whose
 * in-memory state is a copy of that saved state, like a restarted container that loads state.json.
 */
const harness = (opts: { activities: IActivity[]; prReview: boolean }) => {
  let saved = new Map<string, IPrState>();
  const provider = {
    listProjects: vi.fn().mockResolvedValue([{ key: 'P' }]),
    listRepos: vi.fn().mockResolvedValue([{ slug: 'r' }]),
    getOpenPullRequests: vi.fn().mockResolvedValue([pr]),
    getLatestCommitTimestampMs: vi.fn().mockResolvedValue(Date.now()),
    getActivities: vi.fn(async () => [...opts.activities]),
    getComment: vi.fn().mockResolvedValue(null),
    getComments: vi.fn().mockResolvedValue([]),
    replyToComment: vi.fn().mockResolvedValue(undefined),
    postGeneralComment: vi.fn().mockResolvedValue(undefined),
  };
  const router = {
    route: vi.fn().mockResolvedValue({ tool: 'ignore', message: '', reasoning: 'test' }),
    firstAvailableLlm: undefined,
  };
  const reviewPr = vi.fn().mockResolvedValue('reviewed');

  const boot = (): (() => Promise<void>) => {
    const memory = new Map<string, IPrState>(structuredClone([...saved]));
    const state = {
      pruneStale: vi.fn(),
      load: vi.fn(),
      save: vi.fn(() => {
        saved = new Map(structuredClone([...memory]));
      }),
      getPrState: vi.fn((repoKey: string, prId: string) => memory.get(`${repoKey}#${prId}`)),
      setPrState: vi.fn((repoKey: string, prId: string, s: IPrState) => memory.set(`${repoKey}#${prId}`, s)),
    };
    const carrotConfig = {
      clearCache: vi.fn(),
      resetCycleCarrotGaps: vi.fn(),
      getCycleCarrotGaps: vi.fn().mockReturnValue({ missingFile: [], invalidFile: [] }),
      getConfig: vi.fn().mockResolvedValue({ prReview: opts.prReview, rulesFiles: [], generateFixPrompts: false }),
    };
    const poller = new PollerService(
      provider as never,
      state as never,
      { reviewPr } as never,
      carrotConfig as never,
      { resetFetchMemo: vi.fn(), getFileFromBranch: vi.fn().mockReturnValue(null) } as never,
      router as never,
      'bot',
      1000,
      () => {},
    );
    return () => (poller as unknown as { pollCycle(): Promise<void> }).pollCycle();
  };

  /** Starts a cycle on a fresh process and lets it die as soon as `hung` was called once more. */
  const crashDuring = async (hung: ReturnType<typeof vi.fn>): Promise<void> => {
    const callsBefore = hung.mock.calls.length;
    void boot()();
    await vi.waitFor(() => expect(hung.mock.calls.length).toBeGreaterThan(callsBefore));
  };

  const replies = (): Array<[number, string]> =>
    provider.replyToComment.mock.calls.map((c) => [c[3] as number, String(c[4])]);
  const savedPrState = (): IPrState | undefined => saved.get('P/r#8');
  return { provider, router, reviewPr, boot, crashDuring, replies, savedPrState };
};

describe('work that kills the process does not start again forever', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('gives up a mention after MAX_MENTION_ATTEMPTS crashes and tells the user once', async () => {
    const h = harness({ activities: [mentionActivity(100)], prReview: false });
    h.router.route.mockImplementation(never);

    for (let i = 0; i < MAX_MENTION_ATTEMPTS; i++) await h.crashDuring(h.router.route);
    await h.boot()();
    await h.boot()();

    expect(h.router.route).toHaveBeenCalledTimes(MAX_MENTION_ATTEMPTS);
    const failures = h.replies().filter(([, text]) => text.startsWith('❌'));
    expect(failures).toHaveLength(1);
    expect(failures[0][0]).toBe(100);
    expect(h.savedPrState()?.processedMentionIds).toEqual([100]);
    expect(h.savedPrState()?.mentionAttempts).toBeUndefined();
  });

  it('saves a finished mention at once, so a crash in the next mention does not repeat it', async () => {
    const h = harness({ activities: [mentionActivity(100), mentionActivity(101)], prReview: false });
    h.router.route.mockResolvedValueOnce({ tool: 'ignore', message: '', reasoning: 'test' }).mockImplementation(never);

    await h.crashDuring(h.router.route);
    await vi.waitFor(() => expect(h.router.route).toHaveBeenCalledTimes(2));
    await h.crashDuring(h.router.route);

    const onIt = h
      .replies()
      .filter(([, text]) => text.includes('On it'))
      .map(([id]) => id);
    expect(onIt).toEqual([100, 101, 101]);
  });

  it('finishes a mention after one crash with no failure reply and no attempt entry left', async () => {
    const h = harness({ activities: [mentionActivity(100)], prReview: false });
    h.router.route.mockImplementationOnce(never);

    await h.crashDuring(h.router.route);
    expect(h.savedPrState()?.mentionAttempts).toEqual({ 100: 1 });
    await h.boot()();

    expect(h.router.route).toHaveBeenCalledTimes(2);
    expect(h.replies().filter(([, text]) => text.startsWith('❌'))).toEqual([]);
    expect(h.savedPrState()?.processedMentionIds).toEqual([100]);
    expect(h.savedPrState()?.mentionAttempts).toBeUndefined();
  });

  it('stops the auto-review after MAX_AUTO_REVIEW_ATTEMPTS crashes', async () => {
    const h = harness({ activities: [], prReview: true });
    h.reviewPr.mockImplementation(never);

    for (let i = 0; i < MAX_AUTO_REVIEW_ATTEMPTS; i++) await h.crashDuring(h.reviewPr);
    await h.boot()();

    expect(h.reviewPr).toHaveBeenCalledTimes(MAX_AUTO_REVIEW_ATTEMPTS);
  });

  it('resets the auto-review attempts after a review that finished', async () => {
    const h = harness({ activities: [], prReview: true });
    h.reviewPr.mockImplementationOnce(never);

    await h.crashDuring(h.reviewPr);
    await h.boot()();

    expect(h.reviewPr).toHaveBeenCalledTimes(2);
    expect(h.savedPrState()).toEqual(expect.objectContaining({ lastReviewedCommit: 'commit-8' }));
    expect(h.savedPrState()?.reviewFailures).toBeUndefined();
  });
});
