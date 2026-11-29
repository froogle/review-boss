// jsdom has no EventSource. Components that subscribe to SSE (AgentSidebar) get a silent
// stand-in by default; tests that care stub their own with vi.stubGlobal.
if (!('EventSource' in globalThis)) {
  Object.assign(globalThis, {
    EventSource: class {
      addEventListener() {}
      close() {}
    },
  });
}

// user-event gives its mouse events a null `view` (own getter, set via Object.defineProperty);
// d3-drag (diagram nodes) reads event.view.document on mousedown. Default that view to the window.
if (typeof window !== 'undefined') {
  const define = Object.defineProperty;
  Object.defineProperty = <T>(obj: T, key: PropertyKey, desc: PropertyDescriptor): T => {
    if (key === 'view' && desc.get && obj instanceof UIEvent) {
      return define(obj, key, { ...desc, get: (): unknown => desc.get?.() ?? window });
    }
    return define(obj, key, desc);
  };
}

// jsdom has no SVG layout; React Flow measures edge labels with getBBox.
if (typeof SVGElement !== 'undefined' && !('getBBox' in SVGElement.prototype)) {
  Object.assign(SVGElement.prototype, { getBBox: () => ({ x: 0, y: 0, width: 0, height: 0 }) });
}
