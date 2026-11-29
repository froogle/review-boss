// Monaco language id for a repo path, for the languages our repos use. Passed explicitly to every
// editor because @monaco-editor/react's DiffEditor otherwise creates its models as plain "text".
// ERB has no Monaco grammar, so it is highlighted as HTML. Undefined = let Monaco guess from the
// model path.
const BY_EXTENSION: Record<string, string> = {
  rb: 'ruby',
  rake: 'ruby',
  gemspec: 'ruby',
  ru: 'ruby',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  erb: 'html',
  html: 'html',
  htm: 'html',
  yml: 'yaml',
  yaml: 'yaml',
  json: 'json',
  css: 'css',
  scss: 'scss',
  md: 'markdown',
  markdown: 'markdown',
  sql: 'sql',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  py: 'python',
  go: 'go',
};

const BY_NAME: Record<string, string> = { Gemfile: 'ruby', Rakefile: 'ruby' };

export function languageFor(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const byName = BY_NAME[name];
  if (byName !== undefined) return byName;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? BY_EXTENSION[name.slice(dot + 1).toLowerCase()] : undefined;
}
