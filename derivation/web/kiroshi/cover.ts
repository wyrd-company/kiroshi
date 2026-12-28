// Covers a window with a screen that comes before everything else. The app beneath stays as it is: a modal
// `<dialog>` lies above everything the page draws, also what it draws later, and makes it inert. That does
// not stop the app's keyboard shortcuts, which listen on the window, so this does.

/** The screen over each covered window. A thread in its own window has a window of its own. */
const screens = new Map<Window, HTMLDialogElement>();
const guarded = new WeakSet<Window>();
const listeners = new Set<() => void>();

/** Whether the main window is covered. */
export const isCovered = (): boolean => screens.has(window);

export function subscribeCover(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Keeps the keys that a covered window gets from the app. Listeners on one target run in the order they
 * were added, so this has to come before the app's own.
 */
export function guardKeys(view: Window): void {
  if (guarded.has(view)) return;
  guarded.add(view);
  // Without a focused control the key goes to the page. It keeps its effect there: Tab leads into the screen.
  view.addEventListener("keydown", (event) => {
    const screen = screens.get(view);
    if (screen && !event.composedPath().includes(screen)) event.stopImmediatePropagation();
  }, true);
  // A key in the screen is for its controls, and ends here after them. What the app listens for before that,
  // it leaves alone inside `data-keybinding-capture`.
  view.addEventListener("keydown", (event) => {
    if (screens.has(view)) event.stopImmediatePropagation();
  });
}

/** Opens a screen over its window. The returned function takes it away and gives the focus back. */
export function cover(screen: HTMLDialogElement): () => void {
  const view = screen.ownerDocument.defaultView!;
  screens.set(view, screen);
  screen.showModal();
  for (const listener of [...listeners]) listener();
  return () => {
    screens.delete(view);
    screen.close();
    for (const listener of [...listeners]) listener();
  };
}

if (typeof window !== "undefined") guardKeys(window);
