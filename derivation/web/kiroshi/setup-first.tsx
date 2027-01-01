// A native modal keeps the running app in place and out of reach until the Controller says it is ready.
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
import { KiroshiMark } from "./identity.tsx";
import { SetupForm } from "./required-setup.tsx";
import { Banner, BUSY, PluginMark, pluginSettings, useBusy, usePluginSettings } from "./settings-parts.tsx";
import { openStandardFrontend } from "./standard-frontend.ts";
import { accountQuestion, answerAccount, KiroshiAccountDialog, nameOf, SignInCard } from "./sign-in.tsx";

/** How often a window asks again what comes first, when nothing tells it. */
const READ_AGAIN_MS = 60_000;

/** One dialog across steps, so focus never returns to a thread between sign-in and setup. */
function Screen({ view = window, step, mark, title, text, notice, children }: { view?: Window; step: string; mark?: ReactNode; title: string; text?: string | undefined; notice?: ReactNode; children?: ReactNode }) {
  const signIn = step === "sign-in";
  const id = useId();
  const screen = useRef<HTMLDialogElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [popups, setPopups] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => cover(screen.current!), []);
  const noticed = Boolean(notice);
  useLayoutEffect(() => {
    heading.current!.focus({ preventScroll: true });
    scroller.current!.scrollTop = 0;
  }, [step, noticed]);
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
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${id}-title`}
      aria-describedby={text ? `${id}-text` : undefined}
      aria-live="off"
      // T3 Code's early listeners for shortcuts leave alone what is typed inside this.
      data-keybinding-capture=""
      data-kiroshi-first={step}
      className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none flex-col border-0 bg-background p-0 text-foreground outline-none open:flex [-webkit-app-region:no-drag]"
    >
      {/* The window can still be moved, and its own buttons keep their place. */}
      <div className="drag-region h-(--workspace-topbar-height) w-full shrink-0" />
      <div ref={scroller} className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] place-items-center overflow-y-auto px-5 py-7 text-[13px] leading-[1.4] wrap-anywhere">
        <div className={signIn ? "grid w-full max-w-[500px] justify-items-center gap-3.5 text-center" : "grid w-full max-w-[500px] gap-[17px]"}>
          <header className={signIn ? "mb-3 grid justify-items-center gap-3.5" : "mb-2 flex items-center gap-[15px]"}>
            {mark}
            <div className="min-w-0">
              <h1 ref={heading} id={`${id}-title`} tabIndex={-1} dir="auto" className="text-xl leading-[1.4] font-semibold outline-none data-[brand]:text-2xl" data-brand={signIn ? "" : undefined}>{title}</h1>
              {text ? <p id={`${id}-text`} className="text-muted-foreground">{text}</p> : null}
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
    <>
      <Button size="sm-multiline" variant="ghost-muted" className="max-w-full text-[13px]" onClick={() => void openStandardFrontend(restore).catch(() => setFailed(true))}>Use the standard T3 Code</Button>
      {failed ? <p role="alert" className="text-destructive-foreground">Desktop could not switch. Choose View → Restore Bundled Frontend in its menu. On Windows and Linux, Alt shows the menu.</p> : null}
    </>
  );
}

function Ways({ user }: LiveActivationState) {
  return (
    <>
      {user ? <Button size="sm-multiline" variant="ghost-muted" className="ml-auto max-w-full text-[13px]" onClick={() => void getKiroshiActivation().signOut()}>Not {nameOf(user)}?</Button> : null}
      <RestoreBundledFrontend />
    </>
  );
}

/** Asks whose account it is and for the setup of a required plugin, or covers the window while they come before everything else. */
export function KiroshiSetup() {
  const kiroshi = getKiroshiActivation();
  const activation = useKiroshiActivationState();
  const settings = usePluginSettings();
  const { status, config, accountToConfirm, unanswered, outdated } = activation;
  const signedOut = status === "signed-out" || status === "signing-in";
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

  const next = pluginRows(settings, activation).find(({ plugin }) => needsSetup(plugin));
  // The entry module starts activation only after successful boot. A stock app without that module
  // has no Controller to wait for. Once started, keep the app covered until discovery answers.
  const starting = status === "idle" && "__KIROSHI__" in window && !document.getElementById("boot-error");
  const discovering = status === "unavailable" && unanswered;
  const loading = status === "checking-session" || ((status === "signed-in" || status === "reconnecting") && settings.configuration === null);
  const step = signedOut
    ? config?.signInRequired || outdated
      ? accountToConfirm ? "account" : "sign-in"
      : null
    : starting || discovering || loading ? "loading" : next ? `plugin:${next.pluginId}` : null;
  if (!step) return <KiroshiAccountDialog />;

  const silent = discovering || status === "reconnecting" || (signedOut && unanswered) || failed;
  const notice = silent ? (
    <Banner
      variant="warning"
      title={failed && status === "signed-in" ? "The plugins could not be loaded" : "Kiroshi does not answer"}
      action={
        <Button size="sm" variant="outline" className={BUSY} aria-disabled={trying || undefined} onClick={() => retry(() => (signedOut || discovering ? kiroshi.readConfiguration() : Promise.all([kiroshi.refresh(), pluginSettings().reload()])))}>
          Try again
        </Button>
      }
    >
      <p>{step === "account" ? "Your sign-in is kept." : step === "sign-in" ? "You can sign in when it answers." : next ? "Your changes are still here." : "We couldn’t check what your team requires."}</p>
    </Banner>
  ) : null;
  const screen = { step, notice };

  if (step === "account") {
    const { title, text } = accountQuestion(accountToConfirm!, activation);
    return (
      <Screen {...screen} title={title} text={text}>
        <div className="flex flex-wrap gap-2 px-3 sm:px-4">
          <Button onClick={() => answerAccount(true)}>Continue</Button>
          <Button variant="outline" onClick={() => answerAccount(false)}>That's not me</Button>
        </div>
        <RestoreBundledFrontend />
      </Screen>
    );
  }
  if (step === "sign-in") {
    return (
      <Screen {...screen} mark={<KiroshiMark logo width={58} height={58} aria-hidden="true" />} title="Kiroshi">
        <SignInCard state={activation} first />
        <RestoreBundledFrontend />
      </Screen>
    );
  }
  if (!next) {
    return (
      <Screen {...screen} mark={silent ? null : <Spinner size="md" className="mt-1" />} title={silent ? "Your plugins are not loaded" : starting ? "Kiroshi" : status === "checking-session" ? "Checking your sign-in" : "Loading your plugins"}>
        <RestoreBundledFrontend />
      </Screen>
    );
  }
  return (
    <Screen
      {...screen}
      mark={next.plugin?.icon ? <img alt="" className="size-11 shrink-0" src={`data:image/svg+xml,${encodeURIComponent(next.plugin.icon)}`} /> : <PluginMark title={next.title} large />}
      title={`Set up ${next.title}`}
      text={next.description}
    >
      <SetupForm key={next.pluginId} plugin={next.plugin!} activation={activation} settings={settings}>
        <Ways {...activation} />
      </SetupForm>
    </Screen>
  );
}

/** Covers a thread in its own window while the main one is covered. It stands before the thread, so that it hears keys first. */
export function KiroshiPopoutCover({ view }: { view: Window }) {
  useLayoutEffect(() => guardKeys(view), [view]);
  const { status } = useKiroshiActivationState();
  if (!useSyncExternalStore(subscribeCover, isCovered)) return null;
  const step = status === "signed-out" || status === "signing-in" ? "signin" : status === "signed-in" || status === "reconnecting" ? "setup" : "checking";
  const title = {
    signin: "Sign in to Kiroshi in the main window",
    setup: "Finish setting up Kiroshi in the main window",
    checking: "Checking Kiroshi in the main window",
  }[step];
  return (
    <Screen view={view} step={`popout:${step}`} title={title} text="This thread keeps running and is here when you have finished.">
      <div className="px-3 sm:px-4">
        <Button onClick={() => void window.desktopBridge?.revealWindow()}>Show main window</Button>
      </div>
    </Screen>
  );
}
