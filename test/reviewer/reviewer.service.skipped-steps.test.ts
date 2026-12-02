import { describe, it, expect, vi } from 'vitest';
import { ReviewerService } from '../../src/reviewer/reviewer.service';
import { MultiModelValidator, NOTE_VALIDATION_FAILED } from '../../src/reviewer/multi-model-validator';
import { InfoGatherer } from '../../src/reviewer/info-gatherer';
import { ContextExplorer } from '../../src/reviewer/context-explorer';
import { SecurityScanner } from '../../src/reviewer/security-scanner';
import { FindingDeduplicator } from '../../src/reviewer/finding-deduplicator';
import { FailureExplainer } from '../../src/reviewer/failure-explainer';
import { JiraService } from '../../src/jira/jira.service';
import { CarrotConfigService } from '../../src/config/carrot-config.service';

/**
 * Checks that the PR comments say when a review step did not run completely:
 * a failed validation, inline comments that could not be posted, and failed review runs.
 */
function buildService() {
  const provider = {
    getFileContent: vi.fn().mockResolvedValue(null),
    postInlineComment: vi.fn().mockResolvedValue(undefined),
    postGeneralComment: vi.fn().mockResolvedValue(undefined),
  };
  const service = new ReviewerService(
    provider as never,
    {} as never,
    [],
    'bot',
    5000,
    1000,
    new MultiModelValidator([]),
    new CarrotConfigService(provider as never),
    new InfoGatherer(null, 0),
    new FindingDeduplicator(null),
    0,
    new ContextExplorer(null, 0),
    new SecurityScanner(false),
    new JiraService('', '', '', []),
    () => {},
    new FailureExplainer(null),
  );
  return { service: service as any, provider };
}

const finding = (comment: string) => ({
  filePath: 'a.ts',
  line: 1,
  severity: 'concern' as const,
  comment,
  author: 'R1',
});

describe('ReviewerService reports review steps that did not run completely', () => {
  it('marks each finding when the validation throws', async () => {
    const { service, provider } = buildService();
    const validator = { hasModels: false, validateFindings: vi.fn().mockRejectedValue(new Error('council down')) };

    await service.postFindings('P', 'r', 1, [finding('bug')], [], '', 'feat', validator, []);

    const [, , , input] = provider.postInlineComment.mock.calls[0];
    expect(input.text).toContain(NOTE_VALIDATION_FAILED);
  });

  it('counts the inline comments that could not be posted', async () => {
    const { service, provider } = buildService();
    provider.postInlineComment.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('out of diff'));
    const validator = {
      hasModels: false,
      validateFindings: vi.fn(async (findings: object[]) => ({
        findings: findings.map((f) => ({ ...f, validationNotes: '' })),
        usage: [],
        discardedRound1: 0,
        discardedRound2: 0,
      })),
    };

    const result = await service.postFindings(
      'P',
      'r',
      1,
      [finding('one'), finding('two')],
      [],
      '',
      'feat',
      validator,
      [],
    );

    expect(result.failedComments).toBe(1);
  });

  it('names the failed review runs and the unposted comments in the summary', async () => {
    const { service, provider } = buildService();
    const validated = [{ ...finding('bug'), validationNotes: '' }];

    await service.postSummary(
      'P',
      'r',
      1,
      validated,
      '',
      [],
      [],
      [],
      0,
      0,
      [],
      ['M1 (generic)'],
      1,
      new MultiModelValidator([]),
      false,
      'c1',
    );

    const [, , , text] = provider.postGeneralComment.mock.calls[0];
    expect(text).toContain('*1 review run(s) failed, so their findings are missing: M1 (generic).*');
    expect(text).toContain('*1 of 1 inline comment(s) could not be posted.*');
  });
});
