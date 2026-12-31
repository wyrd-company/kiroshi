// Signing in to Kiroshi, where the person meets it: the card in Settings → Plugins, the opening screen, the question whose account it is, and the link that comes back from the browser.
// The runtime in activation.ts does the work.
import { useId, useState, type FormEvent } from "react";

import { DialogWindow } from "../../components/DialogWindow";
import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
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
import { getKiroshiActivation, type KiroshiUser, type LiveActivationState } from "./activation.ts";
import { useKiroshiActivationState } from "./activation-react.ts";
import { BUSY, useBusy } from "./settings-parts.tsx";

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
    <form className="grid max-w-full justify-items-start gap-1.5 text-left" onSubmit={submit}>
      <label htmlFor={id} className="text-sm font-medium">
        Code from the browser
      </label>
      <p id={`${id}-hint`} className="text-xs text-muted-foreground">
        The page shows it after you sign in there.
      </p>
      <div className="flex max-w-full flex-wrap gap-2">
        <Input
          id={id}
          className="w-40"
          font="mono"
          size="sm"
          autoFocus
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
  if (first && !pending) {
    return (
      <>
        {error}
        <Button size="lg" className="w-full max-w-[220px]" aria-disabled={busy || undefined} data-kiroshi-signin-button="" onClick={() => run(() => activation.beginSignIn())}>
          {busy ? "Opening your browser…" : "Sign in"}
        </Button>
      </>
    );
  }
  if (!pending) {
    return (
      <SettingsSection title="Plugins" data-kiroshi-account-panel="signed-out">
        <SettingsRow
          title="Sign in to use plugins"
          description="Your plugins and your settings for them load after you sign in."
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
  const options = (
    <>
      <a href={pending.authorizationUrl} target="_blank" rel="noopener noreferrer" className="underline">Open the page again</a>
      {typing ? null : (
        <button type="button" className="underline" data-kiroshi-signin-enter-code="" onClick={() => setTypingFor(pending.attemptId)}>
          Signed in, but still waiting here? Enter the code from the browser
        </button>
      )}
    </>
  );
  const cancel = <Button size="sm" variant="outline" onClick={() => activation.cancelSignIn()}>Cancel</Button>;
  const code = typing ? <CodeForm key={pending.attemptId} error={message} /> : error;
  const title = <span role="status" className="inline-flex items-center gap-2"><Spinner size="md" /> Finish in your browser</span>;
  if (first) return <>{title}{options}{code}{cancel}</>;
  return (
    <SettingsSection title="Plugins" data-kiroshi-account-panel="signing-in">
      <SettingsRow
        title={title}
        description="This window continues by itself when you are done."
        status={<span className="flex flex-col items-start gap-1.5">{options}</span>}
        control={cancel}
      >
        {code}
      </SettingsRow>
    </SettingsSection>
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
