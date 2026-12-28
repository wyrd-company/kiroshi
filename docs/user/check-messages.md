---
title: Check a message before it is sent
product: kiroshi
order: 13
---

# Check a message before it is sent

A plugin can look at where a message goes before it leaves the message box, and ask the user what to do with it. The message stays where it is until they choose. Kiroshi tells your plugin where the message goes and does not give it the message.

![T3 Code with a message that was not sent. Above the message box a plugin says why, and offers another agent, a few more messages, or to send it and wait](assets/message-check.png)

This page builds `@example/freeze`, which asks before a message is sent during a code freeze. It assumes you can [author a plugin](author-plugins.md). Message checks arrived with version `1.3` of the frontend extension contract.

## 1. Ask for the permission

Request the access `message.check` in `package.json`:

```json
{
  "name": "@example/freeze",
  "version": "1.0.0",
  "type": "module",
  "kiroshi": {
    "pluginId": "example.freeze",
    "hostApi": "^1.0.0",
    "access": { "required": ["message.check"] },
    "configuration": {
      "title": "Code freeze",
      "description": "Asks before a message is sent during a code freeze.",
      "settings": {
        "until": { "type": "string", "title": "Freeze until", "description": "A date, such as 2027-01-04.", "maxLength": 10 }
      }
    },
    "frontend": { "module": "frontend.mjs" }
  }
}
```

A service owner reads it when they add your plugin, and each user before they allow it: **See when you send a message, and hold it back. Kiroshi does not give it the message**. Put it under `optional` when your plugin has other parts that work without it. Until a user allows it, Kiroshi does not call your check and does not draw its choices.

## 2. Answer for each message, and draw the choices

```js
// frontend.mjs
const isFrozen = (until) => Date.parse(until) > Date.now();

export default {
  pluginId: "example.freeze",
  contractVersion: "1.3",
  contributions: [
    {
      point: "message-check",
      id: "freeze",
      title: "Code freeze",
      progress: "Checking the code freeze",
      tone: "warning",
      check(message, { getSettings }) {
        return { action: isFrozen(getSettings()?.effective.until) ? "ask" : "send" };
      },
      mount({ element, scope, host }) {
        const document = element.ownerDocument;
        const button = (label, press) => {
          const made = document.createElement("button");
          made.type = "button";
          made.textContent = label;
          made.setAttribute("style", "padding: 4px 12px; border: 1px solid var(--input); border-radius: 8px; background: var(--background)");
          made.addEventListener("click", press);
          return made;
        };
        const draw = ({ message }) => {
          if (message === null) return element.replaceChildren();
          const text = document.createElement("p");
          const until = host.getSettings().effective.until;
          // A message for the turn in progress has gone already.
          if (message.delivery === "running-turn") {
            text.textContent = `Sent. The code is frozen until ${until}.`;
            return element.replaceChildren(text, button("Hide", () => host.close()));
          }
          text.textContent = `Not sent. The code is frozen until ${until}.`;
          element.replaceChildren(
            text,
            button("Send anyway", () => void host.send({ messageId: message.messageId })),
            button("Back to the message", () => host.close()),
          );
        };
        draw(scope);
        return { update: draw };
      },
    },
  ],
};
```

- **`check(message, context)`** answers `{ action: "send" }` or `{ action: "ask" }`, at once or as a promise. `context` has `callOperation`, `activeTargets`, `getSettings` and a `signal` that is aborted when the answer no longer counts.
- **`message`** says where the message goes: `messageId`, `thread`, `project`, `isServerThread`, `providerInstanceId`, `model` and `delivery`. The ID is the one the message has once it is sent. A new thread already has the ID it keeps.
- **`progress`** stands above the message box while your check runs.
- **`mount`** draws the choices. It runs once for each thread the user opens, also while nothing is asked, and `scope.message` is the message you asked about. Use T3 Code's theme variables, and write `tone: "warning"` for the color of its warnings.

When `check` needs more than the settings, keep what it found by `messageId`, so your view does not ask again.

## 3. Send the message the way the user chose

`host.send({ messageId, model })` sends the kept message, once. Call it for what the user activates in your view: a click, or Enter or Space, on a button, a link or an element with the role of one. Each of these allows one send. Moving through your choices, typing in them and ticking a box allow none.

Pass `model` as `{ providerInstanceId, model }` to send it with another model, also one of another provider. T3 Code then hands the conversation over, and the thread goes on with that model. Put its name on the choice, so the user knows what they press. `host.modelName({ providerInstanceId, model })` gives the name T3 Code shows, or `null` when its server does not have that model:

```js
const claude = { providerInstanceId: "claudeAgent", model: "claude-opus-4-6" };
const name = host.modelName(claude);
if (name !== null) element.append(button(`Continue with Claude (${name})`, () => void host.send({ messageId: message.messageId, model: claude })));
```

It answers once, when it is known what became of the message: `{ ok: true }` when T3 Code has taken it, and otherwise `{ ok: false, reason }`. The draft is then still in the message box:

| `reason` | What happened |
| --- | --- |
| `no-message` | The user edited the message, closed your choices or sent it again. Your next check has a new `messageId` |
| `no-choice` | The user activated nothing in your choices for this send |
| `kept` | Another plugin asks about the message now. The user has answered you, so you are not asked again when they send it |
| `model-unavailable` | T3 Code cannot use that model in this thread |
| `not-sent` | T3 Code did not take the message, for example because its server is away, or cannot tell. It says why |

Always offer a way to send the message as it is. `host.close()` takes your choices away and leaves the message in the box. So do Escape, an edit and another model.

## 4. Show choices for a thread without a message

`host.show()` shows your choices when no message waits, for example in a thread whose last turn your service refused. `scope.limitReached` is `true` while T3 Code says that the last turn ended at a usage limit. With `host.show({ replacesLimitNotice: true })` your choices stand in for T3 Code's own notice of it, for as long as your view shows something. Leave that out when the provider itself refused, so the user still sees what T3 Code offers.

Draw again whenever something changes, and call `host.close()` when there is nothing left to choose.

## What you can rely on

- **A slow or broken check keeps no message.** Without an answer in two seconds, or with an error, the message goes. An answer that comes later counts for nothing, also when your check held up the window that long. When your choices fail or stay empty, Kiroshi offers to send the message in their place.
- **A message for the turn in progress goes at once.** `delivery` is `running-turn`, and your choices stand beside the message box while that turn runs. `queue` is a message that waits behind the turn in progress, and `new-turn` any other. Both stay in the box.
- **A message that waited gets a turn of its own.** When another turn has begun by the time the user chooses, the message goes into the queue behind it. It never joins that turn.
- **`thread` is where the message goes,** also for a side chat that T3 Code tries again after a lost connection. When that changes before the user chooses, you are asked again.
- **Several plugins can ask.** The user answers one after the other.
- **Every way of sending from the message box is checked:** the first message of a new thread and of a side chat, each message when the user picked several models, and one that is sent from the comment on a quoted answer. Answers to an agent's question, feedback on an approval, and edits to a message that is already in the queue are not messages. Messages from T3 Code's mobile app, its command line, workflows and agents do not pass through this message box.

A check is a help for the user, and no lock: enforce a rule where the work runs.
