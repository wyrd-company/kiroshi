import { getKiroshiActivation } from "./activation.ts";
import { useKiroshiActivationState } from "./activation-react.ts";

/**
 * Renders Kiroshi extension session controls inside Settings only when the page is served by a
 * Kiroshi service with `/kiroshi-config.json`. Returns null otherwise so stock/test views stay
 * completely unchanged.
 */
export function KiroshiAccountSettings() {
  const state = useKiroshiActivationState();
  if (!state.config) return null;
  const activation = getKiroshiActivation();

  if (state.status === "signing-in" && state.pendingSignIn) {
    return (
      <div className="space-y-2 rounded-lg border p-3 text-sm" data-kiroshi-account-panel="signing-in">
        <p className="font-medium">Confirm Kiroshi sign-in in your browser</p>
        <p className="text-muted-foreground">
          Enter this code on the browser confirmation page. Desktop finishes signing in automatically once confirmed.
        </p>
        <p className="font-mono text-base font-semibold tracking-wider" data-kiroshi-signin-code="">
          {state.pendingSignIn.confirmationCode}
        </p>
        <div className="flex flex-wrap gap-2">
          <a
            href={state.pendingSignIn.authorizationUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
          >
            Open browser sign-in
          </a>
          <button type="button" className="underline" onClick={() => activation.cancelSignIn()}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  if (state.status === "signed-in" || state.status === "reconnecting") {
    const accountLabel = state.user?.name || state.user?.email || state.user?.userId || "Signed-in account";
    return (
      <div className="space-y-2 rounded-lg border p-3 text-sm" data-kiroshi-account-panel={state.status}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="font-medium">Kiroshi extensions ({accountLabel})</p>
            <p className="text-muted-foreground">
              {state.activePlugins.length} active {state.activePlugins.length === 1 ? "plugin" : "plugins"}
              {state.status === "reconnecting" ? " · Reconnecting to service…" : ""}
            </p>
          </div>
          <div className="flex gap-2">
            <button type="button" className="underline" onClick={() => void activation.refresh()}>
              Refresh
            </button>
            <button type="button" className="underline" onClick={() => void activation.signOut()}>
              Sign out
            </button>
          </div>
        </div>
        {state.hiddenContributions.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{state.hiddenContributions.length} hidden widget(s)</span>
            <button
              type="button"
              className="underline"
              onClick={() => {
                for (const id of state.hiddenContributions) activation.showContribution(id);
              }}
            >
              Show all hidden widgets
            </button>
          </div>
        ) : null}
        {state.lastError ? <p role="status" className="text-xs text-destructive">{state.lastError}</p> : null}
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-lg border p-3 text-sm" data-kiroshi-account-panel="signed-out">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-medium">Kiroshi extensions</p>
          <p className="text-muted-foreground">
            Sign in to load your enabled plugins. Ordinary chats and tools keep working while signed out.
          </p>
        </div>
        <button
          type="button"
          className="underline"
          data-kiroshi-signin-button=""
          onClick={() => void activation.beginSignIn().catch(() => {})}
        >
          Sign in to Kiroshi
        </button>
      </div>
      {state.lastError ? <p role="status" className="text-xs text-destructive">{state.lastError}</p> : null}
    </div>
  );
}
