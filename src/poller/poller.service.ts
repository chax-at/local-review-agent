import * as fs from 'fs';
import LogSink from '@chax-at/log-sink';
import { TraceTags } from '../log/tags';
import type { IGitProvider } from '../provider/provider';
import { GitProviderAuthError } from '../provider/provider';
import type { IPullRequest } from '../provider/provider.types';
import type { IPrState } from '../types';
import { StateService } from './state.service';
import { ReviewerService } from '../reviewer/reviewer.service';
import { CarrotConfigService } from '../config/carrot-config.service';
import { CARROT_CONFIG_DEFAULTS } from '../config/carrot-config.types';
import { GitService } from '../reviewer/git.service';
import type { IMentionCommand } from '../types';
import { REPO_ACTIVITY_WINDOW_MS, repoHasRecentActivity } from './repo-activity';
import {
  BOT_BRANCH_PREFIXES,
  BOT_TEMP_DIR,
  BOT_TEMP_ROOT,
  branchTimestamp,
  isBotComment,
  isBotMention,
} from '../constants';
import { pidIsAlive, pruneTempRoot, TEMP_DIR_STALE_AFTER_MS } from '../temp-dir';
import { MentionRouter } from './mention-router';
import { executeMentionTool } from './mention-executor';
import { buildMentionContext, sliceCodeAroundLine, type IMentionContext } from './mention-context';
import { hasBotReviewForCommit } from '../reviewer/review-marker';
import {
  REVIEW_SKIPPED_MARKER,
  buildReviewSkippedComment,
  findMergePrReason,
  type IReviewSkipConfig,
} from './review-skip';
import type { ICarrotConfig } from '../config/carrot-config.types';
import { shutdownInstrumentation } from '../instrumentation/instrumentation';
import { ATTR_VCS_CHANGE_ID, ATTR_VCS_REPOSITORY_NAME, runInRootSpan } from '../instrumentation/tracing';

/**
 * How many times an auto-review starts without finishing (one attempt per poll
 * cycle) before giving up. An attempt counts when it starts, so a process that
 * dies during the review also uses one. Every retry costs a full review's LLM
 * spend across all active models, so an uncapped retry loop on a persistently
 * broken PR would burn money every cycle forever. After the cap, the PR's
 * failure comment (updated in-place each attempt) remains visible and an
 * explicit `@mention` review still works.
 */
export const MAX_AUTO_REVIEW_ATTEMPTS = 3;

/**
 * How many times the work for one @mention starts. The attempt is saved before
 * the work starts, so it also counts when the process dies during the work (for
 * example out of memory). Without this cap, such a mention starts again after
 * each restart, and the poller never gets to the PRs and repos after it. A stop
 * for a deploy during the work also uses an attempt: the synchronous pi run
 * blocks the SIGTERM handler until docker kills the process.
 */
export const MAX_MENTION_ATTEMPTS = 2;

/** Union of processed mention ids, oldest first, capped to the newest 200. */
const mergeProcessedIds = (previous: number[], added: number[]): number[] =>
  [...new Set([...previous, ...added])].slice(-200);

export class PollerService {
  private readonly provider: IGitProvider;
  private readonly state: StateService;
  private readonly reviewer: ReviewerService;
  private readonly carrotConfig: CarrotConfigService;
  private readonly git: GitService;
  private readonly router: MentionRouter;
  private readonly botUsername: string;
  private readonly intervalMs: number;
  private readonly heartbeat: () => void;
  private readonly ticketService: { pollTickets(): Promise<void> } | null;
  private readonly reviewSkip: IReviewSkipConfig;
  private shutdownRequested = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    provider: IGitProvider,
    state: StateService,
    reviewer: ReviewerService,
    carrotConfig: CarrotConfigService,
    git: GitService,
    router: MentionRouter,
    botUsername: string,
    intervalMs: number,
    heartbeat: () => void,
    /** Flow 4. null when Jira or the implement model is not configured. */
    ticketService: { pollTickets(): Promise<void> } | null = null,
    /** Without a config, only the main-branch rule applies: no marker texts, no commit limit. */
    reviewSkip: IReviewSkipConfig = { markers: [], maxCommits: 0 },
  ) {
    this.provider = provider;
    this.state = state;
    this.reviewer = reviewer;
    this.carrotConfig = carrotConfig;
    this.git = git;
    this.router = router;
    this.botUsername = botUsername;
    this.intervalMs = intervalMs;
    this.heartbeat = heartbeat;
    this.ticketService = ticketService;
    this.reviewSkip = reviewSkip;
  }

  public async start(): Promise<void> {
    this.state.load();
    LogSink.info(`Poller started. Interval: ${this.intervalMs}ms`, TraceTags.POLLER);
    await this.runOneCycle();
    this.scheduleNext();
  }

  public shutdown(): void {
    this.shutdownRequested = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    LogSink.info('Poller shutdown requested', TraceTags.POLLER);
  }

  private scheduleNext(): void {
    if (this.shutdownRequested) return;
    this.timer = setTimeout(() => {
      this.runOneCycle()
        .catch((err) => {
          LogSink.error(`Poll cycle threw unexpectedly: ${err}`, TraceTags.POLLER);
        })
        .finally(() => {
          this.scheduleNext();
        });
    }, this.intervalMs);
  }

  private async runOneCycle(): Promise<void> {
    try {
      await runInRootSpan('poll cycle', {}, () => this.pollCycle());
    } catch (err) {
      if (err instanceof GitProviderAuthError) {
        // The ended poll cycle span has the error status, so its trace is exported; the shutdown flushes it
        await shutdownInstrumentation();
        process.exit(1);
      }
      throw err;
    }
  }

  private async pollCycle(): Promise<void> {
    LogSink.info('Starting poll cycle...', TraceTags.POLLER);
    this.heartbeat();
    this.cleanupTempDir();
    this.carrotConfig.resetCycleCarrotGaps();
    this.carrotConfig.clearCache();
    this.git.resetFetchMemo();
    this.state.pruneStale(30);

    // ── Ticket phase (Flow 4) — before PRs, so a PR it opens is reviewed this cycle ──
    if (this.ticketService) {
      try {
        await this.ticketService.pollTickets();
      } catch (err) {
        LogSink.error(`Ticket phase failed: ${err}`, TraceTags.POLLER);
      }
    }

    // ── Discover repos and poll PRs ──
    try {
      let dormantRepoCount = 0;
      let reposTouched = 0;
      const now = Date.now();
      const projects = await this.provider.listProjects();
      for (const project of projects) {
        if (this.shutdownRequested) break;
        const repos = await this.provider.listRepos(project.key);
        reposTouched += repos.length;
        for (const repo of repos) {
          try {
            const prs = await this.provider.getOpenPullRequests(project.key, repo.slug);
            const commitTs = await this.provider.getLatestCommitTimestampMs(project.key, repo.slug);
            if (!repoHasRecentActivity(commitTs, prs, REPO_ACTIVITY_WINDOW_MS, now)) {
              dormantRepoCount += 1;
              continue;
            }
            await this.pollRepo(project.key, repo.slug, prs);
          } catch (err) {
            if (err instanceof GitProviderAuthError) {
              throw err;
            }
            LogSink.error(`Failed to poll ${project.key}/${repo.slug}: ${err}`, TraceTags.POLLER);
          }
        }
      }
      LogSink.debug(
        `Poll cycle: ${projects.length} project(s), ${reposTouched} repo(s) scanned${dormantRepoCount > 0 ? `, ${dormantRepoCount} dormant (skipped)` : ''}`,
        TraceTags.POLLER,
      );
      if (dormantRepoCount > 0) {
        LogSink.info(
          `Ignored ${dormantRepoCount} repo(s) with no default-branch or open-PR activity in the last 7 days`,
          TraceTags.POLLER,
        );
      }
    } catch (err) {
      if (err instanceof GitProviderAuthError) {
        LogSink.error(`Auth failed: ${err.message}. Halting.`, TraceTags.POLLER);
        // runOneCycle exits after the poll cycle span has ended
        throw err;
      }
      LogSink.error(`Poll cycle failed: ${err}`, TraceTags.POLLER);
    }

    // ── Cycle summary ──
    const carrotGaps = this.carrotConfig.getCycleCarrotGaps();
    if (carrotGaps.missingFile.length > 0) {
      LogSink.debug(`No .chaxy.jsonc/.carrot.jsonc for: ${carrotGaps.missingFile.join(', ')}`, TraceTags.POLLER);
    }
    if (carrotGaps.invalidFile.length > 0) {
      LogSink.warn(`Invalid .chaxy.jsonc/.carrot.jsonc for: ${carrotGaps.invalidFile.join(', ')}`, TraceTags.POLLER);
    }

    this.state.save();
    LogSink.info('Poll cycle complete.', TraceTags.POLLER);
  }

  /** Whether the bot's own account is listed as a PR reviewer (Bitbucket-native signal, not carrot config). */
  private isBotReviewer(pr: IPullRequest): boolean {
    return (pr.reviewerUsernames ?? []).includes(this.botUsername);
  }

  private async pollRepo(project: string, slug: string, prs: IPullRequest[]): Promise<void> {
    const repoKey = `${project}/${slug}`;

    if (prs.length === 0) return;

    // Only fetch the chaxy config if repo has open PRs
    const carrotConf = await this.carrotConfig.getConfig(project, slug);

    // A repo with no chaxy config never opted in, so it's normally skipped
    // entirely — no mentions, no auto-review. But someone adding the bot's
    // own account as a PR reviewer is itself an explicit, per-PR opt-in
    // signal from Bitbucket, so that PR still gets an auto-review attempt
    // (and an explanation if it fails) even with zero config. Scoped
    // narrowly: only auto-review runs here, never mention dispatch — those
    // need rulesFiles/dockerImage context this repo never supplied.
    if (!carrotConf) {
      await this.pollReviewerTriggeredOnly(project, slug, repoKey, prs);
      return;
    }

    LogSink.info(`Polling ${repoKey} (${prs.length} open PR(s))...`, TraceTags.POLLER);

    // Filter out bot-authored and bot-branched PRs. Drafts stay eligible so
    // @mentions still reach them — auto-review below is gated on draft instead.
    const eligiblePrs = prs.filter(
      (pr) => pr.authorUsername !== this.botUsername && !BOT_BRANCH_PREFIXES.some((p) => pr.sourceBranch.startsWith(p)),
    );

    const prStateParts: string[] = [];

    for (const pr of eligiblePrs) {
      if (this.shutdownRequested) break;
      // Reviewing one PR can block for minutes; tick before each so the
      // container health signal tracks progress, not cycle start.
      this.heartbeat();

      try {
        const prState = this.state.getPrState(repoKey, String(pr.id));
        const latestCommit = pr.sourceCommit;
        const synced = prState?.lastReviewedCommit === latestCommit;
        prStateParts.push(`#${pr.id}:${synced ? 'synced' : 'behind'}`);

        // ── Mention detection ──
        const { mentions, newProcessedIds, maxActivityId } = await this.checkMentions(
          project,
          slug,
          pr.id,
          prState?.lastActivityId ?? 0,
          new Set(prState?.processedMentionIds ?? []),
        );

        for (const mention of mentions) {
          if (!(await this.startMentionAttempt(project, slug, mention))) continue;
          try {
            await runInRootSpan(
              'PR mention',
              { [ATTR_VCS_REPOSITORY_NAME]: repoKey, [ATTR_VCS_CHANGE_ID]: pr.id },
              () => this.dispatchMention(mention, project, slug, pr, carrotConf),
            );
          } catch (err) {
            // dispatchMention has already posted ❌ Failed: <err> to the user
            // before re-throwing. We catch here so that a single mention
            // failure still reaches finishMention below and the other mentions.
            LogSink.warn(
              `PR #${pr.id}: mention ${mention.commentId ?? '(none)'} dispatch failed: ${err}`,
              TraceTags.POLLER,
            );
          }
          // Saved at once: if a later mention or the auto-review kills the
          // process, this mention does not run again.
          this.finishMention(mention);
        }

        // ── Auto-review (first time only) ──
        await this.autoReviewPr(project, slug, repoKey, pr, carrotConf, prState, latestCommit, { maxActivityId });

        await this.updatePrState(
          project,
          slug,
          repoKey,
          pr,
          latestCommit,
          prState?.lastReviewedCommit,
          prState?.processedMentionIds ?? [],
          newProcessedIds,
        );

        // Persist after every PR rather than once at cycle end. Review comments
        // are posted to the remote as we go, so the `lastReviewedCommit` marker
        // that suppresses a re-review must reach disk immediately — otherwise a
        // mid-cycle kill loses every reviewed PR's marker and the restarted
        // daemon re-reviews (re-comments on) PRs that already have comments.
        this.state.save();
      } catch (err) {
        LogSink.error(`Failed to process PR #${pr.id} in ${repoKey}: ${err}`, TraceTags.POLLER);
      }
    }

    if (prStateParts.length > 0) {
      LogSink.debug(`${repoKey} PR state: ${prStateParts.join(', ')}`, TraceTags.POLLER);
    }
  }

  /**
   * Repos with no chaxy config are normally skipped entirely (see `pollRepo`).
   * This is the one exception: PRs where the bot's account is explicitly
   * listed as a reviewer still get an auto-review attempt, using built-in
   * defaults (no dockerImage override, default rulesFiles) since there's no
   * config to read. No mention dispatch — that needs config context this
   * repo never supplied.
   */
  private async pollReviewerTriggeredOnly(
    project: string,
    slug: string,
    repoKey: string,
    prs: IPullRequest[],
  ): Promise<void> {
    const reviewerTriggeredPrs = prs.filter(
      (pr) =>
        pr.authorUsername !== this.botUsername &&
        !BOT_BRANCH_PREFIXES.some((p) => pr.sourceBranch.startsWith(p)) &&
        this.isBotReviewer(pr),
    );
    if (reviewerTriggeredPrs.length === 0) return;

    LogSink.info(
      `${repoKey}: no chaxy config file, but the bot is listed as reviewer on ${reviewerTriggeredPrs.length} PR(s) — ` +
        `attempting auto-review for those only (default settings, no mentions)`,
      TraceTags.POLLER,
    );
    const syntheticConf: ICarrotConfig = { ...CARROT_CONFIG_DEFAULTS, prReview: true } as ICarrotConfig;

    for (const pr of reviewerTriggeredPrs) {
      if (this.shutdownRequested) break;
      this.heartbeat();

      try {
        const prState = this.state.getPrState(repoKey, String(pr.id));
        const latestCommit = pr.sourceCommit;

        await this.autoReviewPr(project, slug, repoKey, pr, syntheticConf, prState, latestCommit);

        await this.updatePrState(
          project,
          slug,
          repoKey,
          pr,
          latestCommit,
          prState?.lastReviewedCommit,
          prState?.processedMentionIds ?? [],
          [],
        );
        this.state.save();
      } catch (err) {
        LogSink.error(`Failed to process reviewer-triggered PR #${pr.id} in ${repoKey}: ${err}`, TraceTags.POLLER);
      }
    }
  }

  /**
   * Auto-review gate + retry bookkeeping for one PR, shared by the normal
   * (config-gated) poll path and `pollReviewerTriggeredOnly`. Fires when not
   * a draft, not a merge PR (see `skipsAutoReview`), never yet reviewed,
   * under the retry cap, and EITHER
   * `carrotConf.prReview` is on OR the bot is explicitly listed as this PR's
   * reviewer (which overrides just that one flag, not the retry cap or the
   * draft/already-reviewed checks).
   *
   * Retries on failure, at most MAX_AUTO_REVIEW_ATTEMPTS times (each retry
   * costs a full review's LLM spend). The failure comment is updated in-place
   * each attempt, no spam. lastReviewedCommit === '' marks "seen but not yet
   * successfully reviewed". Throws on failure (the attempt is already saved)
   * so the caller's per-PR catch can skip the rest of that PR's cycle.
   *
   * `dispatchedMentions` holds the highest activity id that the caller scanned
   * for mentions earlier in this cycle. Not set where mentions are not
   * dispatched (`pollReviewerTriggeredOnly`).
   */
  private async autoReviewPr(
    project: string,
    slug: string,
    repoKey: string,
    pr: IPullRequest,
    carrotConf: ICarrotConfig,
    prState: IPrState | undefined,
    latestCommit: string,
    dispatchedMentions?: { maxActivityId: number },
  ): Promise<void> {
    const reviewFailures = prState?.reviewFailures ?? 0;
    const autoReviewEnabled = carrotConf.prReview || this.isBotReviewer(pr);
    if (pr.draft || !autoReviewEnabled || prState?.lastReviewedCommit) return;
    if (reviewFailures >= MAX_AUTO_REVIEW_ATTEMPTS) {
      LogSink.warn(
        `PR #${pr.id}: auto-review did not finish in ${reviewFailures} attempt(s), giving up (mention @${this.botUsername} to retry)`,
        TraceTags.POLLER,
      );
      return;
    }

    const isFinalAttempt = reviewFailures + 1 >= MAX_AUTO_REVIEW_ATTEMPTS;
    // Count the attempt before it starts (a failing skip check included), so
    // the retry loop is bounded also when the process dies during the review.
    // updatePrState clears the count after a finished or skipped review.
    this.persistPrState(repoKey, pr.id, (current) => ({
      lastActivityId: Math.max(current?.lastActivityId ?? 0, dispatchedMentions?.maxActivityId ?? 0),
      reviewFailures: reviewFailures + 1,
    }));
    if (await this.skipsAutoReview(project, slug, pr, dispatchedMentions !== undefined)) return;
    await this.reviewer.reviewPr(
      project,
      slug,
      pr.id,
      pr.targetBranch,
      pr.sourceBranch,
      carrotConf.dockerImage,
      carrotConf.rulesFiles,
      carrotConf.generateFixPrompts,
      latestCommit,
      true, // auto-review: skip if a bot review for this commit is already on the PR
      isFinalAttempt,
    );
  }

  /**
   * True when the PR gets no auto-review because it merges already-reviewed
   * work, e.g. main → release. Two rules, in this order:
   *
   *  1. The source branch is the main branch, or the PR title/description
   *     contains a marker text: skip, no comment.
   *  2. The PR has more commits than the limit: skip, and post one comment
   *     that says how to ask for a review.
   *
   * The caller records the commit as handled, so neither rule runs again for
   * this PR. An explicit @mention review does not come through here.
   *
   * Rule 2 needs `canAskByMention`: where mentions are not dispatched (a repo
   * without a config file), nobody could ask for the review that the comment
   * offers, so the PR is reviewed.
   */
  private async skipsAutoReview(
    project: string,
    slug: string,
    pr: IPullRequest,
    canAskByMention: boolean,
  ): Promise<boolean> {
    const mergeReason = findMergePrReason(pr, this.reviewSkip.markers);
    if (mergeReason) {
      LogSink.info(`PR #${pr.id}: no auto-review, it is a merge PR (${mergeReason})`, TraceTags.POLLER);
      return true;
    }

    const { maxCommits } = this.reviewSkip;
    if (!canAskByMention || maxCommits <= 0) return false;
    let commitCount: number;
    try {
      this.git.cloneOrFetch(project, slug);
      commitCount = this.git.countCommits(project, slug, pr.targetBranch, pr.sourceBranch);
    } catch (err) {
      // Not a reason to skip: the review runs, and reports the git problem itself if it persists.
      LogSink.warn(`PR #${pr.id}: could not count the commits, reviewing: ${err}`, TraceTags.POLLER);
      return false;
    }
    // Written this way so that an unreadable count (NaN) also leads to a review.
    if (!(commitCount > maxCommits)) return false;

    LogSink.info(`PR #${pr.id}: no auto-review, ${commitCount} commits (limit ${maxCommits})`, TraceTags.POLLER);
    const comments = await this.provider.getComments(project, slug, pr.id);
    // A mention review of this commit is already on the PR (a mention before the first poll, or on a draft).
    if (hasBotReviewForCommit(comments, this.botUsername, pr.sourceCommit)) return true;
    const alreadyPosted = comments.some(
      (c) => isBotComment(c.authorUsername, this.botUsername) && c.text.includes(REVIEW_SKIPPED_MARKER),
    );
    if (!alreadyPosted) {
      const commentId = await this.provider.postGeneralComment(
        project,
        slug,
        pr.id,
        buildReviewSkippedComment(commitCount, maxCommits),
      );
      // The providers return null for a failed post. Without the comment, the skip would be silent and final.
      if (commentId === null) throw new Error('could not post the "not reviewed" comment');
    }
    return true;
  }

  private async dispatchMention(
    mention: IMentionCommand,
    project: string,
    slug: string,
    pr: IPullRequest,
    carrotConf: ICarrotConfig,
  ): Promise<void> {
    if (mention.commentId) {
      await this.provider.replyToComment(project, slug, pr.id, mention.commentId, `👀 On it...`);
    }

    try {
      const context = await this.gatherMentionContext(mention, project, slug, pr);
      const contextPayload = buildMentionContext(context);
      const route = await this.router.route(contextPayload);
      LogSink.info(`PR #${pr.id}: routed @mention → ${route.tool} (${route.reasoning})`, TraceTags.POLLER);

      // For explain/reply: generate response via LLM
      if (route.tool === 'explain' || route.tool === 'reply') {
        const llm = this.router.firstAvailableLlm;
        if (llm) {
          route.message = await this.router.generateResponse(llm, mention.message, contextPayload);
        }
      }

      const result = await executeMentionTool(route, mention, {
        reviewer: this.reviewer,
        handleRevert: (msg) => this.handleRevert(project, slug, pr.id, pr.sourceBranch, msg),
        postReply: async (text) => {
          if (mention.commentId) {
            await this.provider.replyToComment(project, slug, pr.id, mention.commentId, text);
          } else {
            await this.provider.postGeneralComment(project, slug, pr.id, text);
          }
        },
        pr: {
          project,
          slug,
          prId: pr.id,
          sourceBranch: pr.sourceBranch,
          sourceCommit: pr.sourceCommit,
          targetBranch: pr.targetBranch,
          dockerImage: carrotConf.dockerImage,
          rulesFiles: carrotConf.rulesFiles,
          generateFixPrompts: carrotConf.generateFixPrompts,
        },
      });

      if (
        mention.commentId &&
        result &&
        route.tool !== 'explain' &&
        route.tool !== 'reply' &&
        route.tool !== 'ignore'
      ) {
        const prefix = result.success ? '✅' : '❌';
        await this.provider.replyToComment(project, slug, pr.id, mention.commentId, `${prefix} ${result.message}`);
      }
    } catch (err) {
      if (mention.commentId) {
        await this.provider.replyToComment(project, slug, pr.id, mention.commentId, `❌ Failed: ${err}`);
      }
      throw err;
    }
  }

  private async updatePrState(
    project: string,
    slug: string,
    repoKey: string,
    pr: IPullRequest,
    latestCommit: string,
    existingLastReviewedCommit: string | undefined,
    previousProcessedIds: number[],
    newProcessedIds: number[],
  ): Promise<void> {
    const activities = await this.provider.getActivities(project, slug, pr.id);
    const maxActivityId = activities.reduce((max, a) => Math.max(max, a.id), 0);
    const allProcessed = mergeProcessedIds(previousProcessedIds, newProcessedIds);

    this.state.setPrState(repoKey, String(pr.id), {
      lastReviewedCommit: pr.draft ? (existingLastReviewedCommit ?? '') : latestCommit,
      lastCheckedAt: new Date().toISOString(),
      lastActivityId: maxActivityId,
      processedMentionIds: allProcessed.length > 0 ? allProcessed : undefined,
    });
  }

  /**
   * Apply `patch` to the stored state of the PR and write the state file at
   * once, so that the change is still there when the process dies right after.
   */
  private persistPrState(
    repoKey: string,
    prId: number,
    patch: (current: IPrState | undefined) => Partial<IPrState>,
  ): void {
    const current = this.state.getPrState(repoKey, String(prId));
    this.state.setPrState(repoKey, String(prId), {
      lastReviewedCommit: '',
      lastActivityId: 0,
      ...current,
      ...patch(current),
      lastCheckedAt: new Date().toISOString(),
    });
    this.state.save();
  }

  /**
   * Count and save one start of `mention` before its work starts. Returns false
   * when the mention already used its {@link MAX_MENTION_ATTEMPTS}: then it is
   * marked as processed, and the user gets one reply instead of a new run.
   */
  private async startMentionAttempt(project: string, slug: string, mention: IMentionCommand): Promise<boolean> {
    const { commentId, repoKey, prId } = mention;
    if (!commentId) return true;

    const attempts = this.state.getPrState(repoKey, String(prId))?.mentionAttempts?.[commentId] ?? 0;
    if (attempts < MAX_MENTION_ATTEMPTS) {
      this.persistPrState(repoKey, prId, (current) => ({
        mentionAttempts: { ...current?.mentionAttempts, [commentId]: attempts + 1 },
      }));
      return true;
    }

    LogSink.warn(
      `PR #${prId}: mention ${commentId} did not finish in ${attempts} attempt(s), the process stopped during the work; giving up`,
      TraceTags.POLLER,
    );
    // Before the reply: a failed reply must not bring the mention back.
    this.finishMention(mention);
    try {
      await this.provider.replyToComment(
        project,
        slug,
        prId,
        commentId,
        `❌ Failed: I stopped ${attempts} times while I worked on this request, so I do not try it again. Mention me again to retry.`,
      );
    } catch (err) {
      LogSink.warn(`PR #${prId}: could not reply to mention ${commentId}: ${err}`, TraceTags.POLLER);
    }
    return false;
  }

  /** Mark the mention as processed and remove its attempt count, and save both at once. */
  private finishMention({ commentId, repoKey, prId }: IMentionCommand): void {
    if (!commentId) return;
    this.persistPrState(repoKey, prId, (current) => {
      const mentionAttempts = { ...current?.mentionAttempts };
      delete mentionAttempts[commentId];
      return {
        processedMentionIds: mergeProcessedIds(current?.processedMentionIds ?? [], [commentId]),
        mentionAttempts: Object.keys(mentionAttempts).length > 0 ? mentionAttempts : undefined,
      };
    });
  }

  private async checkMentions(
    project: string,
    slug: string,
    prId: number,
    lastActivityId: number,
    processedMentionIds: Set<number>,
  ): Promise<{ mentions: IMentionCommand[]; newProcessedIds: number[]; maxActivityId: number }> {
    const activities = await this.provider.getActivities(project, slug, prId);
    const mentions: IMentionCommand[] = [];
    const newProcessedIds: number[] = [];
    // A provider can list a reply both as its own activity and nested under its
    // thread root (Cloud: every comment is an activity). Each comment id yields
    // one mention per cycle; the nested occurrence wins because it carries the
    // thread's anchor and sibling replies.
    const mentionById = new Map<number, { index: number; fromReply: boolean }>();

    for (const activity of activities) {
      if (!activity.comment) continue;
      const replies = activity.comment.replies ?? [];
      const { anchor } = activity.comment;

      const textsToCheck: Array<{
        text: string;
        commentId: number;
        anchorFile?: string;
        anchorLine?: number;
        siblingReplies: string[];
        fromReply: boolean;
      }> = [];

      // Top-level comments: gate by activity ID watermark
      if (activity.id > lastActivityId && activity.comment.text) {
        const cid = activity.comment.id;
        if (
          !processedMentionIds.has(cid) &&
          !isBotComment(activity.comment.authorUsername, this.botUsername) &&
          isBotMention(activity.comment.text, this.botUsername)
        ) {
          textsToCheck.push({
            text: activity.comment.text,
            commentId: cid,
            anchorFile: anchor?.path,
            anchorLine: anchor?.line,
            siblingReplies: replies.map((r) => r.text).filter(Boolean),
            fromReply: false,
          });
        }
      }

      // Nested replies: always scan, dedup via getComment() child check.
      for (const reply of replies) {
        if (!isBotMention(reply.text ?? '', this.botUsername)) continue;
        if (isBotComment(reply.authorUsername, this.botUsername)) continue;
        if (processedMentionIds.has(reply.id)) continue;

        const fullComment = await this.provider.getComment(project, slug, prId, reply.id);
        const botAlreadyReplied = (fullComment?.replies ?? []).some((c: { authorUsername: string }) =>
          isBotComment(c.authorUsername, this.botUsername),
        );
        if (!botAlreadyReplied) {
          textsToCheck.push({
            text: reply.text,
            commentId: reply.id,
            anchorFile: anchor?.path,
            anchorLine: anchor?.line,
            siblingReplies: replies
              .filter((r) => r.id !== reply.id)
              .map((r) => r.text)
              .filter(Boolean),
            fromReply: true,
          });
        }
      }

      // Build mentions from textsToCheck (no parsing — router decides)
      for (const item of textsToCheck) {
        const mention: IMentionCommand = {
          type: 'reply', // placeholder — router determines actual tool
          message: item.text,
          prId,
          repoKey: `${project}/${slug}`,
          commentId: item.commentId,
          anchorFile: item.anchorFile,
          anchorLine: item.anchorLine,
          siblingReplies: item.siblingReplies,
        };
        const seen = mentionById.get(item.commentId);
        if (!seen) {
          mentionById.set(item.commentId, { index: mentions.length, fromReply: item.fromReply });
          newProcessedIds.push(item.commentId);
          mentions.push(mention);
        } else if (item.fromReply && !seen.fromReply) {
          mentions[seen.index] = mention;
          seen.fromReply = true;
        }
      }
    }

    const maxActivityId = activities.reduce((max, a) => Math.max(max, a.id), 0);
    return { mentions, newProcessedIds, maxActivityId };
  }

  private async gatherMentionContext(
    mention: IMentionCommand,
    project: string,
    slug: string,
    pr: IPullRequest,
  ): Promise<IMentionContext> {
    const allComments = await this.provider.getComments(project, slug, pr.id);
    const botComments = allComments
      .filter((c) => isBotComment(c.authorUsername, this.botUsername))
      .map((c) => ({ path: c.anchor?.path, line: c.anchor?.line, text: c.text }));

    let anchorCode: string | undefined;
    let botCommentOnAnchor: string | undefined;
    if (mention.anchorFile && mention.anchorLine) {
      const fileContent = this.git.getFileFromBranch(project, slug, pr.sourceBranch, mention.anchorFile);
      if (fileContent) {
        anchorCode = sliceCodeAroundLine(fileContent, mention.anchorLine);
      }
      const match = botComments.find((c) => c.path === mention.anchorFile && c.line === mention.anchorLine);
      botCommentOnAnchor = match?.text;
    }

    return {
      mentionText: mention.message,
      anchorFile: mention.anchorFile,
      anchorLine: mention.anchorLine,
      anchorCode,
      botCommentOnAnchor,
      botCommentsOnPr: botComments,
      siblingReplies: mention.siblingReplies ?? [],
    };
  }

  private async handleRevert(
    project: string,
    slug: string,
    prId: number,
    branch: string,
    message?: string,
  ): Promise<string> {
    LogSink.info(`Revert requested for PR #${prId}: ${message ?? '(no details)'}`, TraceTags.REVIEWER);

    this.git.cloneOrFetch(project, slug);
    this.git.resetToRemoteBranch(project, slug, branch);
    const repoDir = this.git.getRepoDir(project, slug);

    // Try to find a commit hash in the message
    const hashMatch = message?.match(/\b([0-9a-f]{7,40})\b/i);

    if (!hashMatch) {
      // No hash specified — find the last bot commit on this branch
      try {
        const lastBotCommit = this.git
          .execGit(['log', '--oneline', `--author=${this.botUsername}`, '-1', '--format=%H'], {
            cwd: repoDir,
            stdio: 'pipe',
          })
          .trim();

        if (!lastBotCommit) {
          await this.provider.postGeneralComment(
            project,
            slug,
            prId,
            `Cannot revert: no commit hash specified and no bot commits found on this branch.`,
          );
          return 'Cannot revert: no bot commits found.';
        }

        return await this.doRevert(project, slug, prId, branch, repoDir, lastBotCommit);
      } catch {
        await this.provider.postGeneralComment(
          project,
          slug,
          prId,
          `Cannot revert: could not determine which commit to revert. Please specify a commit hash.`,
        );
        return 'Cannot revert: no commit specified.';
      }
    }

    return this.doRevert(project, slug, prId, branch, repoDir, hashMatch[1]);
  }

  private async doRevert(
    project: string,
    slug: string,
    prId: number,
    branch: string,
    repoDir: string,
    commitHash: string,
  ): Promise<string> {
    try {
      this.git.execGit(['revert', '--no-edit', commitHash], { cwd: repoDir, stdio: 'pipe' });
    } catch (err) {
      // execGit puts the git error text (with the token redacted) into the message.
      const output = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      this.git.execGit(['revert', '--abort'], { cwd: repoDir, stdio: 'pipe' });
      await this.provider.postGeneralComment(
        project,
        slug,
        prId,
        `Cannot revert commit \`${commitHash.slice(0, 7)}\`: conflicts or errors.\n\n\`\`\`\n${output}\n\`\`\``,
      );
      return `Cannot revert \`${commitHash.slice(0, 7)}\`: ${output.slice(0, 100)}`;
    }

    // Create a carrot/ branch for the revert (don't push directly)
    const ts = branchTimestamp();
    const revertBranch = `carrot/revert-${prId}-${ts}`;
    this.git.execGit(['checkout', '-b', revertBranch], { cwd: repoDir, stdio: 'pipe' });
    this.git.execGit(['push', 'origin', revertBranch], { cwd: repoDir, stdio: 'pipe', timeout: 120000 });

    const revertPrId = await this.provider.createFixPr(
      project,
      slug,
      `revert: undo commit ${commitHash.slice(0, 7)}`,
      `Reverts commit \`${commitHash}\` as requested.`,
      revertBranch,
      branch,
    );

    await this.provider.postGeneralComment(
      project,
      slug,
      prId,
      `Revert PR #${revertPrId} created to undo commit \`${commitHash.slice(0, 7)}\`.`,
    );
    return `Revert PR #${revertPrId} for commit \`${commitHash.slice(0, 7)}\`.`;
  }

  /**
   * Reset this instance's temp dir to free disk space from previous cycles, and
   * reclaim dirs left behind by instances that are no longer running.
   *
   * Only this process's `<root>/<pid>` subtree is wiped: the temp root is shared
   * machine-wide, and wiping it whole deletes the Docker workspace of a review
   * another instance is running right then — the container then exits 0 with its
   * output file unlinked, which surfaces as "pi produced no output file".
   */
  private cleanupTempDir(): void {
    try {
      const removed = pruneTempRoot(BOT_TEMP_ROOT, BOT_TEMP_DIR, {
        isAlive: pidIsAlive,
        now: Date.now(),
        staleAfterMs: TEMP_DIR_STALE_AFTER_MS,
      });
      if (removed.length > 0) {
        LogSink.info(`Reclaimed ${removed.length} abandoned temp dir(s) in ${BOT_TEMP_ROOT}`, TraceTags.POLLER);
      }
    } catch (err) {
      LogSink.warn(`Failed to clean temp dir ${BOT_TEMP_DIR}: ${err}`, TraceTags.POLLER);
    }
  }
}
