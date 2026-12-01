import type { IPullRequest } from '../provider/provider.types';

export interface IReviewSkipConfig {
  /** Texts that mark a PR as a merge PR. Compared case-insensitive with the PR title and description. */
  markers: string[];
  /** A PR with more commits than this gets a comment instead of an auto-review. 0 turns the rule off. */
  maxCommits: number;
}

/** A PR that comes from one of these branches merges already-reviewed work into another branch. */
const MAIN_BRANCH_NAMES = ['main', 'master'];

/**
 * Hidden marker in the "not reviewed" comment. It lets a restarted daemon see
 * on the PR itself that the comment is already there when its local state file
 * is missing or stale, so the comment is posted once.
 */
export const REVIEW_SKIPPED_MARKER = '<!-- carrot-review-skipped -->';

/**
 * Why a PR is a merge of the main branch into another branch (e.g. main →
 * release), or null when nothing says so. Such a PR gets no auto-review and no
 * comment: its commits were reviewed on their way into the main branch.
 */
export const findMergePrReason = (
  pr: Pick<IPullRequest, 'title' | 'description' | 'sourceBranch'>,
  markers: string[],
): string | null => {
  if (MAIN_BRANCH_NAMES.includes(pr.sourceBranch)) return `source branch is ${pr.sourceBranch}`;
  const text = `${pr.title}\n${pr.description}`.toLowerCase();
  const marker = markers.find((candidate) => text.includes(candidate.toLowerCase()));
  return marker ? `PR text contains "${marker}"` : null;
};

/** No bot name in the text: on Bitbucket Cloud the bot username is an account id, not a name a user can type. */
export const buildReviewSkippedComment = (commitCount: number, maxCommits: number): string =>
  [
    `I did not review this pull request. It has ${commitCount} commits (my limit is ${maxCommits}), so it looks like a merge of the main branch into a release branch.`,
    '',
    'If you want a review, mention me in a comment and ask for a review.',
    '',
    REVIEW_SKIPPED_MARKER,
  ].join('\n');
