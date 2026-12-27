// The little of a page's elements that the Controller page's own scripts use, to run them in Node.js.
export class FakeElement {
  constructor() {
    this.listeners = new Map();
    this.children = [];
    this.classList = { toggle() {}, add() {}, remove() {} };
    this.dataset = {};
    this.disabled = false;
    this.hidden = false;
    this.value = "";
    this.textContent = "";
  }
  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }
  append(...children) {
    this.children.push(...children);
  }
  replaceChildren(...children) {
    this.children = children;
  }
  querySelectorAll() {
    return [];
  }
  setAttribute() {}
  focus() {}
}
