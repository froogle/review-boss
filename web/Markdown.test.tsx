import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { Markdown } from './Markdown';

afterEach(cleanup);

const md = (text: string) => render(<Markdown>{text}</Markdown>).container;

describe('Markdown', () => {
  it('renders bold, inline code, paragraphs and lists', () => {
    const c = md('**Bold** and `code`\n\nSecond para\n\n- one\n- two');
    expect(c.querySelector('strong')?.textContent).toBe('Bold');
    expect(c.querySelector('code')?.textContent).toBe('code');
    expect(c.querySelectorAll('p')).toHaveLength(2);
    expect(c.querySelectorAll('li')).toHaveLength(2);
    expect(c.textContent).not.toContain('**');
  });

  it('keeps single line breaks', () => {
    expect(md('line one\nline two').querySelector('br')).not.toBeNull();
  });

  it('highlights fenced code, using the fallback language when the fence has none', () => {
    const c = render(<Markdown language="ruby">{'```\ndef x; end\n```'}</Markdown>).container;
    expect(c.querySelector(':scope pre code')?.className).toContain('language-ruby');
    expect(c.querySelector(':scope pre code .hljs-keyword')?.textContent).toBe('def');
  });

  it('renders inline Markdown (titles) without block elements', () => {
    const c = render(
      <Markdown inline>{'Unused `require` in **lib**\n\n# not a heading'}</Markdown>,
    ).container;
    expect(c.querySelector('code')?.textContent).toBe('require');
    expect(c.querySelector('strong')?.textContent).toBe('lib');
    expect(c.querySelector('p, h1, div')).toBeNull();
  });

  it('lets long inline code wrap at its separators instead of jumping to a new line', () => {
    const c = md('with `Shipco::BaseEventProcessingService#find_parcel_submission` here');
    const code = c.querySelector('code');
    if (!code) throw new Error('no inline code');
    expect(code.textContent).toBe('Shipco::BaseEventProcessingService#find_parcel_submission');
    expect(code.querySelectorAll('wbr').length).toBeGreaterThanOrEqual(2);
  });

  it('marks bare file references in prose as code', () => {
    const c = md('STYLE.md says so, and see app/models/x.rb:17-20 too. Not e.g. this.');
    expect([...c.querySelectorAll('code.ref')].map((e) => e.textContent)).toEqual([
      'STYLE.md',
      'app/models/x.rb:17-20',
    ]);
  });

  it('turns path:line references into jump links when the file is in the PR', () => {
    const jumps: [string, number][] = [];
    const jump = {
      canJump: (f: string) => f === 'app/x.rb',
      jumpTo: (f: string, l: number) => {
        jumps.push([f, l]);
      },
    };
    const c = render(
      <Markdown jump={jump}>{'See `app/x.rb:17` and db/schema.rb:5980.'}</Markdown>,
    ).container;
    const buttons = [...c.querySelectorAll('button')];
    expect(buttons.map((b) => b.textContent)).toEqual(['app/x.rb:17']);
    const [button] = buttons;
    if (!button) throw new Error('no jump link');
    button.click();
    expect(jumps).toEqual([['app/x.rb', 17]]);
  });

  it('does not render raw HTML from untrusted content', () => {
    const c = md('hi <script>alert(1)</script> <img src=x onerror="alert(1)"> <b>x</b>');
    expect(c.querySelector('script')).toBeNull();
    expect(c.querySelector('img')).toBeNull();
    expect(c.querySelector('b')).toBeNull();
  });

  it('does not load images', () => {
    const c = md('![tracker](https://evil.example/p.png)');
    expect(c.querySelector('img')).toBeNull();
    expect(c.textContent).toContain('tracker');
  });

  it('opens http(s) and relative links in a new tab without an opener, and leaves other schemes dead', () => {
    const c = md(
      '[ok](https://example.com) [bad](javascript:alert(1)) [data](data:text/html,x) [rel](/x)',
    );
    const links = [...c.querySelectorAll('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://example.com', '/x']);
    for (const a of links) {
      expect(a.getAttribute('rel')).toBe('noopener noreferrer');
      expect(a.getAttribute('target')).toBe('_blank');
    }
    expect(c.textContent).toContain('bad');
    expect(c.textContent).toContain('data');
  });
});
