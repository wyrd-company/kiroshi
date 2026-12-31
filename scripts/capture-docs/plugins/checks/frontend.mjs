// A made-up plugin for the picture of all places: what stands above the message box and beside the panel buttons.
const icon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>';
const open = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>';

export default {
  pluginId: "northwind.checks",
  contractVersion: "1.4",
  contributions: [
    {
      point: "composer-above",
      id: "failed",
      title: "A failed check above the message box",
      mount({ element, host }) {
        element.append(host.parts.row({ icon, tone: "error", label: "The build of this branch failed", action: host.parts.iconButton("Open the build", open, () => {}) }));
      },
    },
    {
      point: "thread-header",
      id: "open",
      title: "Checks beside the panel buttons",
      mount({ element, host }) {
        element.append(host.parts.iconButton("Checks", icon, () => {}));
      },
    },
  ],
};
