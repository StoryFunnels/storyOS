import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8');
const rule = (selector: string) => {
  const i = css.indexOf(selector);
  return i < 0 ? '' : css.slice(i, css.indexOf('}', i));
};

describe('browser controls follow the theme (ticket #1560)', () => {
  it('light is declared on :root, dark on the dark root and on the dark scope', () => {
    expect(rule(':root {')).toMatch(/color-scheme:\s*light/);
    const dark = rule(":root[data-theme='dark'],");
    expect(dark).toMatch(/color-scheme:\s*dark/);
    expect(dark).toContain('.theme-dark-scope');
  });
  it('pages drawn light whatever the theme pin their controls light: the public view and the signature pad', () => {
    expect(readFileSync(new URL('../app/v/[token]/public-view-client.tsx', import.meta.url), 'utf8')).toMatch(/\[color-scheme:light\]/);
    expect(readFileSync(new URL('../app/sign/[token]/signature-pad.tsx', import.meta.url), 'utf8')).toMatch(/\[color-scheme:light\]/);
  });
});
