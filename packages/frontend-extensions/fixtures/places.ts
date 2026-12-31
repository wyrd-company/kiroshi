import type { FrontendPluginDefinition } from "../src/index.ts";

const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M3 1h10v14l-5-3-5 3Z"/></svg>';

export default {
  pluginId: "bookmarks",
  contractVersion: "1.4",
  contributions: [
    {
      point: "message-action", id: "links", title: "Show bookmarks",
      mount({ scope: { message, thread }, element, host }) {
        if (message.role !== "assistant" || !message.text.includes("https://")) return;
        const button = host.parts!.iconButton("Show bookmarks", icon, () => host.openPanelTab!("links-tab", { thread }));
        element.append(button);
      },
    },
    {
      point: "message-action", id: "save", title: "Copy to draft",
      mount({ scope: { message }, element, host }) {
        if (message.role !== "user") return;
        element.append(host.parts!.iconButton("Copy to draft", icon, () => host.insertComposerText!(message.text)));
      },
    },
    { point: "composer-below", side: "left", id: "left", title: "Budget", mount({ element }) { element.textContent = "2 turns left"; } },
    { point: "composer-below", side: "right", id: "right", title: "Below the message box", startsHidden: true, mount({ element }) { element.textContent = "Alex"; } },
    {
      point: "thread-header", id: "open", title: "Beside the panel buttons", startsHidden: true,
      mount({ element, scope, host }) {
        element.append(host.parts!.iconButton("Bookmarks", icon, () => host.openPanelTab!("links-tab", scope)));
      },
    },
    { point: "composer-above", id: "notice", title: "Status", mount({ element }) { element.textContent = "Waiting for a reply"; } },
    {
      point: "cite-button", id: "cite", title: "Quick prompts", icon,
      mount({ element, host }) {
        const button = document.createElement("button");
        button.textContent = "Explain this";
        button.onclick = () => { if (host.insertComposerText!("Explain this").ok) host.close(); };
        element.append(button);
      },
    },
    {
      point: "thread-menu", id: "in-thread", title: "Thread menu",
      items({ host, scope }) {
        if (!scope.isServerThread) return [];
        return [{ title: "Bookmarks", icon, run() { host.openPanelTab!("links-tab", scope); } }];
      },
    },
    {
      point: "group-menu", id: "in-group", title: "Group menu",
      items({ host, scope }) {
        if (!scope.threads.length) return [];
        return [{
          title: "Set budget for the group", icon,
          items: ["Small", "Large"].map((title) => ({
            title, checked: host.getSettings?.()?.effective.budget === title,
            run() { host.notify!({ title: `${title} for ${scope.groupId}` }); },
          })),
        }];
      },
    },
    { point: "right-panel-tab", id: "links-tab", icon, letter: "K", title: "Bookmarks", mount({ element, host }) { element.append(host.parts!.row()); } },
  ],
} satisfies FrontendPluginDefinition;
