import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkLines,
  mayHaveCi,
  parsePrGraphql,
  parsePrView,
  threadsOf,
  prLabel,
  prTooltip,
  reviewChip,
  reviewTooltip,
  summarizeChecks,
  type PrStatus,
} from './prStatus';

/** `gh pr view --json ...` as gh prints it, with overrides. */
function view(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    headRefName: 'session/hooks-capture-models',
    isDraft: false,
    mergedAt: null,
    number: 6,
    reviewDecision: '',
    state: 'OPEN',
    statusCheckRollup: [],
    title: 'Hook-based "waiting on you"',
    url: 'https://github.com/bits4breakfast/albedo/pull/6',
    ...over,
  });
}

const run = (name: string, status: string, conclusion: string, startedAt = '2026-10-16T21:00:00Z') => ({
  __typename: 'CheckRun',
  name,
  workflowName: 'CI',
  status,
  conclusion,
  startedAt,
  completedAt: status === 'COMPLETED' ? startedAt : '0001-01-01T00:00:00Z',
  detailsUrl: `https://github.com/o/r/actions/runs/1/job/${name}`,
});

const ctx = (context: string, state: string) => ({
  __typename: 'StatusContext',
  context,
  state,
  startedAt: '2026-10-16T21:00:00Z',
  targetUrl: 'https://ci.example.com/build/1',
});

describe('parsePrView', () => {
  it('parses the real PR #6 shape (open, no checks, empty review decision)', () => {
    // Verbatim from `gh pr view 6 -R bits4breakfast/albedo --json ...`.
    const pr = parsePrView(
      '{"headRefName":"session/hooks-capture-models","isDraft":false,"mergedAt":null,"number":6,"reviewDecision":"","state":"OPEN","statusCheckRollup":[],"title":"Hook-based \\"waiting on you\\"","url":"https://github.com/bits4breakfast/albedo/pull/6"}',
    );
    expect(pr).toMatchObject({
      number: 6,
      state: 'open',
      review: null,
      checks: { kind: 'none' },
      url: 'https://github.com/bits4breakfast/albedo/pull/6',
    });
    expect(prLabel(pr!)).toEqual({ glyph: '', text: 'Open', tone: 'quiet' });
  });

  it('keeps the base the PR merges into, and reads a missing one as empty', () => {
    expect(parsePrView(view({ baseRefName: 'add-export' }))?.baseRefName).toBe('add-export');
    expect(parsePrView(view())?.baseRefName).toBe('');
  });

  it('maps the four states, draft and merged included', () => {
    expect(parsePrView(view({ isDraft: true }))?.state).toBe('draft');
    expect(parsePrView(view({ state: 'CLOSED' }))?.state).toBe('closed');
    expect(parsePrView(view({ state: 'MERGED', mergedAt: '2026-10-16T21:43:26Z' }))?.state).toBe('merged');
    // mergedAt alone is enough: GitHub never un-merges.
    expect(parsePrView(view({ mergedAt: '2026-10-16T21:43:26Z' }))?.state).toBe('merged');
  });

  it('maps review decisions', () => {
    expect(parsePrView(view({ reviewDecision: 'APPROVED' }))?.review).toBe('approved');
    expect(parsePrView(view({ reviewDecision: 'CHANGES_REQUESTED' }))?.review).toBe('changes-requested');
    expect(parsePrView(view({ reviewDecision: 'REVIEW_REQUIRED' }))?.review).toBe('review-required');
  });

  it('returns null for anything that is not a PR', () => {
    expect(parsePrView('')).toBeNull();
    expect(parsePrView('no pull requests found for branch "x"')).toBeNull();
    expect(parsePrView('[]')).toBeNull();
    expect(parsePrView('{"title":"x"}')).toBeNull();
  });
});

describe('checks', () => {
  it('mixes CheckRun and StatusContext shapes', () => {
    const lines = checkLines([
      run('build', 'COMPLETED', 'SUCCESS'),
      run('lint', 'COMPLETED', 'FAILURE'),
      run('e2e', 'IN_PROGRESS', ''),
      ctx('ci/jenkins', 'ERROR'),
      ctx('deploy/preview', 'PENDING'),
      ctx('coverage', 'SUCCESS'),
    ]);
    expect(lines.map((l) => [l.name, l.bucket])).toEqual([
      ['CI / lint', 'fail'],
      ['ci/jenkins', 'fail'],
      ['CI / e2e', 'pending'],
      ['deploy/preview', 'pending'],
      ['CI / build', 'pass'],
      ['coverage', 'pass'],
    ]);
    expect(summarizeChecks(lines)).toEqual({ kind: 'failing', failing: 2, total: 6 });
    expect(lines.find((l) => l.name === 'coverage')?.url).toBe('https://ci.example.com/build/1');
  });

  it('collapses reruns: the latest run of a job wins', () => {
    const lines = checkLines([
      run('test', 'COMPLETED', 'FAILURE', '2026-10-16T21:00:00Z'),
      run('test', 'COMPLETED', 'SUCCESS', '2026-10-16T21:10:00Z'),
      // Out of order in the array, older by time: must not resurrect the red.
      run('build', 'COMPLETED', 'SUCCESS', '2026-10-16T21:10:00Z'),
      run('build', 'COMPLETED', 'FAILURE', '2026-10-16T20:00:00Z'),
    ]);
    expect(summarizeChecks(lines)).toEqual({ kind: 'passing', total: 2 });
  });

  it('failing outranks pending, pending outranks passing', () => {
    expect(summarizeChecks(checkLines([run('a', 'QUEUED', ''), run('b', 'COMPLETED', 'TIMED_OUT')]))).toEqual({
      kind: 'failing',
      failing: 1,
      total: 2,
    });
    expect(summarizeChecks(checkLines([run('a', 'QUEUED', ''), run('b', 'COMPLETED', 'SUCCESS')]))).toEqual({
      kind: 'pending',
      pending: 1,
      total: 2,
    });
  });

  it('skipped and neutral are not counted; all-skipped is "none"', () => {
    const lines = checkLines([run('a', 'COMPLETED', 'SKIPPED'), run('b', 'COMPLETED', 'NEUTRAL')]);
    expect(lines.every((l) => l.bucket === 'skipped')).toBe(true);
    expect(summarizeChecks(lines)).toEqual({ kind: 'none' });
  });

  it('treats an unknown completed conclusion as failing, not passing', () => {
    expect(checkLines([run('a', 'COMPLETED', 'SOMETHING_NEW')])[0]?.bucket).toBe('fail');
  });

  it('handles entries without __typename by shape', () => {
    const lines = checkLines([
      { context: 'legacy', state: 'FAILURE' },
      { name: 'job', status: 'COMPLETED', conclusion: 'SUCCESS' },
    ]);
    expect(lines.map((l) => l.bucket)).toEqual(['fail', 'pass']);
  });

  it('ignores junk in the rollup', () => {
    expect(checkLines(null)).toEqual([]);
    expect(checkLines([null, 3, 'x'])).toEqual([]);
  });
});

describe('labels', () => {
  const parsed = (over: Record<string, unknown>) => parsePrView(view(over))!;

  it('says the badge words the task asks for', () => {
    expect(prLabel(parsed({ statusCheckRollup: [run('a', 'COMPLETED', 'SUCCESS')] }))).toEqual({
      glyph: '✓',
      text: 'Checks',
      tone: 'pass',
    });
    expect(
      prLabel(
        parsed({ statusCheckRollup: [run('a', 'COMPLETED', 'FAILURE'), ctx('b', 'FAILURE')] }),
      ),
    ).toEqual({ glyph: '✗', text: '2 Failing', tone: 'fail' });
    expect(prLabel(parsed({ statusCheckRollup: [run('a', 'IN_PROGRESS', '')] })).tone).toBe('pending');
    expect(prLabel(parsed({ state: 'MERGED', statusCheckRollup: [run('a', 'COMPLETED', 'FAILURE')] }))).toEqual({
      glyph: '',
      text: 'Merged',
      tone: 'merged',
    });
    expect(prLabel(parsed({ isDraft: true, statusCheckRollup: [run('a', 'COMPLETED', 'SUCCESS')] })).text).toBe(
      'Draft · Checks',
    );
  });

  it('tooltip carries review, counts and the failing jobs first', () => {
    const tip = prTooltip(
      parsed({
        reviewDecision: 'CHANGES_REQUESTED',
        statusCheckRollup: [run('ok', 'COMPLETED', 'SUCCESS'), run('bad', 'COMPLETED', 'FAILURE')],
      }),
      { clickable: true },
    );
    expect(tip.split('\n')).toEqual([
      '#6 Hook-based "waiting on you"',
      'open · changes requested · 1 of 2 checks failing',
      '✗ CI / bad',
      '✓ CI / ok',
      'Click to open on GitHub',
    ]);
  });
});

/** `latestReviews` entries as gh prints them (id empty, body kept). */
const rev = (login: string, state: string, submittedAt = '2026-10-30T18:23:44Z') => ({
  id: '',
  author: { login },
  authorAssociation: 'MEMBER',
  body: 'a long review body nobody needs here',
  submittedAt,
  includesCreatedEdit: false,
  reactionGroups: [],
  state,
  commit: { oid: '' },
});

describe('parsePrView: reviews (#180)', () => {
  it('keeps approvals and change requests, the requested reviewers and the author', () => {
    const p = parsePrView(
      view({
        reviewDecision: 'APPROVED',
        latestReviews: [rev('copilot-pull-request-reviewer', 'COMMENTED'), rev('alice', 'APPROVED')],
        reviewRequests: [
          { __typename: 'User', login: 'bob' },
          { __typename: 'Team', name: 'acme-core', slug: 'acme-core' },
        ],
        author: { id: 'x', is_bot: false, login: 'octo', name: 'Octo Cat' },
      }),
    )!;
    expect(p.review).toBe('approved');
    expect(p.reviews).toEqual([{ author: 'alice', state: 'approved', submittedAt: '2026-10-30T18:23:44Z' }]);
    expect(p.reviewRequests).toEqual(['bob', 'acme-core']);
    expect(p.author).toBe('octo');
  });

  it('with no decision from GitHub, falls back to the latest reviews: changes outrank approvals', () => {
    const decide = (...reviews: ReturnType<typeof rev>[]) =>
      parsePrView(view({ reviewDecision: '', latestReviews: reviews }))!.review;
    expect(decide(rev('alice', 'APPROVED'), rev('carol', 'CHANGES_REQUESTED'))).toBe('changes-requested');
    expect(decide(rev('alice', 'APPROVED'), rev('bot', 'COMMENTED'))).toBe('approved');
    expect(decide(rev('bot', 'COMMENTED'), rev('erin', 'DISMISSED'))).toBeNull();
    expect(decide()).toBeNull();
  });

  it("GitHub's decision wins over the reviews when it has one", () => {
    const p = parsePrView(view({ reviewDecision: 'REVIEW_REQUIRED', latestReviews: [rev('alice', 'APPROVED')] }))!;
    expect(p.review).toBe('review-required');
  });

  it('tolerates a gh that does not send the fields at all', () => {
    const p = parsePrView(view())!;
    expect(p.reviews).toEqual([]);
    expect(p.reviewRequests).toEqual([]);
    expect(p.author).toBe('');
  });
});

describe('reviewChip (#180)', () => {
  const base = (over: Partial<PrStatus> = {}): PrStatus => ({ ...parsePrView(view())!, author: 'octo', ...over });

  it('maps the three states to a glyph, the words and a tone', () => {
    expect(reviewChip(base({ review: 'approved' }), null)).toMatchObject({ glyph: '✓', text: 'Approved', tone: 'pass' });
    expect(reviewChip(base({ review: 'changes-requested' }), null)).toMatchObject({
      glyph: '✎',
      text: 'Changes Requested',
      tone: 'warn',
    });
    expect(reviewChip(base({ review: 'review-required' }), null)).toMatchObject({
      glyph: '◷',
      text: 'Awaiting Review',
      tone: 'quiet',
    });
  });

  it('shows nothing unless the PR is open', () => {
    for (const state of ['draft', 'merged', 'closed'] as const) {
      expect(reviewChip(base({ state, review: 'approved' }), null)).toBeNull();
    }
  });

  it('no decision and nobody asked is no chip; a reviewer asked is Awaiting Review', () => {
    expect(reviewChip(base(), null)).toBeNull();
    expect(reviewChip(base({ reviewRequests: ['bob'] }), null)?.kind).toBe('awaiting');
  });

  it("hides Awaiting Review on the viewer's own PR with nobody asked, and only then", () => {
    const own = base({ review: 'review-required', author: 'Octo' });
    expect(reviewChip(own, 'octo')).toBeNull();
    // Unknown login: hide nothing.
    expect(reviewChip(own, null)?.kind).toBe('awaiting');
    // Someone else's PR.
    expect(reviewChip(own, 'alice')?.kind).toBe('awaiting');
    // A reviewer was asked: it is a real wait.
    expect(reviewChip({ ...own, reviewRequests: ['bob'] }, 'octo')?.kind).toBe('awaiting');
    // Approved stays, whoever the author is.
    expect(reviewChip({ ...own, review: 'approved' }, 'octo')?.kind).toBe('approved');
  });

  it('the tooltip names who approved, who asked for changes and who is asked', () => {
    const t = reviewTooltip(
      base({
        reviews: [
          { author: 'alice', state: 'approved', submittedAt: '' },
          { author: 'bob', state: 'approved', submittedAt: '' },
          { author: 'carol', state: 'changes-requested', submittedAt: '' },
        ],
        reviewRequests: ['dave', 'erin', 'frank'],
      }),
    );
    expect(t.split('\n')).toEqual([
      'Changes requested by carol',
      'Approved by alice and bob',
      'Review requested from dave, erin and frank',
      'Click to open the reviews on GitHub',
    ]);
  });
});

describe('mergeable and mergeStateStatus (#236)', () => {
  const view = (extra: Record<string, unknown>) =>
    parsePrView(JSON.stringify({ number: 3, state: 'OPEN', headRefName: 'b', ...extra }))!;

  it('reads both, lower-cased', () => {
    const pr = view({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' });
    expect(pr.mergeable).toBe('conflicting');
    expect(pr.mergeState).toBe('dirty');
    expect(view({ mergeable: 'MERGEABLE', mergeStateStatus: 'HAS_HOOKS' })).toMatchObject({ mergeable: 'mergeable', mergeState: 'has-hooks' });
    for (const s of ['CLEAN', 'BLOCKED', 'BEHIND', 'UNSTABLE', 'DRAFT']) {
      expect(view({ mergeStateStatus: s }).mergeState).toBe(s.toLowerCase());
    }
  });

  it('UNKNOWN, missing, or anything new is unknown', () => {
    expect(view({ mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' })).toMatchObject({ mergeable: 'unknown', mergeState: 'unknown' });
    expect(view({})).toMatchObject({ mergeable: 'unknown', mergeState: 'unknown' });
    expect(view({ mergeable: 7, mergeStateStatus: 'SOMETHING_NEW' })).toMatchObject({ mergeable: 'unknown', mergeState: 'unknown' });
  });
});

describe('parsePrGraphql (#278)', () => {
  const fixture = readFileSync(new URL('./fixtures/pr-graphql.json', import.meta.url), 'utf8');
  const doc = () => JSON.parse(fixture) as { data: { repository: { pullRequests: { nodes: Record<string, unknown>[] } } } };

  it('reads the PR as `gh pr view` does, plus its review threads', () => {
    const pr = parsePrGraphql(fixture, 'abc-1234-export')!;
    expect(pr).toMatchObject({
      number: 12,
      state: 'open',
      headRefName: 'abc-1234-export',
      baseRefName: 'main',
      headSha: '0123456789abcdef0123456789abcdef01234567',
      review: 'changes-requested',
      reviews: [{ author: 'alice', state: 'changes-requested', submittedAt: '2026-11-06T09:00:00Z' }],
      reviewRequests: ['carol', 'Platform'],
      author: 'octo',
      mergeable: 'mergeable',
      mergeState: 'blocked',
      reviewThreads: { total: 3, unresolved: 2 },
    });
    // The rerun collapsed, the workflow named, the status context kept.
    expect(pr.lines).toEqual([
      { name: 'deploy/preview', bucket: 'pending', url: 'https://preview.example/12' },
      { name: 'CI / linux', bucket: 'pass', url: 'https://github.com/acme/widgets/actions/runs/3/job/4' },
    ]);
    expect(pr.checks).toEqual({ kind: 'pending', pending: 1, total: 2 });
  });

  it('picks an open PR over a newer closed one, as gh does', () => {
    const d = doc();
    d.data.repository.pullRequests.nodes.reverse();
    expect(parsePrGraphql(JSON.stringify(d), 'abc-1234-export')?.number).toBe(12);
  });

  it('keeps no threads for a closed or merged PR: nothing reads them then', () => {
    const d = doc();
    d.data.repository.pullRequests.nodes.shift();
    const closed = parsePrGraphql(JSON.stringify(d), 'abc-1234-export')!;
    expect(closed.state).toBe('closed');
    expect(closed.reviewThreads).toBeNull();
  });

  it('keeps them for a draft', () => {
    const d = doc();
    d.data.repository.pullRequests.nodes[0]!.isDraft = true;
    expect(parsePrGraphql(JSON.stringify(d), 'abc-1234-export')?.reviewThreads).toEqual({ total: 3, unresolved: 2 });
  });

  it('only a PR whose head is the branch', () => {
    expect(parsePrGraphql(fixture, 'abc-9999-other')).toBeNull();
  });

  describe('the evidence that the repository runs CI (#475)', () => {
    /** The fixture with the evidence fields set: none of them a sign of CI unless overridden. */
    function withEvidence(
      over: { defaultWorkflows?: unknown; headWorkflows?: unknown; baseRef?: unknown } = {},
    ): string {
      const d = doc() as unknown as { data: { repository: Record<string, unknown> & { pullRequests: { nodes: Record<string, unknown>[] } } } };
      const repo = d.data.repository;
      repo.defaultWorkflows = 'defaultWorkflows' in over ? over.defaultWorkflows : null;
      repo.headWorkflows = 'headWorkflows' in over ? over.headWorkflows : null;
      repo.pullRequests.nodes[0]!.baseRef =
        'baseRef' in over ? over.baseRef : { refUpdateRule: null, target: { statusCheckRollup: null } };
      for (const k of ['defaultWorkflows', 'headWorkflows'] as const) if (over[k] === undefined && k in over) delete repo[k];
      return JSON.stringify(d);
    }
    const evidence = (json: string) => parsePrGraphql(json, 'abc-1234-export')!.ciEvidence;

    it('no workflows, nothing on the base, no required check: no sign of CI', () => {
      const e = evidence(withEvidence());
      expect(e).toEqual({ workflows: false, baseChecks: false, requiredChecks: [] });
      expect(mayHaveCi(e)).toBe(false);
    });

    it('workflows on the default or head branch, a rollup on the base tip, or a required check: CI', () => {
      expect(evidence(withEvidence({ defaultWorkflows: { __typename: 'Tree' } }))?.workflows).toBe(true);
      expect(evidence(withEvidence({ headWorkflows: { __typename: 'Tree' } }))?.workflows).toBe(true);
      const base = evidence(withEvidence({ baseRef: { refUpdateRule: null, target: { statusCheckRollup: { state: 'SUCCESS' } } } }));
      expect(base?.baseChecks).toBe(true);
      const required = evidence(
        withEvidence({ baseRef: { refUpdateRule: { requiredStatusCheckContexts: ['ci/build'] }, target: { statusCheckRollup: null } } }),
      );
      expect(required?.requiredChecks).toEqual(['ci/build']);
      for (const e of [base, required]) expect(mayHaveCi(e)).toBe(true);
    });

    it('any part not read is not known, and not known is CI', () => {
      expect(evidence(withEvidence({ defaultWorkflows: undefined }))).toBeNull();
      expect(evidence(withEvidence({ baseRef: null }))).toBeNull();
      expect(evidence(withEvidence({ baseRef: { target: { statusCheckRollup: null } } }))).toBeNull();
      expect(evidence(withEvidence({ baseRef: { refUpdateRule: null, target: {} } }))).toBeNull();
      expect(evidence(withEvidence({ baseRef: { refUpdateRule: {}, target: { statusCheckRollup: null } } }))).toBeNull();
      expect(evidence(fixture)).toBeNull();
      expect(mayHaveCi(null)).toBe(true);
      expect(mayHaveCi(undefined)).toBe(true);
    });
  });

  it('a bot author as `gh pr view` prints it', () => {
    const d = doc();
    d.data.repository.pullRequests.nodes[0]!.author = { __typename: 'Bot', login: 'dependabot' };
    expect(parsePrGraphql(JSON.stringify(d), 'abc-1234-export')?.author).toBe('app/dependabot');
  });

  it('null for an error answer, no PR, or anything else', () => {
    expect(parsePrGraphql('{"data":{"repository":null},"errors":[{"message":"x"}]}', 'b')).toBeNull();
    expect(parsePrGraphql('{"data":{"repository":{"pullRequests":{"nodes":[]}}}}', 'b')).toBeNull();
    expect(parsePrGraphql('', 'b')).toBeNull();
    expect(parsePrGraphql('[]', 'b')).toBeNull();
  });

  it('threads GitHub did not give are unknown, not none', () => {
    const d = doc();
    delete d.data.repository.pullRequests.nodes[0]!.reviewThreads;
    expect(parsePrGraphql(JSON.stringify(d), 'abc-1234-export')?.reviewThreads).toBeNull();
    expect(threadsOf({ totalCount: 'x', nodes: [] })).toBeNull();
    expect(threadsOf({ totalCount: 0, nodes: [] })).toEqual({ total: 0, unresolved: 0 });
  });

  it('`gh pr view` output carries no threads', () => {
    expect(parsePrView(JSON.stringify({ number: 1, state: 'OPEN', headRefName: 'b' }))?.reviewThreads).toBeUndefined();
  });
});
