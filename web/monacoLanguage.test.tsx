import { describe, expect, it } from 'vitest';

import { languageFor } from './monacoLanguage';

describe('languageFor', () => {
  it.each([
    ['app/models/user.rb', 'ruby'],
    ['lib/tasks/db.rake', 'ruby'],
    ['review.gemspec', 'ruby'],
    ['Gemfile', 'ruby'],
    ['Rakefile', 'ruby'],
    ['config.ru', 'ruby'],
    ['app/javascript/app.js', 'javascript'],
    ['web/scripts/dev.mjs', 'javascript'],
    ['src/Button.jsx', 'javascript'],
    ['src/api.ts', 'typescript'],
    ['web/App.tsx', 'typescript'],
    ['app/views/users/show.html.erb', 'html'],
    ['app/views/layouts/mail.erb', 'html'],
    ['public/404.html', 'html'],
    ['config/database.yml', 'yaml'],
    ['.github/workflows/ci.yaml', 'yaml'],
    ['package.json', 'json'],
    ['web/styles.css', 'css'],
    ['app/assets/stylesheets/app.scss', 'scss'],
    ['README.md', 'markdown'],
    ['db/structure.sql', 'sql'],
    ['bin/setup.sh', 'shell'],
    ['scripts/x.bash', 'shell'],
    ['tools/gen.py', 'python'],
    ['cmd/main.go', 'go'],
  ])('%s -> %s', (path, language) => {
    expect(languageFor(path)).toBe(language);
  });

  it('ignores extension case', () => {
    expect(languageFor('NOTES.MD')).toBe('markdown');
  });

  it('is undefined for files it does not know, so Monaco can still guess', () => {
    expect(languageFor('LICENSE')).toBeUndefined();
    expect(languageFor('src/lib.rs')).toBeUndefined();
  });
});
