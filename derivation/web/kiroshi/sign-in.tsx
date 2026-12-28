// Signing in to Kiroshi, where the person meets it: the card in Settings → Plugins, the line above the
// sidebar's footer, the question whose account it is, and the link that comes back from the browser.
// The runtime in activation.ts does the work.
import { useNavigate } from "@tanstack/react-router";
import { useId, useState, type FormEvent } from "react";

import { DialogWindow } from "../../components/DialogWindow";
import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../components/ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogAction,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Spinner } from "../../components/ui/spinner";
import { stackedThreadToast, toastManager } from "../../components/ui/toast";
import { getKiroshiActivation, KIROSHI_PLUGINS_PATH, type KiroshiUser, type LiveActivationState } from "./activation.ts";
import { useKiroshiActivationState } from "./activation-react.ts";
import { PluginUpdateNotice } from "./plugin-updates.tsx";
import { waitingSetups } from "./required-setup.tsx";
import { BUSY, pluginRoute, useBusy, usePluginSettings } from "./settings-parts.tsx";

const LINK_PREFIX = "kiroshi-signin:";

export const nameOf = (user: KiroshiUser) => user.name || user.email || user.userId;

/** Says who signed in, because the window otherwise only stops asking. */
function greet() {
  const { status, user } = getKiroshiActivation().getState();
  if (status === "signed-in" && user) toastManager.add(stackedThreadToast({ type: "success", title: `Signed in to Kiroshi as ${nameOf(user)}` }));
}

/**
 * Takes the text of a `t3code://pair` link when it returns a Kiroshi sign-in, and says whether it did.
 * The stock pairing code reads every other text. T3 Code opens links one after another, so this never
 * makes the next one wait for the Controller.
 */
export function receiveSignInLink(text: string): boolean {
  if (!text.startsWith(LINK_PREFIX)) return false;
  const [attemptId = "", returnValue = ""] = text.slice(LINK_PREFIX.length).split(".");
  void getKiroshiActivation()
    .finishSignIn(attemptId, returnValue)
    .then((taken) => {
      if (taken) greet();
      else
        toastManager.add(
          stackedThreadToast({ type: "error", title: "No sign-in is waiting here", description: "The link belongs to another sign-in or to one that ended. If you are not signed in to Kiroshi, start again from this window." }),
        );
    });
  return true;
}

function CodeForm({ error }: { error: string | null }) {
  const id = useId();
  const [code, setCode] = useState("");
  const [busy, run] = useBusy();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    run(() => getKiroshiActivation().enterSignInCode(code).then(greet));
  };
  return (
    <form className="space-y-1.5 pt-3 pb-2" onSubmit={submit}>
      <label htmlFor={id} className="text-sm font-medium">
        Code from the browser
      </label>
      <p id={`${id}-hint`} className="text-xs text-muted-foreground">
        The page shows it after you sign in there.
      </p>
      <div className="flex gap-2">
        <Input
          id={id}
          className="w-40"
          font="mono"
          size="sm"
          autoComplete="off"
          spellCheck={false}
          placeholder="XXXX-XXXX"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          aria-describedby={error ? `${id}-hint ${id}-error` : `${id}-hint`}
          aria-invalid={error !== null || undefined}
        />
        <Button size="sm" type="submit" className={BUSY} aria-disabled={busy || undefined} disabled={code.replace(/[\s-]/gu, "").length !== 8}>
          Sign in
        </Button>
      </div>
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-xs text-destructive-foreground">
          {error}
        </p>
      ) : null}
    </form>
  );
}

/** Everything a sign-in needs, on the page in Settings or, with `first`, on the screen that comes before everything else. */
export function SignInCard({ state, first = false }: { state: LiveActivationState; first?: boolean }) {
  const activation = getKiroshiActivation();
  const pending = state.pendingSignIn;
  const [typingFor, setTypingFor] = useState<string | null>(null);
  const [busy, run] = useBusy();
  // That screen says itself that Kiroshi does not answer.
  const message = first && state.unanswered ? null : state.lastError;
  const error = message ? (
    <span role="alert" className="text-destructive-foreground">
      {message}
    </span>
  ) : null;
  if (!pending) {
    return (
      <SettingsSection title={first ? "Sign in" : "Plugins"} hideTitle={first} data-kiroshi-account-panel="signed-out">
        <SettingsRow
          title={first ? "Sign in to Kiroshi" : "Sign in to use plugins"}
          description={first ? "Your browser opens the sign-in page and brings you back here." : "Your plugins and your settings for them load after you sign in. Everything else in T3 Code works without it."}
          status={error}
          control={
            <Button size="sm" className={BUSY} aria-disabled={busy || undefined} data-kiroshi-signin-button="" onClick={() => run(() => activation.beginSignIn())}>
              {error ? "Try again" : "Sign in"}
            </Button>
          }
        />
      </SettingsSection>
    );
  }
  const typing = typingFor === pending.attemptId;
  return (
    <SettingsSection title={first ? "Sign in" : "Plugins"} hideTitle={first} data-kiroshi-account-panel="signing-in">
      <SettingsRow
        title={
          <span className="inline-flex items-center gap-2">
            <Spinner size="md" /> Finish signing in in your browser
          </span>
        }
        description="This window continues by itself when you are done."
        status={
          <span className="flex flex-col items-start gap-1.5">
            {typing ? null : error}
            <a href={pending.authorizationUrl} target="_blank" rel="noopener noreferrer" className="underline">
              Open the page again
            </a>
            {typing ? null : (
              <button type="button" className="underline" data-kiroshi-signin-enter-code="" onClick={() => setTypingFor(pending.attemptId)}>
                T3 Code did not notice? Enter a code
              </button>
            )}
          </span>
        }
        control={
          <Button size="sm" variant="outline" onClick={() => activation.cancelSignIn()}>
            Cancel
          </Button>
        }
      >
        {typing ? <CodeForm key={pending.attemptId} error={message} /> : null}
      </SettingsRow>
    </SettingsSection>
  );
}

function SignedInSidebarLine({ activation }: { activation: LiveActivationState }) {
  const settings = usePluginSettings();
  const navigate = useNavigate();
  const [next] = waitingSetups(settings, activation);
  if (!next) return <PluginUpdateNotice activation={activation} settings={settings} sidebar />;
  return (
    // The stock description colour falls below 4.5:1 on this surface.
    <Alert variant="sidebar" role="status" className="[&_[data-slot=alert-description]]:text-sidebar-foreground" data-kiroshi-sidebar-line="setup">
      <AlertTitle>{`Set up ${next.title}`}</AlertTitle>
      <AlertDescription>Your team requires it.</AlertDescription>
      <AlertAction>
        <Button size="xs" variant="outline" onClick={() => void navigate({ to: pluginRoute(next.pluginId) })}>
          Set it up
        </Button>
      </AlertAction>
    </Alert>
  );
}

/** The sidebar has one line: sign-in first, required setup next, then plugin updates. */
export function KiroshiSidebarLine() {
  const activation = useKiroshiActivationState();
  const { status, pendingSignIn, lastError } = activation;
  const navigate = useNavigate();
  if (status === "signed-in") return <SignedInSidebarLine activation={activation} />;
  if (status !== "signed-out" && status !== "signing-in") return null;
  return (
    // The stock description colour falls below 4.5:1 on this surface.
    <Alert variant="sidebar" role="status" className="[&_[data-slot=alert-description]]:text-sidebar-foreground" data-kiroshi-sidebar-line={status}>
      <AlertTitle>{pendingSignIn ? "Finish signing in in your browser" : "Sign in to Kiroshi"}</AlertTitle>
      {pendingSignIn ? null : <AlertDescription>{lastError ?? "Your team's plugins load after you sign in."}</AlertDescription>}
      <AlertAction>
        {pendingSignIn ? (
          // The route joins the tree when the router starts, so the generated route types do not list it.
          <Button size="xs" variant="outline" onClick={() => void navigate({ to: KIROSHI_PLUGINS_PATH as "/settings/about" })}>
            Show options
          </Button>
        ) : (
          <Button size="xs" variant="outline" onClick={() => void getKiroshiActivation().beginSignIn()}>
            Sign in
          </Button>
        )}
      </AlertAction>
    </Alert>
  );
}

/** The question whether the account that a sign-in ended with is the person's own. */
export const accountQuestion = (user: KiroshiUser, { config }: LiveActivationState) => ({
  title: `Continue as ${nameOf(user)}?`,
  text: `${user.email ?? user.userId} signed in to ${config ? new URL(config.origin).host : "Kiroshi"}. T3 Code asks when the account changes, so that you never work in someone else's.`,
});
export const answerAccount = (mine: boolean) => void getKiroshiActivation().confirmAccount(mine).then(greet);

/** Asks whose account it is before anything uses it. The screen that comes before everything else asks on its own. */
export function KiroshiAccountDialog() {
  const activation = useKiroshiActivationState();
  const { accountToConfirm } = activation;
  // The account stays in the dialog while it closes.
  const [shown, setShown] = useState<KiroshiUser | null>(null);
  if (accountToConfirm !== null && accountToConfirm !== shown) setShown(accountToConfirm);
  return (
    <DialogWindow open={accountToConfirm !== null} onWindowClosed={() => answerAccount(false)}>
      <AlertDialog
        open={accountToConfirm !== null}
        onOpenChange={(open) => {
          if (!open) answerAccount(false);
        }}
      >
        {shown ? (
          <AlertDialogPopup data-kiroshi-account-dialog="">
            <AlertDialogHeader>
              <AlertDialogTitle>{accountQuestion(shown, activation).title}</AlertDialogTitle>
              <AlertDialogDescription>{accountQuestion(shown, activation).text}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>That's not me</AlertDialogClose>
              <AlertDialogAction onClick={() => answerAccount(true)}>Continue</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogPopup>
        ) : null}
      </AlertDialog>
    </DialogWindow>
  );
}
