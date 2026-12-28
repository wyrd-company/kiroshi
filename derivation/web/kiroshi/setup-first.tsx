// What a service owner puts before everything else: signing in, then the setup of each required plugin of
// that level. It covers the window, and each thread that has its own, until nothing is left. cover.ts keeps
// the app beneath as it is. The plugin settings design (docs/technical-designs/plugin-settings.yml) gives
// the rules.
import { ExternalLinkIcon } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Button } from "../../components/ui/button";
import { PortalContainerContext } from "../../components/ui/portal-container";
import { Spinner } from "../../components/ui/spinner";
import { getKiroshiActivation, type LiveActivationState } from "./activation.ts";
import { useKiroshiActivationState } from "./activation-react.ts";
import { cover, guardKeys, isCovered, subscribeCover } from "./cover.ts";
import { needsSetup } from "./plugin-settings.ts";
import { pluginRows } from "./plugin-status.ts";
import { KiroshiSetupDialog, SetupForm } from "./required-setup.tsx";
import { Banner, BUSY, controllerPage, PluginMark, pluginSettings, useBusy, usePluginSettings } from "./settings-parts.tsx";
import { accountQuestion, answerAccount, KiroshiAccountDialog, nameOf, SignInCard } from "./sign-in.tsx";

/** How often a window asks again what comes first, when nothing tells it. */
const READ_AGAIN_MS = 60_000;

/** Whether the person went on without a Controller that does not answer. T3 Code draws its parts anew after its welcome, and they have to know it. */
let goesOn = false;

/**
 * A screen over the whole window. Its heading has the focus, and gets it again with each `step` and with a
 * `notice` beneath it. While it is not `open`, it is hidden and keeps what the person typed.
 */
function Screen({ view = window, open = true, step, mark, title, text, notice, children }: { view?: Window; open?: boolean; step: string; mark?: ReactNode; title: string; text: string; notice?: ReactNode; children?: ReactNode }) {
  const id = useId();
  const screen = useRef<HTMLDialogElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [popups, setPopups] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => (open ? cover(screen.current!) : undefined), [open]);
  const noticed = Boolean(notice);
  useLayoutEffect(() => {
    if (!open) return;
    heading.current!.focus({ preventScroll: true });
    scroller.current!.scrollTop = 0;
  }, [open, step, noticed]);
  // A dialog of the app hides everything beside it from a screen reader. It stands in the body, as this does, so it
  // misses what comes after it, and it leaves out what is `aria-live`.
  return createPortal(
    <dialog
      ref={screen}
      // Escape closes every other dialog. This one stays until nothing is left.
      {...{ closedby: "none" }}
      onCancel={(event) => event.preventDefault()}
      tabIndex={-1}
      // T3 Code holds back typing for the message and some of its shortcuts while any element of the page says this of itself.
      role={open ? "dialog" : undefined}
      aria-modal={open || undefined}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-text`}
      aria-live="off"
      // T3 Code's early listeners for shortcuts leave alone what is typed inside this.
      data-keybinding-capture={open ? "" : undefined}
      data-kiroshi-first={step}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none flex-col border-0 bg-background p-0 text-foreground outline-none open:flex [-webkit-app-region:no-drag]"
    >
      {/* The window can still be moved, and its own buttons keep their place. */}
      <div className="drag-region h-(--workspace-topbar-height) w-full shrink-0" />
      <div ref={scroller} className="min-h-0 flex-1 scroll-pb-32 overflow-y-auto scrollbar-gutter-both">
        <div className="mx-auto max-w-2xl space-y-6 px-3 pt-6 wrap-break-word sm:px-4 sm:pt-8">
          <header className="flex items-start gap-3.5 px-3 sm:px-4">
            {mark}
            <div className="min-w-0 space-y-1">
              <h1 ref={heading} id={`${id}-title`} tabIndex={-1} dir="auto" className="text-balance text-xl leading-tight font-semibold outline-none">{title}</h1>
              <p id={`${id}-text`} className="max-w-prose text-pretty text-sm text-muted-foreground">{text}</p>
            </div>
          </header>
          {notice}
          <PortalContainerContext value={popups ?? undefined}>{children}</PortalContainerContext>
        </div>
      </div>
      <div ref={setPopups} />
    </dialog>,
    view.document.body,
  );
}

/** Desktop's own way back to T3 Code without Kiroshi. A browser has none. */
function RestoreBundledFrontend() {
  const restore = window.desktopBridge?.restoreBundledFrontend;
  const [failed, setFailed] = useState(false);
  if (typeof restore !== "function") return null;
  return (
    <div className="space-y-1">
      <p>
        Can't finish?{" "}
        <button type="button" className={LINK} onClick={() => void Promise.resolve(restore()).catch(() => setFailed(true))}>
          Restore Bundled Frontend
        </button>{" "}
        opens T3 Code without Kiroshi.
      </p>
      {failed ? <p role="alert" className="text-destructive-foreground">Desktop could not do it from here. Choose View → Restore Bundled Frontend in its menu. On Windows and Linux, Alt shows the menu.</p> : null}
    </div>
  );
}

const LINK = "rounded-sm text-foreground underline underline-offset-2 hover:no-underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring";

/** Whose account is in use, and every way out for a person who cannot finish. A long form scrolls beneath it. */
function Ways({ activation: { user }, pluginId }: { activation: LiveActivationState; pluginId?: string }) {
  return (
    <footer className="sticky bottom-0 space-y-1.5 border-t bg-background px-3 py-3 text-[13px] text-pretty text-muted-foreground sm:px-4">
      {user ? (
        <p>
          Signed in as {nameOf(user)}.{" "}
          <button type="button" className={LINK} onClick={() => void getKiroshiActivation().signOut()}>
            Sign out
          </button>
        </p>
      ) : null}
      {user?.owner && pluginId ? (
        <p>
          As an owner, you choose what comes first and what people fill in:{" "}
          <a href={controllerPage(`/plugins/${encodeURIComponent(pluginId)}/people`)} target="_blank" rel="noopener noreferrer" className={LINK}>
            Change who uses it <ExternalLinkIcon aria-hidden="true" className="inline size-3.5" />
          </a>
        </p>
      ) : null}
      <RestoreBundledFrontend />
    </footer>
  );
}

/** Asks whose account it is and for the setup of a required plugin, or covers the window while they come before everything else. */
export function KiroshiSetup() {
  const kiroshi = getKiroshiActivation();
  const activation = useKiroshiActivationState();
  const settings = usePluginSettings();
  const { status, config, accountToConfirm, unanswered, outdated } = activation;
  const signedOut = status === "signed-out" || status === "signing-in";
  const [wentOn, setWentOn] = useState(goesOn);
  useEffect(() => {
    goesOn = wentOn;
  }, [wentOn]);
  /** Whether something came first until now. The screen stays until an answer says that nothing does. */
  const [held, setHeld] = useState(isCovered);

  const [trying, retry] = useBusy();
  // Kiroshi can answer and still not say what is left to do. What the window knew of it may not hold any more.
  const failed = !signedOut && settings.error !== null;

  // An owner's choice reaches a window without a session through the signed configuration alone, and a
  // window that got none learns that way that Kiroshi is there.
  const again = failed ? pluginSettings().reload : signedOut || (status === "unavailable" && unanswered) ? kiroshi.readConfiguration : null;
  useEffect(() => {
    if (again === null) return;
    const read = () => void again();
    const timer = setInterval(read, READ_AGAIN_MS);
    window.addEventListener("focus", read);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", read);
    };
  }, [again]);

  const left = signedOut ? [] : pluginRows(settings, activation).filter(({ plugin }) => plugin?.setup?.first && needsSetup(plugin));
  const [next] = left;
  const step = signedOut
    ? config?.signInRequired || (held && outdated)
      ? accountToConfirm ? "account" : "sign-in"
      : null
    : (next?.pluginId ?? (held && settings.configuration === null ? "loading" : null));
  if ((step !== null) !== held) setHeld(step !== null);
  if (step === null) {
    if (wentOn) setWentOn(false);
    return (
      <>
        <KiroshiAccountDialog />
        <KiroshiSetupDialog />
      </>
    );
  }

  const silent = status === "reconnecting" || (signedOut && unanswered) || failed;
  if (!silent && wentOn) setWentOn(false);
  const notice = silent ? (
    <Banner
      variant="warning"
      title={failed && status === "signed-in" ? "The plugins could not be loaded" : "Kiroshi does not answer"}
      action={
        <>
          <Button size="sm" variant="outline" className={BUSY} aria-disabled={trying || undefined} onClick={() => retry(() => (signedOut ? kiroshi.readConfiguration() : Promise.all([kiroshi.refresh(), pluginSettings().reload()])))}>
            Try again
          </Button>
          <Button size="sm" onClick={() => setWentOn(true)}>
            Go on without it
          </Button>
        </>
      }
    >
      <p>
        {step === "account" ? "Your sign-in is kept." : step === "sign-in" ? "You can sign in once it does." : status === "reconnecting" && next ? "What you fill in can be saved once it does." : "What is left for you to do is not known yet."} Meanwhile, T3 Code works without your plugins, and this comes back when Kiroshi answers.
      </p>
    </Banner>
  ) : null;
  const screen = { open: !(silent && wentOn), step, notice };

  if (step === "account") {
    const { title, text } = accountQuestion(accountToConfirm!, activation);
    return (
      <Screen {...screen} title={title} text={text}>
        <div className="flex flex-wrap gap-2 px-3 sm:px-4">
          <Button onClick={() => answerAccount(true)}>Continue</Button>
          <Button variant="outline" onClick={() => answerAccount(false)}>That's not me</Button>
        </div>
        <Ways activation={activation} />
      </Screen>
    );
  }
  if (step === "sign-in") {
    return (
      <Screen {...screen} title="Sign in to start" text="Your team put signing in before everything else in T3 Code.">
        <SignInCard state={activation} first />
        <Ways activation={activation} />
      </Screen>
    );
  }
  if (!next) {
    return (
      <Screen {...screen} mark={silent ? null : <Spinner size="md" className="mt-1" />} title={silent ? "Your plugins are not loaded" : "Loading your plugins"} text="Your team may have put the setup of one before everything else.">
        <Ways activation={activation} />
      </Screen>
    );
  }
  return (
    <Screen
      {...screen}
      mark={<PluginMark title={next.title} large />}
      title={`Set up ${next.title}`}
      text={[next.description, "Your team put this before everything else.", left.length > 1 ? `${left.length} plugins are left.` : null].filter(Boolean).join(" ")}
    >
      <SetupForm key={next.pluginId} plugin={next.plugin!} activation={activation} settings={settings} />
      <Ways activation={activation} pluginId={next.pluginId} />
    </Screen>
  );
}

/** Covers a thread in its own window while the main one is covered. It stands before the thread, so that it hears keys first. */
export function KiroshiPopoutCover({ view }: { view: Window }) {
  useLayoutEffect(() => guardKeys(view), [view]);
  if (!useSyncExternalStore(subscribeCover, isCovered)) return null;
  return (
    <Screen view={view} step="popout" title="Kiroshi's setup is open in the main window" text="Your team put it before everything else. This thread goes on meanwhile, and it is here again when you have finished there.">
      <div className="px-3 sm:px-4">
        <Button onClick={() => void window.desktopBridge?.revealWindow()}>Show main window</Button>
      </div>
    </Screen>
  );
}
