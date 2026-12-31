// The little of a page's elements that the Controller page's own scripts use, to run them in Node.js.
export class FakeElement {
  constructor(tagName = "div") {
    this.tagName = tagName;
    this.attributes = {};
    this.listeners = new Map();
    this.children = [];
    this.parent = null;
    this.classList = { toggle() {}, add() {}, remove() {} };
    this.dataset = {};
    this.disabled = false;
    this.checked = false;
    this.hidden = false;
    this.value = "";
  }
  get textContent() {
    return this.children.map(({ textContent }) => textContent).join("");
  }
  set textContent(text) {
    this.children = text === "" ? [] : [{ textContent: String(text) }];
  }
  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }
  append(...children) {
    for (const child of children) {
      if (child instanceof FakeElement) child.parent = this;
      this.children.push(child instanceof Object ? child : { textContent: String(child) });
    }
  }
  replaceChildren(...children) {
    this.children = [];
    this.append(...children);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
  }
  contains(element) {
    return [...this.all()].includes(element);
  }
  querySelector(tag) {
    return [...this.all()].find((element) => element.tagName === tag);
  }
  querySelectorAll() {
    return [];
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
    if (name === "disabled" || name === "checked" || name === "hidden") this[name] = true;
    if (name === "value" || name === "id") this[name] = value;
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  focus() {
    globalThis.document.activeElement = this;
  }
  showModal() {}
  close() {
    this.listeners.get("close")?.();
  }

  // What a test does with the elements a script made.
  /** This element and everything in it, in order. */
  *all() {
    yield this;
    for (const child of this.children) if (child instanceof FakeElement) yield* child.all();
  }
  /** Whether the element answers nobody, by itself or with the group of choices it is in. */
  isDisabled() {
    return this.disabled || (this.parent?.tagName === "fieldset" && this.parent.disabled) || (this.parent?.isDisabled() ?? false);
  }
  /** Presses a button, submitting its form when that is what it does. */
  press() {
    if (this.isDisabled()) return;
    const event = { currentTarget: this, preventDefault() {} };
    this.listeners.get("click")?.(event);
    if (this.attributes.type !== "submit") return;
    let form = this.parent;
    while (form.tagName !== "form") form = form.parent;
    form.listeners.get("submit")(event);
  }
  /** What a person sees of it: the text of what is not hidden. */
  get visibleText() {
    return this.hidden ? "" : this.children.map((child) => (child instanceof FakeElement ? child.visibleText : child.textContent)).join("");
  }
  /** Types into an input in place of what it holds, and leaves it. */
  type(text) {
    if (this.isDisabled()) return;
    this.value = text;
    this.listeners.get("input")?.({ currentTarget: this });
    this.listeners.get("blur")?.({ currentTarget: this });
  }
  /** Chooses an option of a select by what it says. */
  pick(label) {
    if (this.isDisabled()) return;
    this.value = this.children.find(({ textContent }) => textContent === label).attributes.value;
    this.listeners.get("change")({ currentTarget: this });
  }
  /** Chooses a radio button, or gives a checkbox a value. */
  choose(checked = true) {
    if (this.isDisabled()) return;
    this.checked = checked;
    this.listeners.get("change")({ currentTarget: this });
  }
}

/** A document whose elements with an ID are the ones `getElementById` answers. */
export const fakeDocument = (getElementById) => ({
  title: "",
  activeElement: null,
  body: new FakeElement("body"),
  getElementById,
  createElement: (tagName) => new FakeElement(tagName),
  createElementNS: (_namespace, tagName) => new FakeElement(tagName),
  createTextNode: (text) => ({ textContent: text }),
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
});

export const fakeWindow = () => ({ addEventListener() {}, scrollTo() {}, setInterval() {} });
