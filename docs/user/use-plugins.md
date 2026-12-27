---
title: Use and configure plugins
product: kiroshi
order: 3
---

# Use and configure plugins

![Settings → Plugins in Desktop, listing five plugins with the state of each: one needs permission, one is off, two are on and one is offline](assets/settings-plugins.png)

**Settings → Plugins** is where you sign in to Kiroshi, see every plugin and what it needs from you, turn plugins on and off, allow what they want to do and change their settings. It appears in T3 Code Desktop whenever a Kiroshi service with sign-in serves the window. Without a service it is absent, and Settings is the stock one.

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

## Find out what a plugin needs

![Opening Standup Notes from the list, where it needs permission, allowing it, and going back to the list, where it is on](assets/settings-plugins.gif)

The recording starts at the list, where Standup Notes says **Needs permission**. Choosing **Review** opens its page, which names what it wants to do. After **Allow**, the page says **You allowed this**. **Plugins** at the top leads back to the list, where the plugin is **On**.

The list shows every installed plugin. Those that wait for something from you come first and have a **Review** button, and the others follow by name. The sentence under a name says what is wrong, or what the plugin does when nothing is. A dot beside **Plugins** in the navigation of Settings says that a plugin waits for you.

| State | Meaning | What to do |
| --- | --- | --- |
| On | The plugin works for you. The sentence names a server where it does not, because the server is offline, or a widget or thread field that failed in this window | For a failed widget or field, choose **Try again** on the plugin's page |
| Not loaded | Kiroshi runs the plugin, and its part in T3 Code did not load, so what it adds to this window is missing | Reload T3 Code. When that does not help, tell a service owner what its page says went wrong |
| Off | You turned it off, or never turned it on | Turn it on on its page |
| Needs permission | It is on, and waits until you allow what it wants to do | Choose **Review**, then **Allow** or **Turn it off** |
| Offline | It runs only on servers that cannot be reached | Nothing. It comes back by itself, and its settings still save |
| Not paired yet | It runs only on T3 Code servers that you have not paired with Kiroshi. Service owners see this | Pair the server, as [approving an Agent](manage-agents.md#2-approve-the-agent-on-the-controller) describes |
| Not assigned | It does not run anywhere that you can use | Ask a service owner. When it runs on a T3 Code server, it starts for you once you pair that server with Kiroshi |
| Unavailable | It cannot run for another reason, which the sentence gives | Ask a service owner |
| Not installed | Your settings name a plugin that nobody has installed | Ask a service owner to add it, or choose **Reset to team defaults** on its page |
| Paused | Kiroshi does not answer. Everything else in T3 Code works | Choose **Try again**, or wait |

## Turn a plugin on or off

Open a plugin from the list and use the switch at the top of its page. Your team may already have turned it on for you.

A plugin that is on also needs your permission before it runs. Its page asks for it under **Waiting for you**, with everything the plugin has to be able to do. **Allow** gives it at once, and is yours alone to choose: turning a plugin on or changing its settings never does.

**What it can do** lists what you allowed. **Stop allowing** takes it back and stops the plugin's running work. While a plugin is off, you find **Allow** there too, so you can allow it before you turn it on. A permission marked **Optional** has a button of its own, and the plugin works without it.

**About** names the version, who published it and every place it runs. A place where it does not run says why.

## Change a setting

![The page of the Git identity plugin, with its switch, its settings, the identities it found on your machines and what it can do](assets/settings-plugin.png)

Change a value on the plugin's page and it saves at once. Under each setting, the page says who chose its value: **Your team's choice** or **Changed by you**.

- Choose **Undo my change** under a setting to return it to your team's choice. **Reset to team defaults** returns the whole plugin, its switch included.
- When a value is not allowed, the page keeps it as a draft and marks the setting. Correct it and choose **Save changes**, or choose **Discard draft**.
- When another window saved first, the page loads the latest values and keeps your change as a draft, so nothing is overwritten.

You can change the settings of a plugin that is off, offline or not allowed yet.

## Repair settings that are not in use

Your team's settings or an updated plugin can refuse a value you saved earlier. The page then says **Some of your settings are not in use**, names each plugin and setting, and keeps your last valid settings active. Each marked setting shows the value you saved, and **In use** beside it when another one applies for now. Change or undo each one, then choose **Save changes**. Settings of several plugins save together. When none of your earlier settings were valid, the plugin can be off: repairing a setting leaves it off, so turn it on again to use it.

What your team publishes applies at once, without signing in again. When it conflicts with your own settings, you keep your last valid ones until you repair them.

## Show hidden widgets

**Hide widget** under a plugin's widget hides it on this computer, and the message that follows offers **Undo**. Later, **Hidden widgets** under **Account** in **Settings → Plugins** counts them. Choose **Show all** to bring them back.

## Keep several personal layers

Kiroshi keeps your changes in personal layers. The page changes the last one that already names the plugin. When none does, it uses the layer whose ID is `personal`, whatever its name, and adds that layer with the name Personal if you have none. To add, order or edit layers yourself, use **My layers** under **Advanced** on the Controller's page, `/controller`. When you have more than one, **My layers** under **Account** links to it, and each setting names the layer that changed it.
