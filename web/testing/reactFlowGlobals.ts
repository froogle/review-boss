import { vi } from 'vitest';

// React Flow measures nodes with ResizeObserver and reads transforms with DOMMatrixReadOnly,
// neither of which jsdom has. Stub them per test; vi.unstubAllGlobals() removes them.
export function stubReactFlowGlobals() {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'DOMMatrixReadOnly',
    class {
      m22 = 1;
    },
  );
}
