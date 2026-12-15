// A small DOM stand-in for Node tests: elements with children, attributes, text, focus and
// click listeners that honor an AbortSignal. Tests cast it to HTMLElement.
export class FakeDocument {
  activeElement: FakeElement | null = null;

  createElement(tagName: string): FakeElement {
    return new FakeElement(this, tagName);
  }
}

type Listener = { readonly type: string; readonly callback: () => void };

export class FakeElement {
  readonly ownerDocument: FakeDocument;
  readonly tagName: string;
  readonly children: FakeElement[] = [];
  readonly attributes = new Map<string, string>();
  parent: FakeElement | null = null;
  private ownText = "";
  private listeners: Listener[] = [];

  constructor(ownerDocument: FakeDocument, tagName: string) {
    this.ownerDocument = ownerDocument;
    this.tagName = tagName.toUpperCase();
  }

  get textContent(): string {
    return this.children.length === 0 ? this.ownText : this.children.map((child) => child.textContent).join(" ");
  }

  set textContent(value: string) {
    this.replaceChildren();
    this.ownText = value;
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of this.children) child.parent = null;
    this.children.length = 0;
    this.ownText = "";
    this.append(...nodes);
  }

  remove(): void {
    if (this.parent === null) return;
    const siblings = this.parent.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parent = null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  contains(node: FakeElement | null): boolean {
    for (let current = node; current !== null; current = current.parent) {
      if (current === this) return true;
    }
    return false;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  addEventListener(type: string, callback: () => void, options?: { signal?: AbortSignal }): void {
    if (options?.signal?.aborted) return;
    const listener = { type, callback };
    this.listeners.push(listener);
    options?.signal?.addEventListener("abort", () => {
      this.listeners = this.listeners.filter((entry) => entry !== listener);
    });
  }

  click(): void {
    for (const listener of this.listeners.filter((entry) => entry.type === "click")) listener.callback();
  }

  /** Every descendant, depth first. */
  descendants(): FakeElement[] {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }

  find(predicate: (element: FakeElement) => boolean): FakeElement | undefined {
    return this.descendants().find(predicate);
  }
}

export function fakeContainer(): { readonly document: FakeDocument; readonly fake: FakeElement; readonly element: HTMLElement } {
  const document = new FakeDocument();
  const fake = document.createElement("div");
  return { document, fake, element: fake as unknown as HTMLElement };
}
