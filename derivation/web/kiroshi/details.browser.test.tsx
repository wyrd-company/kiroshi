import { afterEach, expect, it, vi } from "vite-plus/test";
import "../../index.css";
import { setKiroshiDefinitions } from "./registry-store.ts";
import { details } from "./details.fixture.tsx";

afterEach(() => setKiroshiDefinitions([]));

it("gives custom content both stock edges and removes all space when it empties, including shadow DOM", async () => {
  const custom = document.createElement("div");
  const shadow = document.createElement("div");
  await using screen = await details(
    ({ element }) => { element.append(custom); },
    ({ element }) => { element.attachShadow({ mode: "open" }).append(shadow); },
  );
  const region = screen.container.querySelector<HTMLElement>("[data-kiroshi-details-widgets]")!;
  const stock = screen.getByTestId("workspace").element();
  const inset = parseFloat(getComputedStyle(stock).paddingLeft) + stock.clientLeft;
  const { left, right } = stock.getBoundingClientRect();
  expect(region.offsetHeight).toBe(0);
  for (const node of [custom, shadow]) {
    node.textContent = "Ready";
    const { left: start, right: end } = node.getBoundingClientRect();
    expect([start, end]).toEqual([left + inset, right - inset]);
  }
  await vi.waitFor(() => expect([...region.children].map((block) => getComputedStyle(block).borderTopWidth)).toEqual(["1px", "1px"]));
  custom.replaceChildren();
  shadow.replaceChildren();
  await vi.waitFor(() => expect(region.offsetHeight).toBe(0));
});
