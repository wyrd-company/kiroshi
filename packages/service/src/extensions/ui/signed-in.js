// The page the identity provider's answer ends on. What came back leaves the address before anything
// else happens, so it stays in no history entry, bookmark or copied address.
import { finishSignIn, startSignIn } from "./sign-in.js";

const returned = location.hash.slice(1);
history.replaceState(null, "", location.pathname);

const $ = (id) => document.getElementById(id);
const { returnTo, problem } = await finishSignIn(returned);

function show(message) {
  document.title = "Sign in — Kiroshi Controller";
  $("signed-in-heading").textContent = "This sign-in did not finish";
  $("signed-in-problem").textContent = message;
  $("signed-in-retry").hidden = false;
}

$("signed-in-retry").addEventListener("click", async () => {
  $("signed-in-retry").disabled = true;
  const again = await startSignIn(returnTo);
  if (again === null) return;
  $("signed-in-retry").disabled = false;
  show(again);
});

if (problem === null) location.replace(returnTo);
else show(problem);
