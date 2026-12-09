import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { Field } from '@/components/table-view/use-table-data';
import { YoutubeConnectNote, YoutubeUploadFields, type YoutubeUploadValues } from './youtube-upload-fields';

const fields = [
  { id: 'vid', type: 'attachment', displayName: 'Video file' },
  { id: 'cover', type: 'attachment', displayName: 'Cover' },
  { id: 'name', type: 'text', displayName: 'Name' },
] as unknown as Field[];
const channel = { id: 'UC' + 'a'.repeat(22), name: 'Studio channel', type: 'youtube_channel', handle: '@studio' };

function render(value: Partial<YoutubeUploadValues> = {}, accounts = [channel], warnings: Array<{ code: string; message: string }> = []) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(['connections', 'ws1', 'social-accounts', 'c1'], { accounts, warnings });
  const full: YoutubeUploadValues = { connection_id: 'c1', text: '', ...value };
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(YoutubeUploadFields, { ws: 'ws1', fields, value: full, onChange: () => {} })),
  );
}

describe('the YouTube upload fields (ticket #1359 AC1)', () => {
  it('asks for the channel and never picks one, even when there is exactly one', () => {
    const out = render();
    expect(out).toContain('Choose a channel…');
    expect(out).toContain('Studio channel (@studio)');
    expect(out).not.toMatch(/<option value="UC[a-z]+" selected/);
    expect(out).toContain('Nothing is uploaded to an unnamed channel.');
  });
  it('lists only attachment fields for the video, and asks for one', () => {
    const out = render();
    expect(out).toContain('Video file (first file)');
    expect(out).toContain('Cover (first file)');
    expect(out).not.toContain('>Name (first file)');
    expect(out).toContain('Choose the attachment field that holds the video.');
  });
  it('shows Private as the default and Public as a deliberate choice', () => {
    const out = render();
    expect(out).toContain('Private (default)');
    expect(out).toContain('Unlisted');
    expect(out).toContain('Public — anyone can watch');
    expect(out).toMatch(/<option value="private" selected/);
    expect(render({ privacy: 'public' })).toMatch(/<option value="public" selected/);
  });
  it('counts the title in characters and the description in bytes, each against its own limit', () => {
    const out = render({ title: 'a'.repeat(101), text: 'é'.repeat(2501) });
    expect(out).toContain('101 / 100');
    expect(out).toContain('5002 / 5000 bytes');
    expect(out).toContain('Over YouTube&#x27;s 100 character limit.');
    expect(out).toContain('byte limit for a description');
  });
  it('has no link or image field: they do not apply to an upload', () => {
    const out = render();
    expect(out).not.toContain('aria-label="Link"');
    expect(out).not.toContain('No image');
  });
  it('shows the API warning about a missing channel', () => {
    expect(render({}, [], [{ code: 'no_channel', message: 'This Google account has no YouTube channel.' }])).toContain('no YouTube channel');
  });
  it('is clean when everything is chosen', () => {
    const out = render({ account_id: channel.id, video_field_id: 'vid', title: 'Launch', text: 'About it' });
    expect(out).not.toContain('text-error');
  });
});

describe('a self-managed install without the Google app (ticket #1359 AC3)', () => {
  it('says what an administrator must do, with no Connect button or link', () => {
    const out = renderToStaticMarkup(createElement(YoutubeConnectNote, { ws: 'ws1', operatorConfig: true }));
    expect(out).toContain('An administrator needs to add the YouTube app keys.');
    expect(out).not.toContain('<a ');
    expect(out).not.toContain('Connect');
  });
  it('points to Connections when it can be connected', () => {
    const out = renderToStaticMarkup(createElement(YoutubeConnectNote, { ws: 'ws1', operatorConfig: false }));
    expect(out).toContain('/w/ws1/settings/connections');
  });
});
