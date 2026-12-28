const COORDINATOR = "apps/web/src/components/desktop/DesktopWebLinkCoordinator.tsx";
const ROOT = "apps/web/src/routes/__root.tsx";
const SIDEBAR_CHROME = "apps/web/src/components/sidebar/SidebarChrome.tsx";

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
  edit("setup-import", ROOT, "Import the question about a required plugin.",
    'import { KiroshiServers } from "../kiroshi/host/servers";\n', "after",
    'import { KiroshiSetupDialog } from "../kiroshi/host/required-setup";\n'),
  edit("setup", ROOT, "Ask to set up a required plugin over whatever the window shows, so the person stays on their thread.",
    "      <KiroshiServers />\n", "after", "      <KiroshiSetupDialog />\n"),
  edit("line-import", SIDEBAR_CHROME, "Import the sidebar line.",
    'import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";\n', "after",
    'import { KiroshiSidebarLine } from "../../kiroshi/host/sign-in";\n'),
  edit("line", SIDEBAR_CHROME, "Offer to sign in, or to set up a required plugin, above the stock footer. The line is absent when nobody has to act.",
    '    <SidebarFooter className="@container">\n', "after", "      <KiroshiSidebarLine />\n"),
];
