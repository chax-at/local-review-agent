export interface IReviewFinding {
  filePath: string;
  line: number;
  severity: 'concern' | 'suggestion' | 'note';
  comment: string;
}

/** A review finding tagged with the model (Name) that produced it. */
export interface IAuthoredFinding extends IReviewFinding {
  author: string;
  /** The review role (persona) that produced this finding, e.g. "security". */
  persona?: string;
  /**
   * Set only when this finding is the product of merging duplicate findings
   * (see FindingDeduplicator): every model whose finding contributed. The
   * validation council excludes all contributors from voting on it, so a model
   * that produced one half of a merged finding can't rubber-stamp it.
   */
  contributingAuthors?: string[];
  /**
   * Set only on merged findings: the distinct (author, persona) pair of every
   * member, for comment attribution ("Found by R1 (security), R2 (generic)").
   * Unmerged findings describe their single source via `author`/`persona`.
   */
  sources?: Array<{ author: string; persona?: string }>;
}

export interface IPrState {
  /** Empty string while auto-review attempts are still failing (PR seen but not yet reviewed). */
  lastReviewedCommit: string;
  lastCheckedAt: string;
  lastActivityId: number;
  /** Comment IDs already processed for @mentions (prevents reprocessing on restart) */
  processedMentionIds?: number[];
  /**
   * Consecutive auto-review attempts that did not finish for this PR. The poller
   * counts an attempt when it starts, so a process that dies during the review
   * also counts. Once it reaches the poller's retry cap, auto-review stops
   * retrying (each retry costs a full review's LLM spend) — an explicit
   * @mention review still works.
   */
  reviewFailures?: number;
  /**
   * Started attempts of mentions that are not processed yet, by comment ID. The
   * poller counts an attempt when the work starts, so an entry that is still here
   * after a restart means that the process died during that mention.
   */
  mentionAttempts?: Record<number, number>;
}

/** Per-ticket record of the Jira ticket implementation flow (see TicketService). */
export interface ITicketState {
  /** `${project}/${slug}` of the repo that owns the ticket's project key. */
  repoKey: string;
  /** Branch carrot created or found for this ticket. */
  branch?: string;
  /** PR carrot opened from that branch. */
  prId?: number;
  /** Consecutive failed runs. Reset to 0 on success or after the final hand-back. */
  attempts: number;
  /** Highest Jira comment id seen when the last run started. */
  lastCommentId: number;
  /** ISO time of the last run or hand-back; compared with the assignment time. */
  lastRunAt: string;
  /** Last failure text, for the final hand-back comment. */
  lastError?: string;
}

export interface IAppState {
  repos: Partial<
    Record<
      string,
      {
        pullRequests: Partial<Record<string, IPrState>>;
      }
    >
  >;
  tickets?: Partial<Record<string, ITicketState>>;
}

export interface IDiffChunk {
  filePath: string;
  oldPath?: string;
  content: string;
  lineCount: number;
}

export type MentionTool = 'fix' | 'autofix' | 'revert' | 'review' | 'explain' | 'reply' | 'ignore';

export interface IMentionCommand {
  type: MentionTool;
  message: string; // always set — router reformulates intent
  reasoning?: string; // logged, not shown to user
  prId: number;
  repoKey: string;
  commentId?: number;
  /** Anchor info from the comment (for context gathering) */
  anchorFile?: string;
  anchorLine?: number;
  /** Sibling replies in the thread (for context) */
  siblingReplies?: string[];
}

export interface IModelUsage {
  modelName: string;
  inputTokens: number;
  outputTokens: number;
  costEur: number;
}
