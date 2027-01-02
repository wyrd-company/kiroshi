import { use, useLayoutEffect, useRef, useState } from "react";
import { useMessages } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { isAtomCommandInterrupted, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { isWebUrl } from "@t3tools/shared/url";
import { canOpenLinksInApp, resolveLinkTarget } from "../../browser/browserLinkTarget";
import { openUrlInPreview } from "../../browser/openFileInPreview";
import { useOpenLink } from "../../browser/useOpenLink";
import { loopbackWebPort, useOpenInSystemBrowser } from "../../browser/useOpenInSystemBrowser";
import { recordVisitForThread } from "../../browserHistoryStore";
import { showExternalLinkContextMenu } from "../../components/chat/externalLinkContextMenu";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../../contextMenuSource";
import { isElectron } from "../../env";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { useOpenIssueLink } from "../../lib/openIssueLink";
import { useOpenChangeRequestLink } from "../../lib/openPullRequestLink";
import { readLocalApi } from "../../localApi";
import { previewEnvironment } from "../../state/preview";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ThreadRef } from "../frontend-extensions/index.ts";
import { stockThreadRef } from "./activation-react.ts";
import { LinkMenu, webLink } from "./link-menu.ts";

export { isWebUrl };

export interface WebLinks {
  /** `thread` is the one a menu entry is about. A view's own thread applies otherwise. */
  open(url: string, thread?: ThreadRef): void;
  /** A link that opens where the same link in a conversation does. */
  anchor(doc: Document, href: string, signal: AbortSignal): HTMLAnchorElement;
}

const NO_EVENT = { metaKey: false, ctrlKey: false, preventDefault() {}, stopPropagation() {} };

/** Mirrors the anchor of T3 Code's `ChatMarkdown`, which is no component of its own. */
export function useWebLinks(viewThread?: ThreadRef): WebLinks {
  const m = useMessages();
  const threadRef = viewThread && stockThreadRef(viewThread);
  const openLink = useOpenLink(threadRef);
  const linkMenu = use(LinkMenu);
  const openInSystemBrowser = useOpenInSystemBrowser(threadRef?.environmentId ?? null);
  const openChangeRequest = useOpenChangeRequestLink(threadRef);
  const openIssue = useOpenIssueLink(threadRef);
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  // The click has to know at once whether the browser follows the link itself.
  const preference = useClientSettings((settings) => settings.browserLinkTarget);

  function failed(cause: unknown) {
    console.error(cause);
    toastManager.add(stackedThreadToast({
      type: "error",
      title: "Unable to open link",
      description: thrownErrorMessage(cause, m) ?? "An error occurred.",
    }));
  }

  const now = {
    open(url: string, thread?: ThreadRef) {
      const target = thread ? stockThreadRef(thread) : threadRef;
      if (openChangeRequest(NO_EVENT, url, target) || openIssue(NO_EVENT, url)) return;
      openLink(url, { threadRef: target }).catch(failed);
    },
    click(event: MouseEvent, href: string) {
      if (openChangeRequest(event, href) || openIssue(event, href)) return;
      const inApp = resolveLinkTarget({ url: href, event, preference, canOpenInApp: canOpenLinksInApp(threadRef) }) === "app";
      // The rest is as native as the link: a new tab, a new window or a download.
      if (!inApp && !(isElectron && event.altKey) && loopbackWebPort(href) === null) return;
      event.preventDefault();
      event.stopPropagation();
      openLink(href, { event }).catch(failed);
    },
    /** A middle click raises no click. Only the environment's own localhost needs help to be reached. */
    middleClick(event: MouseEvent, href: string) {
      if (event.button !== 1 || loopbackWebPort(href) === null) return;
      event.preventDefault();
      openInSystemBrowser(href).catch(failed);
    },
    menu(event: MouseEvent, href: string, text: string) {
      const api = readLocalApi();
      if (!api) return;
      event.preventDefault();
      event.stopPropagation();
      const menu = linkMenu(api.contextMenu, webLink(href, text));
      const source = contextMenuSourceOf({ type: event.type, button: event.button, detail: event.detail, nativeEvent: event });
      void showExternalLinkContextMenu({
        href,
        canOpenInPreview: canOpenLinksInApp(threadRef),
        position: { x: event.clientX, y: event.clientY },
        showContextMenu: (items, position) => menu.show(items, position, source),
        async openInPreview(url) {
          if (!threadRef) return;
          const result = await openUrlInPreview({ threadRef, url, openPreview });
          if (result._tag === "Success") recordVisitForThread(threadRef, url);
          else if (!isAtomCommandInterrupted(result)) throw squashAtomCommandFailure(result);
        },
        openExternal: openInSystemBrowser,
        copyLink: (url) => writeTextToClipboard(url, {
          target: "link",
          unavailableMessage: "Clipboard API is unavailable while copying link.",
          failureMessage: "Failed to copy link to the clipboard.",
        }),
        reportFailure: (_, cause) => failed(cause),
      });
    },
  };
  // A view keeps the nodes and the host it got when it was mounted.
  const latest = useRef(now);
  useLayoutEffect(() => {
    latest.current = now;
  });
  const [links] = useState<WebLinks>(() => ({
    open(url, thread) {
      if (typeof url !== "string" || !isWebUrl(url)) throw new TypeError("Kiroshi opens http and https addresses only.");
      latest.current.open(url, thread);
    },
    anchor(doc, href, signal) {
      const link = doc.createElement("a");
      link.href = href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.addEventListener("click", (event) => latest.current.click(event, href), { signal });
      link.addEventListener("auxclick", (event) => latest.current.middleClick(event, href), { signal });
      link.addEventListener("contextmenu", (event) => latest.current.menu(event, href, link.textContent), { signal });
      // On macOS no key opens a context menu by itself.
      link.addEventListener("keydown", (event) => openContextMenuFromKeyboard(event as KeyboardEvent & { currentTarget: Element }), { signal });
      return link;
    },
  }));
  return links;
}
