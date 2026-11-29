import type { SpawnDetached } from '../exec';

// Opens a terminal emulator attached to a running agent's hc terminal (main.ts: xdg-terminal-exec).
export interface AgentTerminals {
  open(name: string): Promise<void>;
}

// "Open in terminal": `xdg-terminal-exec hc attach <name>` in the user's default terminal
// emulator (Linux, freedesktop xdg-terminal-exec), detached so the window outlives the request.
// When this fails, the UI shows the `hc attach` command to run by hand.
export const xdgTerminals = (spawn: SpawnDetached): AgentTerminals => ({
  open: (name) => spawn('xdg-terminal-exec', ['hc', 'attach', name]),
});
