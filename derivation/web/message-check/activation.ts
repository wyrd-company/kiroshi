// What counts as the person's choice in a view that a plugin draws. Only a browser makes a trusted event,
// so no plugin chooses for them, and moving through the choices or typing in them chooses nothing.
const NATIVE = "button, a[href], input[type=button], input[type=submit], input[type=image]";
const ROLES = "[role=button], [role=link], [role=menuitem], [role=option]";

const isElement = (target: EventTarget): target is Element => (target as Partial<Node>).nodeType === 1;
const isActivationKey = (key: string) => key === "Enter" || key === " ";

/**
 * Calls `activated` when the person activates a button, a link or an element with such a role in `view`, with
 * a click or with Enter or Space on it. Returns what ends that.
 */
export function onActivation(view: HTMLElement, activated: () => void): () => void {
  /** Enter is held in a field. The browser answers it with a click on the form's first button, which the person is not on. */
  let submitting = false;
  const within = (event: Event) => {
    const path = event.composedPath();
    return path.slice(0, path.indexOf(view)).filter(isElement);
  };
  const click = (event: MouseEvent) => {
    if (!event.isTrusted || (submitting && event.detail === 0)) return;
    if (within(event).some((element) => element.matches(`${NATIVE}, ${ROLES}`))) activated();
  };
  const down = (event: KeyboardEvent) => {
    if (!event.isTrusted) return;
    const [focused] = within(event);
    if (focused === undefined || !isActivationKey(event.key) || event.repeat) return;
    submitting = event.key === "Enter" && !focused.matches(`${NATIVE}, ${ROLES}`);
    // A native control answers the key with a click.
    if (focused.matches(ROLES) && !focused.matches(NATIVE)) activated();
  };
  const up = () => (submitting = false);
  view.addEventListener("click", click, true);
  view.addEventListener("keydown", down, true);
  view.addEventListener("keyup", up, true);
  view.addEventListener("focusout", up, true);
  return () => {
    view.removeEventListener("click", click, true);
    view.removeEventListener("keydown", down, true);
    view.removeEventListener("keyup", up, true);
    view.removeEventListener("focusout", up, true);
  };
}
