---
title: Check who began a call to your service
product: kiroshi
order: 15
---

# Check who began a call to your service

A plugin's backend can call a service outside Kiroshi with `connection.call`. When the service keeps some actions for people, it has to know whether a person or a coding agent began the call, and it cannot take the plugin's word for it. The Kiroshi Controller can state this in every call and sign the call with its own key. Your service checks the signature with the public half of that key, so the two share no secret.

## 1. Have the calls signed

Declare the service in `kiroshi.connections` of the plugin's `package.json`, with `backendContract` 1.5:

```json
"connections": [
  {
    "name": "votes",
    "title": "Voting service",
    "actions": ["read", "vote"],
    "credential": false,
    "signed": true,
    "personOnly": true,
    "controllerOnly": true
  }
]
```

| Member | What it does |
| --- | --- |
| `signed` | The Controller states in each call who began it, and signs the call. The service learns the person's name and how your sign-in provider identifies them |
| `personOnly` | The connection serves only calls that a person began. Others are refused before they leave Kiroshi |
| `controllerOnly` | The connection serves only calls that ran on the Controller all the way, and not on a T3 Code server, where coding agents run too |

Each is optional and works without the others. A connection with `signed` serves only calls that have a person, because it says whose each one is. A trigger, a shared job and a call that a plugin makes for a thread by itself have none and are refused. A signed call needs no credential: a service owner [enters the service's address](manage-plugins-and-policies.md#connect-a-plugin-to-a-service) and nothing else. The Controller sends every signed call itself, also for a plugin that runs on a T3 Code server, so the Controller has to reach that address. The plugin asks for the access `connection.call:<plugin ID>.<name>` and makes the call as [every connection](author-plugins.md#keep-secrets-out-of-settings-and-stored-data) does. When the connection does not serve a call, the plugin gets the error `denied` with a message that says why.

## 2. Read the call

The Controller sends a `POST` with this JSON. Only the `payload` and the choice of one of the declared `actions` come from the plugin. It can set or change nothing else:

```json
{
  "connection": "example.team.votes",
  "sentAt": "2026-12-27T12:00:00.000Z",
  "caller": {
    "origin": "person",
    "place": "controller",
    "pluginId": "example.team",
    "user": { "issuer": "https://id.example.com", "subject": "248289761001", "name": "Ana" }
  },
  "action": "vote",
  "payload": { "for": "lunch" }
}
```

| Member | What it says |
| --- | --- |
| `connection` | The full name of the connection |
| `sentAt` | When the Controller signed the call |
| `caller.origin` | What began the call: `person`, `agent` or `job`. Kiroshi before 0.7.0 could also send `trigger` |
| `caller.place` | `controller`, or `server` when the plugin ran on a T3 Code server. For a call that one plugin made to another, `server` when any of them did |
| `caller.pluginId` | The plugin that makes the call |
| `caller.user` | The person with whose access the call runs. **They began it themselves only when `origin` is `person`.** `issuer` and `subject` together identify them, and `name` is `null` when the sign-in provider gives none |

A later Kiroshi can add members. Ignore those that you do not know.

## 3. Check the signature

Two headers come with the call. `Kiroshi-Signing-Key` has the fingerprint of the Controller's key, the one that `kiroshi fingerprint` prints. `Kiroshi-Signature` has the ML-DSA-44 signature in base64url, about 3,200 characters, which a proxy in front of your service has to let through. The signed bytes are the text `kiroshi-connection-call-v1`, a line feed, and the body exactly as it arrived.

The public key is at `/api/v1/signing-key` of the Controller's address, and reading it needs no credential:

```sh
curl -sS -H 'Kiroshi-Api-Version: 1.4' https://kiroshi.example.com/api/v1/signing-key
```

It answers with the `algorithm`, the `fingerprint` and the `publicKey`, which is a DER-encoded SubjectPublicKeyInfo in base64url. Read it over HTTPS, because whoever can change this answer can sign calls in its place.

Any library with ML-DSA-44 can check the signature, such as OpenSSL from 3.5. In Node.js from 24.6, this checks a call:

```js
import { createPublicKey, verify } from "node:crypto";

/** Checks the calls that the Kiroshi at the address `kiroshi` sends on one `connection`. */
export function createCallCheck({ kiroshi, connection }) {
  let known = { fingerprint: null, key: null };

  async function keyNamed(fingerprint) {
    if (known.fingerprint !== fingerprint) {
      const answer = await fetch(new URL("/api/v1/signing-key", kiroshi), { headers: { "Kiroshi-Api-Version": "1.4" }, redirect: "error" });
      if (!answer.ok) throw new Error(`Kiroshi answered ${answer.status} when asked for its key.`);
      const read = await answer.json();
      known = { fingerprint: read.fingerprint, key: createPublicKey({ key: Buffer.from(read.publicKey, "base64url"), format: "der", type: "spki" }) };
    }
    return known.fingerprint === fingerprint ? known.key : null;
  }

  /** The call, or null when this Kiroshi did not sign it for this connection within the last minute. `body` is a Buffer with the bytes that arrived. */
  return async function checkCall(headers, body) {
    const { "kiroshi-signing-key": fingerprint, "kiroshi-signature": signature } = headers;
    if (!fingerprint || !signature) return null;
    const key = await keyNamed(fingerprint);
    const signed = Buffer.concat([Buffer.from("kiroshi-connection-call-v1\n"), body]);
    if (key === null || !verify(null, signed, key, Buffer.from(signature, "base64url"))) return null;
    const call = JSON.parse(body.toString());
    const isRecent = Math.abs(Date.now() - Date.parse(call.sentAt)) <= 60_000;
    return isRecent && call.connection === connection ? call : null;
  };
}
```

Put the rest of the service into the same file, `service.mjs`. It refuses a call that fails the check, then one that it does not serve, and it refuses calls while Kiroshi does not give its key:

```js
import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";

const checkCall = createCallCheck({ kiroshi: process.env.KIROSHI_URL, connection: "example.team.votes" });

async function answer(request) {
  const call = await checkCall(request.headers, await buffer(request));
  if (call === null) return [401, { error: "This is no call that Kiroshi signed for this service in the last minute." }];
  const { origin, place, pluginId, user } = call.caller;
  if (origin !== "person" || place !== "controller" || pluginId !== "example.team") return [403, { error: "This service does not serve this call." }];
  // The call is this person's. `user.issuer` and `user.subject` identify them.
  return [200, { votedBy: user.name }];
}

createServer(async (request, response) => {
  const [status, body] = await answer(request).catch((error) => {
    console.error(error);
    return [503, { error: "This service cannot check calls at the moment." }];
  });
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}).listen(process.env.PORT ?? 8080);
```

Start it with your Controller's address:

```sh
KIROSHI_URL=https://kiroshi.example.com PORT=8080 node service.mjs
```

- **Check `caller.pluginId`.** The connection's name does not say which plugin calls. A service owner can register a connection of any name for every plugin, and each plugin that calls it gets a valid signature with its own ID. Name the plugin that your service is for, also when the connection belongs to that plugin or has `onlyPlugin`.
- **Check `caller.origin` in your service too,** also when the connection has `personOnly`. Then a plugin that leaves it out changes nothing.
- **Do each thing once.** The same signed call can reach your service twice within the minute. Have the plugin put an ID of its own into the `payload` of each change, and do nothing when you have seen the ID.
- **Limit how often you ask for the key.** Anyone who reaches your service can name a key that you do not know.

## What it means that a person began a call

`person` says that the call came to the Controller's API with the person's own Kiroshi session. A call that a plugin makes to another plugin keeps the origin of the first one, however many there are in between.

| What began the call | `caller.origin` |
| --- | --- |
| A plugin's page or widget in the person's T3 Code window, or a program with the person's own Kiroshi session | `person` |
| A coding agent's tool, through a thread session that the person approved | `agent` |
| Anything that reaches Kiroshi's [MCP endpoint](mcp-and-codex.md), also with a person's own session, because coding agents connect there | `agent` |
| A person's own background job, with `"scope": "user"` | `job` |

- **It does not show that the person pressed something.** A plugin's page runs with the person's session and can call by itself. Install plugins that you trust.
- **It is as safe as the person's session.** A coding agent that runs under the person's own account on their computer can use what the person is signed in to there. Give agents an account of their own when that matters.
- **A Controller under an account that agents use protects nothing.** Whoever reads the Controller's state folder can sign calls as anyone. JavaScript plugins that run on the Controller can read it too.

### When one plugin calls another

A plugin that asks for the access `plugin.invoke:<plugin ID>`, and whose user allows it, can run the operations of that plugin with everything the user allowed that plugin to do. What it does there is the person's own act for your service: when the person began the call, `origin` is `person`, and `pluginId` is the plugin that was called.

A plugin can also ask for `plugin.invoke` without a name, and may then run every plugin that the person uses. The person was never told which, so Kiroshi states no person for a call that came through this access. A connection with `signed` or `personOnly` refuses it. Kiroshi looks at this when one plugin begins to call the other. A permission that the person gives in the middle of that call counts from the next one, and one that they take back ends it at once. Ask for each plugin by its name.

## Use it without a plugin of your own

A connection that a service owner registers for every plugin takes the same members, and `onlyPlugin` limits it to one plugin:

```sh
curl -sS -X POST https://kiroshi.example.com/api/connections \
  -H 'Authorization: Bearer <session>' -H 'Content-Type: application/json' \
  -d '{
    "name": "votes",
    "url": "https://votes.example.com/kiroshi",
    "allowedActions": ["read", "vote"],
    "signed": true,
    "personOnly": true,
    "controllerOnly": true,
    "onlyPlugin": "example.team"
  }'
```

Replace `<session>` with the Kiroshi session of a service owner. The connection's name is then what you gave it, here `votes`.
