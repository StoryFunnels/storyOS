import { describe, expect, it } from 'vitest';
import { isTrelloCredentialHost, isTrelloFileHost, trelloFilePolicy } from './trello-files';
import { trelloAuthorization } from '../connections/providers/trello';

const auth = { api_key: 'k'.repeat(32), token: 't'.repeat(40) };
const policy = trelloFilePolicy(auth);

describe('the Trello file rule (ticket #1490): which addresses may be requested, and which one may carry the key and token', () => {
  it('allows https on Trello\'s own hosts and the object storage it serves files from', () => {
    for (const url of [
      'https://trello.com/1/cards/5f0000000000000000000001/attachments/5f0000000000000000000002/download/sample.png',
      'https://api.trello.com/1/cards/5f0000000000000000000001/attachments/5f0000000000000000000002',
      'https://trello-attachments.s3.amazonaws.com/5f0000000000000000000001/sample.png',
      'https://TRELLO.com:443/1/x',
    ]) expect(policy.allowFirst(url), url).toBe(true);
  });

  it('refuses every other host, a look-alike, plain http, an address with a user or password, and a port', () => {
    for (const url of [
      'https://evil.example/steal.png',
      'https://trello.com.evil.example/x',
      'https://eviltrello.com/x',
      'https://trello.com@evil.example/x',
      'https://sub.trello.com/x',
      'http://trello.com/1/x',
      'https://user:pw@trello.com/x',
      'https://user@trello.com/x',
      'https://trello.com:8443/x',
      'ftp://trello.com/x',
      'not a url',
      '',
    ]) expect(policy.allowFirst(url), url).toBe(false);
  });

  it('attaches the credential ONLY to trello.com and api.trello.com, never to the object storage or anything else', () => {
    const header = trelloAuthorization(auth);
    expect(policy.headersFor('https://trello.com/1/cards/x/attachments/y/download/a.png')['authorization']).toBe(header);
    expect(policy.headersFor('https://api.trello.com/1/x')['authorization']).toBe(header);
    for (const url of ['https://trello-attachments.s3.amazonaws.com/y/a.png?sig=1', 'https://evil.example/a.png', 'https://trello.com.evil.example/a.png', 'http://trello.com/a', 'https://user:pw@trello.com/a', 'https://trello.com:8443/a']) {
      expect(JSON.stringify(policy.headersFor(url)), url).not.toContain('authorization');
      expect(JSON.stringify(policy.headersFor(url)), url).not.toContain(auth.api_key);
      expect(JSON.stringify(policy.headersFor(url)), url).not.toContain(auth.token);
    }
  });

  it('names the same hosts in its two predicates', () => {
    expect(isTrelloCredentialHost('trello.com')).toBe(true);
    expect(isTrelloCredentialHost('trello-attachments.s3.amazonaws.com')).toBe(false);
    expect(isTrelloFileHost('trello-attachments.s3.amazonaws.com')).toBe(true);
    expect(isTrelloFileHost('amazonaws.com')).toBe(false);
  });
});
