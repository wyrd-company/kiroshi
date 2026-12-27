---
title: Use and configure plugins
product: kiroshi
order: 3
---

# Use and configure plugins

![Settings → Plugins in Desktop, showing the signed-in Kiroshi account and a plugin card with its switch, permissions, targets and settings](assets/settings-plugins.png)

**Settings → Plugins** is where you sign in to Kiroshi, turn plugins on and off, approve their permissions and change their settings. It appears in T3 Code Desktop whenever a Kiroshi service with sign-in serves the window. Without a service it is absent, and Settings is the stock one.

## Sign in

Choose **Sign in**, in the line at the bottom of the sidebar or in **Settings → Plugins**. Your browser opens your identity provider. After you sign in there, the browser asks whether to open T3 Code. Agree, and the window you left is signed in, on the same thread and with your unsent message.

The first time on a computer, and when the account changes, T3 Code asks whether to continue as that person. Choose **That's not me** when it is somebody else's.

You stay signed in for 30 days, or for as long as your service owner chose, also when you close Desktop. Chats, tools and every other setting work without signing in. **Sign out** in **Settings → Plugins** ends the session and removes your plugins from the window.

### When T3 Code does not open

The page in the browser also shows a code of eight characters. Use it when the browser is on another computer, or when nothing happens in T3 Code. On a computer without T3 Code, Safari first says that the address is invalid. Choose **OK**, and the code is on the page.

1. In T3 Code, open **Settings → Plugins** and choose **Enter a code** under **Finish signing in in your browser**.
2. Type the code from the browser and choose **Sign in**.

Type the code only in a T3 Code window where you started signing in yourself. If somebody asks you for it, close the page: whoever has the code can sign in as you.

| T3 Code says | What to do |
| --- | --- |
| The sign-in took too long, or has ended | Choose **Sign in** again. A sign-in waits for five minutes, and the code works for two |
| No sign-in is waiting here | The link belongs to another sign-in. If you are not signed in, choose **Sign in** |
| The identity provider or the Kiroshi Controller cannot be reached | Try again in a few minutes. T3 Code works in the meantime |

## Turn a plugin on

![Turning on the Git identity plugin, approving its permission and changing its Cache time in Settings → Plugins](assets/settings-plugins.gif)

The recording turns on **Enabled** on a card marked **Off**, and the badge changes to **Needs permission**. It then checks the required permission, which changes the badge to **On**. Last, it changes **Cache time** from 15 to 30, and the source under the setting changes from **Team base** to **Personal**.

Each installed plugin has a card. Two things must be true before it runs for you:

1. **Enabled** is on. Your team may already have turned it on for you.
2. Every permission marked **Required** is checked. A permission is yours alone to give, and turning a plugin on or changing its settings never gives one. Unchecking one stops the plugin's running work.

The badge beside the title says what is missing:

| Badge | Meaning |
| --- | --- |
| On | The plugin runs for you |
| Off | **Enabled** is off |
| Needs permission | A required permission is not approved |
| Not assigned | No target you can use runs it. Ask the service owner |
| Offline | Every target that runs it is unreachable. Its settings still save |
| Unavailable | No target can run the plugin now, though at least one can be reached, or the service withdrew it. **Runs on** gives each target's reason, such as an Agent that is not compatible |
| Not installed | Your configuration names a plugin that the service owner has not installed |

## Change a setting

Change a value on the card and it saves at once. Under each setting, the page shows where its value comes from: **Team base** for your team's default, or the name of your personal layer.

- Choose the arrow beside a setting to return it to the team default. The arrow beside **Enabled** returns the whole plugin.
- When a value is not allowed, the card keeps it as a draft and marks the setting. Correct it and choose **Save changes**, or choose **Discard draft**.
- When another window saved first, the page loads the latest values and keeps your change as a draft, so nothing is overwritten.

## Repair settings that are not in use

A stricter team base or an updated plugin can refuse a value you saved earlier. The page then says **Some of your personal settings are not in use** and keeps your last valid settings active. Each setting shows the value you saved, and **In use** beside it when another one applies for now. Change or reset each marked setting, then choose **Save changes**. Settings of several plugins save together. When none of your earlier settings were valid, the plugin can be off: repairing a setting leaves it off, so turn **Enabled** on again to use it.

A new team base applies at once, without signing in again. When it conflicts with your own settings, you keep your last valid ones until you repair them.

## Show hidden widgets

When you have hidden a plugin's widget, the account card counts the hidden ones. Choose **Show all** to bring them back.

## Keep several personal layers

The page changes the last of your personal layers that already names the plugin. When none does, it uses the layer whose ID is `personal`, whatever its name, and adds that layer with the name Personal if you have none. To add, order or edit layers yourself, use **Personal Layers** under **Advanced** on the Controller's page, `/controller`. The account card links to it when you have more than one layer.
