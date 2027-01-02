// A made-up plugin for the pictures of the guides. It knows one budget and asks no service.
const lines = (shape) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${shape}</svg>`;
const icon = lines('<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M7 16h8"/><path d="M7 11h12"/><path d="M7 6h3"/>');

export default {
  pluginId: "northwind.budget",
  contractVersion: "1.5",
  contributions: [
    {
      point: "thread-details-widget",
      id: "budget",
      title: "Budget",
      mount({ element, host }) {
        const details = element.ownerDocument.createElement("p");
        details.textContent = "Resets on Friday at noon";
        element.append(host.parts.row({ icon, label: "Storefront", value: "18 of 30%", details }));
      },
    },
    {
      point: "thread-hover-widget",
      id: "hover",
      title: "Budget in the popup of a thread",
      mount({ element, host }) {
        element.append(host.parts.hoverRow({ icon, label: "Storefront", value: "18 of 30%" }));
      },
    },
    {
      point: "composer-below",
      id: "left",
      title: "Budget below the message box",
      side: "left",
      mount({ element, host }) {
        element.append(host.parts.row({ icon, label: "12% left" }));
      },
    },
    {
      // It asks about one model only, for the picture of a held message.
      point: "message-check",
      id: "ask",
      title: "When a budget is used up",
      progress: "Checking the budget",
      tone: "warning",
      check: ({ model }) => ({ action: model.includes("sonnet") ? "ask" : "send" }),
      mount({ element, scope, host }) {
        const draw = ({ message }) => {
          if (message === null) return element.replaceChildren();
          const text = element.ownerDocument.createElement("p");
          text.textContent = "Not sent. The Storefront budget has 2% left until Friday at noon, and Sonnet would need more.";
          const choices = element.ownerDocument.createElement("div");
          choices.style = "display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px";
          const send = (model) => void host.send({ messageId: message.messageId, ...(model && { model }) });
          choices.append(
            host.parts.button({ label: "Send it with Haiku", weight: "main", activate: () => send({ providerInstanceId: "claudeAgent", model: "claude-haiku-5-5" }) }),
            host.parts.button({ label: "Send it with Sonnet", activate: () => send() }),
            host.parts.button({ label: "Back to the message", weight: "quiet", activate: () => host.close() }),
          );
          element.replaceChildren(text, choices);
        };
        draw(scope);
        return { update: draw };
      },
    },
  ],
};
