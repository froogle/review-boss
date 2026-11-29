// Harness page for scripts/smokeMonaco.mjs: the real DiffEditor and CodeEditor on fixed Ruby and
// TypeScript files, so a headless browser can check syntax colours and diff tinting in a build.
// `window.smokeSwitch()` swaps both editors to the other file, remounting them by key as CodePane
// does, so the smoke run can check that switching files logs nothing.
import '../styles.css';
import '../themes.css';

import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { CodeEditor, DiffEditor } from '../DiffEditor';
import { useThreadDisplay } from '../threadDisplay';

// Ruby, so `#{…}` is Ruby interpolation: plain strings, not template literals.
const original =
  '# Says hello\nclass Greeter\n  def greet(name)\n    puts "Hello, #{name}"\n  end\nend\n';
const modified =
  '# Says hello\nclass Greeter\n  def greet(name, loud: false)\n    msg = "Hello, #{name}"\n    puts loud ? msg.upcase : msg\n  end\nend\n';
const code = `// Adds numbers\nexport function add(a: number, b: number): number {\n  return a + b; // 42\n}\n`;
const noop = () => {
  // the harness ignores selections
};

const original2 = `export const a = 1;\n`;
const modified2 = `export const a = 2;\nexport const b = 3;\n`;
const code2 = `# Notes\n\nSome *markdown*.\n`;

declare global {
  interface Window {
    smokeSwitch?: () => void;
  }
}

function Harness() {
  const [n, setN] = useState(0);
  useEffect(() => {
    // eslint-disable-next-line unicorn/no-global-object-property-assignment -- the smoke script calls window.smokeSwitch() from the headless browser
    window.smokeSwitch = () => setN((x) => x + 1);
  }, []);
  const first = n % 2 === 0;
  const display = useThreadDisplay();
  return (
    <div style={{ display: 'grid', gridTemplateRows: '1fr 1fr', height: '100vh' }}>
      <div data-smoke="diff">
        {first ? (
          <DiffEditor
            key="greeter"
            path="app/greeter.rb"
            original={original}
            modified={modified}
            threads={[]}
            threadDisplay={display}
            drafts={[]}
            onSelectLines={noop}
          />
        ) : (
          <DiffEditor
            key="a"
            path="src/a.ts"
            original={original2}
            modified={modified2}
            threads={[]}
            threadDisplay={display}
            drafts={[]}
            onSelectLines={noop}
          />
        )}
      </div>
      <div data-smoke="code">
        {first ? (
          <CodeEditor key="add" path="src/add.ts" content={code} drafts={[]} onSelectLines={noop} />
        ) : (
          <CodeEditor
            key="notes"
            path="NOTES.md"
            content={code2}
            drafts={[]}
            onSelectLines={noop}
          />
        )}
      </div>
    </div>
  );
}

const root = document.querySelector('#root');
if (!root) throw new Error('the harness page has no #root element');
createRoot(root).render(<Harness />);
