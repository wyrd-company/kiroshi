// Covers a window with a screen that comes before everything else. The app beneath stays as it is: a modal
// `<dialog>` lies above everything the page draws, also what it draws later, and makes it inert. That does
// not stop the keys, which the app and its dialogs hear on the window and the document, so this does.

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
 * Whether a control of the screen takes a key itself. Every other one keeps its effect in the browser, such
 * as Tab, Enter on a button and Ctrl+V, and nothing else hears it.
 */
function isForScreen(event: KeyboardEvent, screen: HTMLDialogElement, view: Window): boolean {
  // Only the main window's screen has more than a button.
  if (view !== window || !event.composedPath().includes(screen)) return false;
  if (event.ctrlKey || event.metaKey || event.altKey) return false;
  // Escape closes an open picker. A dialog of the app beneath would take it for itself.
  return event.key !== "Escape" || screen.querySelector("[aria-expanded=true]") !== null;
}

/**
 * Keeps the keys that a covered window gets from the app. Listeners on one target run in the order they
 * were added, so this has to come before the app's own.
 */
export function guardKeys(view: Window): void {
  if (guarded.has(view)) return;
  guarded.add(view);
  view.addEventListener("keydown", (event) => {
    const screen = screens.get(view);
    if (screen && !isForScreen(event, screen, view)) event.stopImmediatePropagation();
  }, true);
}

/** Opens a screen over its window. The returned function takes it away and gives the focus back. */
export function cover(screen: HTMLDialogElement): () => void {
  const { defaultView, documentElement: root } = screen.ownerDocument;
  const view = defaultView!;
  // A key that the screen has taken goes no further. React listens below this, and the app above it.
  const end = (event: Event) => event.stopPropagation();
  root.addEventListener("keydown", end);
  screens.set(view, screen);
  screen.showModal();
  for (const listener of [...listeners]) listener();
  return () => {
    root.removeEventListener("keydown", end);
    screens.delete(view);
    screen.close();
    for (const listener of [...listeners]) listener();
  };
}

if (typeof window !== "undefined") guardKeys(window);
