/** One explicit activation can focus at most one view, even if that view remounts. */
export function requestPanelFocus(
  doc: Document,
  thread: string,
  surface: string,
) {
  const initial = doc.activeElement;
  const launcher = initial?.closest('[role="menu"]')
    ? doc.querySelector(
        '[data-right-panel-tab-list] button[aria-haspopup="menu"]',
      )
    : null;
  let origin: {
    initial: Element | null;
    launcher: Element | null;
  } | null = { initial, launcher };

  return {
    thread,
    surface,
    cancel() {
      origin = null;
    },
    take() {
      const request = origin;
      origin = null;
      if (!request) return false;
      const active = doc.activeElement;
      return (
        active === request.initial ||
        (request.launcher !== null && active === request.launcher) ||
        (active === doc.body && request.initial?.isConnected === false)
      );
    },
  };
}

export type PanelFocusRequest = ReturnType<typeof requestPanelFocus>;
