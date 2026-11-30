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

// jsdom has <dialog> without its modal API. Stand-ins for what a browser does: showModal() opens
// it; close() closes it and fires `close`; Escape, once the keydown has been dispatched and unless
// it was handled, fires a cancelable `cancel` at the open modal and closes it unless that was
// prevented.
if (typeof HTMLDialogElement !== 'undefined' && !('showModal' in HTMLDialogElement.prototype)) {
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '');
    },
    close(this: HTMLDialogElement) {
      if (!this.hasAttribute('open')) return;
      this.removeAttribute('open');
      this.dispatchEvent(new Event('close'));
    },
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    // After every keydown listener has run, like the browser's close request.
    queueMicrotask(() => {
      if (e.defaultPrevented) return;
      const dialog = [...document.querySelectorAll('dialog[open]')].at(-1);
      if (!(dialog instanceof HTMLDialogElement)) return;
      if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
    });
  });
}
