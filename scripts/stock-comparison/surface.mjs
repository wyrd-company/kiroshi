// Reads a surface of the window the way a reviewer compares two screens, but as data: the route
// and title, each region's text by line, its controls with their state, what has keyboard focus,
// where the main regions sit, and every mention of the app's name with where the unofficial-build
// notice shows. The page-side functions run inside Desktop's window.

// Regions of the stock layout, by the attributes the stock components render. A region that is
// not on screen is left out, so a region that appears in only one arm is a difference.
const REGIONS = {
  sidebar: '[data-slot="sidebar-container"]',
  main: "main",
  aside: "aside, [role=\"complementary\"]",
  terminal: '[data-slot="terminal-drawer"], .t3-terminal-drawer, [aria-label="Terminal drawer"]',
  dialog: '[role="dialog"], [role="alertdialog"]',
  popup: '[role="menu"], [role="listbox"]',
};

/** The window's surface. `regions` limits the regions read; `controlsIn` the controls listed. */
export async function surface(page, { regions = Object.keys(REGIONS), controlsIn = null, notice } = {}) {
  return page.evaluate(
    ({ regions: wanted, selectors, controlsIn: scope, notice: noticeText }) => {
      const shown = (element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
      const inViewport = (element) => {
        if (!shown(element)) return false;
        if (getComputedStyle(element).opacity === "0") return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight;
      };
      const box = (element) => {
        const rect = element.getBoundingClientRect();
        return [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)];
      };
      // The sidebar's home link holds the app's name and mark; its text goes to the identity audit.
      const brand = [...document.querySelectorAll('a[aria-label$=" home"], [aria-label$=" home"]')].find(shown) ?? null;
      const textOf = (element) => {
        let text = element.innerText ?? "";
        if (brand && element.contains(brand)) text = text.replace(brand.innerText, "");
        return text
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
      };
      const name = (element) => (element.getAttribute("aria-label") ?? element.innerText?.trim().split("\n")[0] ?? element.getAttribute("placeholder") ?? element.getAttribute("title") ?? "").trim();
      const describe = (element) => {
        if (!element || element === document.body) return "body";
        const role = element.getAttribute("role") ?? (element.isContentEditable ? "editor" : element.tagName.toLowerCase());
        const token = element.classList?.contains("t3-ghostty-input") ? " (terminal input)" : "";
        const label = element.getAttribute("aria-label") ?? element.getAttribute("placeholder") ?? "";
        const within = element.closest('[role="dialog"]')?.getAttribute("aria-label") ?? (element.closest("main") ? "main" : element.closest('[data-slot="sidebar-container"]') ? "sidebar" : "");
        return `${role}${label ? ` "${label}"` : ""}${token}${within ? ` in ${within}` : ""}`;
      };
      const out = { route: location.hash, title: document.title, regions: {}, controls: [], focus: describe(document.activeElement) };
      for (const region of wanted) {
        const elements = [...document.querySelectorAll(selectors[region])].filter(shown);
        if (elements.length === 0) continue;
        out.regions[region] = elements.map((element) => ({ box: box(element), lines: textOf(element) }));
      }
      const scopeRoot = scope ? [...document.querySelectorAll(scope)].find(shown) : document.body;
      if (scopeRoot) {
        const interactive = 'button, a[href], input, textarea, select, [role="button"], [role="switch"], [role="tab"], [role="option"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="combobox"], [role="checkbox"], [role="radio"], [contenteditable="true"]';
        out.controls = [...scopeRoot.querySelectorAll(interactive)]
          .filter((element) => shown(element) && element !== brand && !brand?.contains(element))
          .map((element) => {
            const role = element.getAttribute("role") ?? element.tagName.toLowerCase();
            const state = ["aria-checked", "aria-pressed", "aria-expanded", "aria-selected", "aria-disabled"].map((attribute) => (element.hasAttribute(attribute) ? `${attribute.slice(5)}=${element.getAttribute(attribute)}` : null)).filter(Boolean);
            if (element.disabled) state.push("disabled");
            return `${role}: ${name(element)}${state.length ? ` [${state.join(" ")}]` : ""}`;
          });
      }
      // Every mention of the app's name the surface shows: its text, labels and title, including
      // the home link's, and where an actual unofficial-build notice is visibly shown in the
      // viewport (distinguishing a collapsed offscreen sidebar from missing notice text).
      const labels = [...document.querySelectorAll("[aria-label], [title], img[alt]")].filter(shown).map((element) => `${element.getAttribute("aria-label") ?? ""} ${element.getAttribute("title") ?? ""} ${element.getAttribute("alt") ?? ""}`.trim());
      // The words of an element's text nodes, each apart, as a reader sees "Kiroshi unofficial".
      const words = (element) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const found = [];
        while (walker.nextNode()) if (walker.currentNode.textContent.trim()) found.push(walker.currentNode.textContent.trim());
        return found.join(" ");
      };
      const sidebarElement = [...document.querySelectorAll(selectors.sidebar)].find(shown) ?? null;
      const sidebarOffscreen = Boolean(sidebarElement && !inViewport(sidebarElement));
      const brandVisible = Boolean(brand && inViewport(brand));
      const collectSidebarNotices = (predicate) => {
        const hasTitle = Boolean(brand && predicate(brand) && noticeText && brand.getAttribute("title") === noticeText);
        const unofficial = brand
          ? [...document.querySelectorAll("[data-kiroshi-unofficial]")].find(
              (element) => brand.contains(element) && predicate(element) && /\bunofficial\b/iu.test(element.textContent ?? ""),
            )
          : null;
        if (!hasTitle || !unofficial) return [];
        return [
          "sidebar home link title: full unofficial-build notice",
          `sidebar unofficial label: "${words(unofficial)}"`,
        ];
      };
      const notices = collectSidebarNotices(inViewport);
      const offscreenNotices = sidebarOffscreen
        ? collectSidebarNotices((element) => shown(element) && getComputedStyle(element).opacity !== "0" && !inViewport(element))
        : [];
      const hasVisibleFullNotice = (() => {
        if (!noticeText) return false;
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let visibleText = "";
        while (walker.nextNode()) {
          const parent = walker.currentNode.parentElement;
          if (parent && inViewport(parent)) visibleText += `${walker.currentNode.textContent ?? ""}\n`;
        }
        return visibleText.includes(noticeText);
      })();
      if (hasVisibleFullNotice) notices.push("page text: full unofficial-build notice");
      out.identity = {
        text: [document.title, brand ? brand.innerText : "", ...Object.values(out.regions).flatMap((items) => items.flatMap((item) => item.lines)), ...labels].join("\n"),
        brand: brand ? { label: brand.getAttribute("aria-label"), text: words(brand), title: brand.getAttribute("title"), visible: brandVisible, box: box(brand) } : null,
        notices,
        sidebarOffscreen,
        offscreenNotices,
      };
      return out;
    },
    { regions, selectors: REGIONS, controlsIn, notice },
  );
}

/** Splits a surface into what parity compares and what the identity audit reads. */
export function split(read, { surfaceName, occurrences }) {
  const { identity, ...facts } = read;
  return {
    facts,
    identity: {
      surface: surfaceName,
      occurrences: occurrences(identity.text),
      notice: identity.notices.join("; ") || null,
      sidebarOffscreen: Boolean(identity.sidebarOffscreen),
      offscreenNotice: (identity.offscreenNotices ?? []).join("; ") || null,
      brand: identity.brand,
    },
  };
}
