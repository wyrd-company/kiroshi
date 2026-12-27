#!/usr/bin/env node
// Signs in at the identity provider's login form without a browser:
//
//   node form-sign-in.mjs <authorization URL> <email> <password>
//     Follows the provider's redirects with a cookie jar, submits its login form, lands on Kiroshi's
//     callback page and prints where it landed and the return value the page's link holds.
const [authorizationUrl, login, password] = process.argv.slice(2);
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

process.stdout.write(
  `${JSON.stringify({
    landed: `${where.origin}${where.pathname}`,
    status: landed.status,
    heading: /<h1>([^<]*)<\/h1>/u.exec(landed.text)?.[1] ?? null,
    hasAccount: landed.text.includes(login),
    returnValue: /kiroshi-signin:[\w-]+\.([\w-]+)"/u.exec(landed.text)?.[1] ?? null,
  })}\n`,
);
