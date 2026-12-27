// Signing in on the Controller's page. The tab goes to the identity provider and comes back to
// /controller/signed-in with a value that only the attempt this tab started can use. The tab keeps
// that attempt, the session and the address the person asked for in its own sessionStorage.
export const SESSION_KEY = "kiroshi.controller.session";
const ATTEMPT_KEY = "kiroshi.controller.sign-in";

const FAILED = {
  cancelled: "The sign-in was cancelled. Nothing changed.",
  provider_refused: "Your identity provider did not sign you in.",
  expired: "The sign-in took too long.",
};

async function post(path, body) {
  try {
    const response = await fetch(`/api/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Kiroshi-Api-Version": "1.2" },
      body: JSON.stringify(body),
    });
    return { ok: response.ok, body: await response.json().catch(() => null) };
  } catch {
    return { ok: false, body: { error: { message: "The Kiroshi Controller cannot be reached." } } };
  }
}

/** Sends this tab to the identity provider, to come back to `returnTo` signed in. Resolves to why it could not, or to null. */
export async function startSignIn(returnTo = location.href) {
  const { ok, body } = await post("auth/sign-in", { client: "page" });
  if (!ok) return body?.error?.message ?? "Kiroshi could not start the sign-in.";
  sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify({ attemptId: body.attemptId, secret: body.secret, returnTo }));
  location.replace(body.authorizationUrl);
  return null;
}

/**
 * Finishes the sign-in this tab started, with what the browser brought back: `<attemptId>.<returnValue>`,
 * or the attempt alone when nobody was signed in. Another attempt changes nothing. Resolves to where to
 * go, with the reason when there is no session.
 */
export async function finishSignIn(returned) {
  const attempt = JSON.parse(sessionStorage.getItem(ATTEMPT_KEY) ?? "null");
  const [attemptId, returnValue] = returned.split(".");
  if (attempt?.attemptId !== attemptId) return { returnTo: new URL("/controller", location.href).href, problem: "No sign-in is waiting in this tab." };
  const { ok, body } = await post(`auth/sign-in/${attemptId}`, { secret: attempt.secret, ...(returnValue ? { returnValue } : {}) });
  sessionStorage.removeItem(ATTEMPT_KEY);
  if (ok && body?.status === "signed_in") {
    sessionStorage.setItem(SESSION_KEY, body.session);
    return { returnTo: attempt.returnTo, problem: null };
  }
  return { returnTo: attempt.returnTo, problem: FAILED[body?.reason] ?? body?.error?.message ?? "The sign-in could not be finished." };
}
