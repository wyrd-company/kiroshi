#!/usr/bin/env node
// Submits the OIDC provider login form and Kiroshi confirmation POST without a browser:
//
//   node form-sign-in.mjs <authorization URL> <email> <password> [confirmationCode]
//     Follows the provider's redirects with a cookie jar, submits its login form, lands on the
//     Kiroshi confirmation page and returns its details (and token). When confirmationCode is
//     omitted, stops before POST so the caller can verify GET never mints a session.
//
//   node form-sign-in.mjs --confirm <callback URL> <token> <confirmationCode> [action]
//     Submits the same-origin POST confirmation form and returns its status and heading.
const args = process.argv.slice(2);

if (args[0] === "--confirm") {
  const [, callbackUrl, token, confirmationCode, action = "confirm"] = args;
  const where = new URL(callbackUrl);
  const response = await fetch(`${where.origin}${where.pathname}`, {
    method: "POST",
    redirect: "manual",
    headers: {
      Origin: where.origin,
      "Sec-Fetch-Site": "same-origin",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ token, code: confirmationCode, action }).toString(),
  });
  const text = await response.text();
  process.stdout.write(`${JSON.stringify({ status: response.status, heading: /<h1>([^<]*)<\/h1>/u.exec(text)?.[1] ?? null })}\n`);
  process.exit(0);
}

const [authorizationUrl, login, password, confirmationCode] = args;
const jar = new Map();

async function go(start, init = {}) {
  let url = start;
  let options = init;
  for (let hop = 0; hop < 12; hop += 1) {
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await fetch(url, { ...options, redirect: "manual", headers: { ...options.headers, ...(cookie ? { cookie } : {}) } });
    for (const set of response.headers.getSetCookie()) {
      const pair = set.split(";")[0];
      jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    if (response.status >= 300 && response.status < 400) {
      url = new URL(response.headers.get("location"), url).href;
      options = {};
      continue;
    }
    return { url, status: response.status, text: await response.text() };
  }
  throw new Error("Too many redirects");
}

const form = await go(authorizationUrl);
const action = /<form[^>]*action="([^"]*)"/u.exec(form.text)?.[1]?.replaceAll("&amp;", "&") || form.url;
const landed = await go(new URL(action, form.url).href, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login, password }).toString() });
const where = new URL(landed.url);
const token = /name="token" value="([^"]+)"/u.exec(landed.text)?.[1] ?? null;
const result = {
  landed: `${where.origin}${where.pathname}`,
  getStatus: landed.status,
  getHeading: /<h1>([^<]*)<\/h1>/u.exec(landed.text)?.[1] ?? null,
  sawLoginForm: /name="password"/u.test(form.text),
  sawConfirmationForm: Boolean(token && /name="code"/u.test(landed.text)),
  hasAccount: landed.text.includes(login),
  hasService: landed.text.includes(where.origin),
  hasWarning: /your own Desktop window/iu.test(landed.text) && /unsolicited/iu.test(landed.text),
  ...(confirmationCode ? {} : { token }),
};

if (confirmationCode && token) {
  const confirmed = await go(`${where.origin}${where.pathname}`, {
    method: "POST",
    headers: {
      Origin: where.origin,
      "Sec-Fetch-Site": "same-origin",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ token, code: confirmationCode, action: "confirm" }).toString(),
  });
  result.status = confirmed.status;
  result.heading = /<h1>([^<]*)<\/h1>/u.exec(confirmed.text)?.[1] ?? null;
} else {
  result.status = landed.status;
  result.heading = result.getHeading;
}

process.stdout.write(`${JSON.stringify(result)}\n`);
