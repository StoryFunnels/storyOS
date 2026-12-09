import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildSchema, parse, validate, type GraphQLSchema } from 'graphql';

/**
 * Ticket 1395 — every GraphQL document the Linear importer sends is validated against a committed copy of Linear's PUBLIC schema.
 *
 * Why: two scoped comment queries declared `$issue: IssueFilter!` where Linear expects `NullableIssueFilter`; Linear answered
 * every team's import with HTTP 400 GRAPHQL_VALIDATION_FAILED, and nothing in CI could see it because the queries had only ever been
 * strings. The hand-kept map in linear-query-variable-types.test.ts covers the one position that bit us; this covers all of them:
 * unknown fields, wrong variable types, wrong argument names and positions, missing required arguments, unused variables.
 *
 * Offline by construction: the schema is test/fixtures/linear/schema.graphql (source and date in its header, refreshed by
 * `pnpm --filter @storyos/api linear:schema:refresh`). No API key, no network, no workspace data.
 *
 * The set of operations is not a list kept here. It is discovered (every exported string in the Linear integration modules that is
 * a query or mutation), and a second check reads the SOURCE text for operations that were never exported, so a new query cannot
 * join the importer without being validated, and a query cannot hide by being a private constant.
 */
const INTEGRATIONS = resolve(__dirname, '../src/integrations');
const schema: GraphQLSchema = buildSchema(readFileSync(resolve(__dirname, 'fixtures/linear/schema.graphql'), 'utf8'));

const sourceFiles = readdirSync(INTEGRATIONS).filter((f) => /^linear.*\.ts$/.test(f) && !f.endsWith('.test.ts'));

const OPERATION_START = /^\s*(query|mutation)\s+[A-Za-z_]\w*\s*[({]/;

interface Found { file: string; exportName: string; document: string }

const discover = async (): Promise<Found[]> => {
  const found: Found[] = [];
  for (const file of sourceFiles) {
    const mod = (await import(/* @vite-ignore */ resolve(INTEGRATIONS, file))) as Record<string, unknown>;
    for (const [exportName, value] of Object.entries(mod)) {
      if (typeof value === 'string' && OPERATION_START.test(value)) found.push({ file, exportName, document: value });
    }
  }
  return found;
};

const errorsFor = (document: string): string[] => {
  let ast;
  try {
    ast = parse(document);
  } catch (e) {
    return [`syntax: ${(e as Error).message}`];
  }
  return validate(schema, ast).map((e) => e.message);
};

describe('every Linear query and mutation the importer sends is valid against Linear\'s published schema', () => {
  it('discovers the importer\'s operations (a guard against the discovery itself going blind)', async () => {
    const found = await discover();
    const names = found.map((f) => f.exportName);
    // Streams the ticket names, plus a mutation. If an import of these stops being found, the loop below would pass on nothing.
    for (const must of ['TEAMS_QUERY', 'TEAM_ISSUES_QUERY', 'TEAM_COMMENTS_SCOPED_QUERY', 'TEAM_SCOPE_IDS_QUERY', 'TEAM_ISSUE_COUNT_QUERY', 'COMMENT_CREATE_MUTATION']) {
      expect(names).toContain(must);
    }
    expect(found.length).toBeGreaterThanOrEqual(30);
    expect(found.some((f) => /^\s*mutation\b/.test(f.document))).toBe(true);
  });

  it('every discovered operation passes graphql-js validation against the schema', async () => {
    const failures = (await discover())
      .map((f) => ({ where: `${f.file} ${f.exportName}`, errors: errorsFor(f.document) }))
      .filter((r) => r.errors.length > 0);
    expect(failures).toEqual([]);
  });

  it('no operation hides in the source as a non-exported string: every operation name written in the source was validated', async () => {
    const validated = new Set((await discover()).map((f) => /^\s*(?:query|mutation)\s+([A-Za-z_]\w*)/.exec(f.document)![1]!));
    const written: Array<{ file: string; name: string }> = [];
    for (const file of sourceFiles) {
      const text = readFileSync(resolve(INTEGRATIONS, file), 'utf8');
      for (const m of text.matchAll(/[`'"](?:query|mutation)\s+([A-Za-z_]\w*)\s*[({]/g)) written.push({ file, name: m[1]! });
    }
    expect(written.length).toBeGreaterThan(0);
    const unvalidated = written.filter((w) => !validated.has(w.name));
    expect(unvalidated).toEqual([]);
  });
});

describe('the validator bites (negative controls: each is a real bug class and must be rejected)', () => {
  it('the original incident: $issue declared IssueFilter! where Linear expects NullableIssueFilter', () => {
    const bad = 'query C($after: String, $issue: IssueFilter!) { comments(first: 10, after: $after, filter: { issue: $issue }) { nodes { id } } }';
    const good = bad.replace('IssueFilter!', 'NullableIssueFilter!');
    expect(errorsFor(bad).join('\n')).toMatch(/Variable "\$issue" of type "IssueFilter!" used in position expecting type "NullableIssueFilter"/);
    expect(errorsFor(good)).toEqual([]);
  });

  it('an unknown field', () => {
    expect(errorsFor('query T { teams(first: 1) { nodes { id notARealField } } }').join('\n')).toMatch(/Cannot query field "notARealField"/);
  });

  it('an unknown argument', () => {
    expect(errorsFor('query T { teams(first: 1, bogus: 2) { nodes { id } } }').join('\n')).toMatch(/Unknown argument "bogus"/);
  });

  it('a variable of the wrong scalar type', () => {
    expect(errorsFor('query T($id: Int!) { team(id: $id) { id } }').join('\n')).toMatch(/used in position expecting type "String!"/);
  });

  it('an unused variable (a declared-but-never-sent parameter)', () => {
    expect(errorsFor('query T($id: String!, $x: String) { team(id: $id) { id } }').join('\n')).toMatch(/Variable "\$x" is never used/);
  });
});
