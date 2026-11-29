import { describe, expect, it } from 'vitest';
import {
  TEAM_COMMENTS_SCOPED_QUERY,
  TEAM_COMMENTS_SCOPED_SINCE_QUERY,
  TEAM_ISSUES_SCOPED_QUERY,
  TEAM_ISSUES_SCOPED_SINCE_QUERY,
} from '../src/integrations/linear.service';
import { TEAM_SCOPE_IDS_QUERY } from '../src/integrations/linear-import-scope';

/**
 * Linear rejects a query whose variable type does not match the position it is used in
 * (HTTP 400 GRAPHQL_VALIDATION_FAILED: 'Variable "$issue" of type "IssueFilter!" used in position expecting type
 * "NullableIssueFilter"'). The scoped queries were first written without being run against Linear, so this pins the types
 * Linear's schema expects at each position. It is a hand-kept map of Linear's published schema, not a recording of a live call.
 *
 * Linear's schema (the positions the importer uses):
 *   Query.issues(filter: IssueFilter)       -> a variable passed there is an `IssueFilter`
 *   Query.comments(filter: CommentFilter)   -> `CommentFilter.issue` is a `NullableIssueFilter`
 */
const declared = (query: string, name: string): string | null => {
  const header = query.slice(0, query.indexOf('{'));
  const m = header.match(new RegExp(`\\$${name}:\\s*([A-Za-z]+!?)`));
  return m ? m[1]! : null;
};

describe('Linear queries declare the variable types Linear expects at each position', () => {
  it('a comment stream narrowed to the in-scope issues passes `$issue` as a NullableIssueFilter', () => {
    for (const q of [TEAM_COMMENTS_SCOPED_QUERY, TEAM_COMMENTS_SCOPED_SINCE_QUERY]) {
      expect(q).toContain('filter: { issue: $issue');
      expect(declared(q, 'issue')).toBe('NullableIssueFilter!');
    }
  });

  it('an issue stream narrowed to the scope passes `$filter` as an IssueFilter', () => {
    for (const q of [TEAM_ISSUES_SCOPED_QUERY, TEAM_ISSUES_SCOPED_SINCE_QUERY, TEAM_SCOPE_IDS_QUERY]) {
      expect(q).toMatch(/issues\([^)]*filter: \$filter/);
      expect(declared(q, 'filter')).toBe('IssueFilter!');
    }
  });

  it('the comment `$issue` is never declared as a plain IssueFilter (the failure Linear returned in production)', () => {
    for (const q of [TEAM_COMMENTS_SCOPED_QUERY, TEAM_COMMENTS_SCOPED_SINCE_QUERY]) {
      expect(declared(q, 'issue')).not.toBe('IssueFilter!');
    }
  });
});
