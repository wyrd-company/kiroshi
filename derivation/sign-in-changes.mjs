const COORDINATOR = "apps/web/src/components/desktop/DesktopWebLinkCoordinator.tsx";
const ROOT = "apps/web/src/routes/__root.tsx";
const SIDEBAR_CHROME = "apps/web/src/components/sidebar/SidebarChrome.tsx";
const POPOUTS = "apps/web/src/components/ThreadPopoutHost.tsx";
const SHORTCUTS = "apps/web/src/shortcuts/dispatcher.ts";

function edit(id, file, reason, anchor, mode, text) {
  return { id: `sign-in/${id}`, purpose: "runtime", kind: "edit", file, reason, anchor, mode, text };
}

// Signing in to Kiroshi outside Settings: the link back from the browser, the question whose account it
// is, and the line in the sidebar. The sign-in design says why the sign-in returns in a pairing link.
// A signed-in person's servers are connected from here too, which the service roles design describes.
export const signInChanges = [
  edit("link-import", COORDINATOR, "Read the links that return a Kiroshi sign-in.",
    'import { stackedThreadToast, toastManager } from "../ui/toast";\n', "after",
    'import { receiveSignInLink } from "../../kiroshi/host/sign-in";\n'),
  edit("link", COORDINATOR, "A pairing link whose text is a Kiroshi sign-in never reaches the stock pairing code, which reads every other link as before.",
    "    if (pairingUrl !== null) {\n      await pairFromLink(pairingUrl);\n", "replace",
    "    if (pairingUrl !== null) {\n      if (receiveSignInLink(pairingUrl)) return;\n      await pairFromLink(pairingUrl);\n"),
  edit("account-import", ROOT, "Import the question about the account.",
    'import { ConfirmDialogHost } from "../components/ConfirmDialogHost";\n', "after",
    'import { KiroshiAccountDialog } from "../kiroshi/host/sign-in";\n'),
  edit("account", ROOT, "Ask over whatever the window shows, beside the stock confirmation, so the person stays on their thread.",
    "      <ConfirmDialogHost />\n", "after", "      <KiroshiAccountDialog />\n"),
  edit("servers-import", ROOT, "Import the part that connects this window's servers.",
    'import { KiroshiAccountDialog } from "../kiroshi/host/sign-in";\n', "after",
    'import { KiroshiServers } from "../kiroshi/host/servers";\n'),
  edit("servers", ROOT, "Connect the servers that the person's plugins run on, whatever the window shows. It draws nothing.",
    "      <KiroshiAccountDialog />\n", "after", "      <KiroshiServers />\n"),
  edit("setup-import", ROOT, "Import what asks for the setup of a required plugin.",
    'import { KiroshiServers } from "../kiroshi/host/servers";\n', "after",
    'import { KiroshiSetup } from "../kiroshi/host/setup-first";\n'),
  edit("setup", ROOT, "Ask to set up a required plugin over whatever the window shows, or cover the window while that comes before everything else. The person stays on their thread.",
    "      <KiroshiServers />\n", "after", "      <KiroshiSetup />\n"),
  edit("setup-popout-import", POPOUTS, "Import the cover of a thread in its own window.",
    'import { SharedTooltipProvider } from "./ui/shared-tooltip";\n', "after",
    'import { KiroshiPopoutCover } from "../kiroshi/host/setup-first";\n'),
  edit("setup-popout", POPOUTS, "Cover each thread in its own window with the main one. It stands before the thread, so that it hears keys first.",
    "      <RouterContextProvider router={popoutRouter}>\n", "before", "      <KiroshiPopoutCover view={popout.window} />\n"),
  edit("setup-menu-import", SHORTCUTS, "Import whether the window is covered.",
    'import { primaryServerKeybindingsAtom } from "../state/server";\n', "after",
    'import { isCovered } from "../kiroshi/host/cover";\n'),
  edit("setup-menu", SHORTCUTS, "The keys of Desktop's menu do nothing in a covered window, as every other shortcut of the app.",
    "export function dispatchMenuAction(action: string): void {\n", "after", "  if (isCovered()) return;\n"),
  edit("line-import", SIDEBAR_CHROME, "Import the sidebar line.",
    'import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";\n', "after",
    'import { KiroshiSidebarLine } from "../../kiroshi/host/sign-in";\n'),
  edit("line", SIDEBAR_CHROME, "Offer to sign in, or to set up a required plugin, above the stock footer. The line is absent when nobody has to act.",
    '    <SidebarFooter className="@container">\n', "after", "      <KiroshiSidebarLine />\n"),
];
