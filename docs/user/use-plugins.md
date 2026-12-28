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
| On | The plugin works for you. The sentence names a server where it does not, because the server is offline or not connected, or a widget or thread field that failed in this window | For a failed widget or field, choose **Try again** on the plugin's page. For a server, its page says what helps |
| Connecting | It runs only on a T3 Code server that Kiroshi is being connected to now | Nothing. It takes a moment |
| Not connected | It runs only on a T3 Code server that Kiroshi could not be connected to | See [Plugins that run on your T3 Code servers](#plugins-that-run-on-your-t3-code-servers) |
| Waiting for approval | It runs only on a T3 Code server that a service owner has not approved yet | Ask a service owner. The server is connected by itself after that |
| Not loaded | Kiroshi runs the plugin, and its part in T3 Code did not load, so what it adds to this window is missing | Reload T3 Code. When that does not help, tell a service owner what its page says went wrong |
| Off | You turned it off, or never turned it on | Turn it on on its page |
| Needs permission | It is on, and waits until you allow what it wants to do | Choose **Review**, then **Allow** or **Turn it off** |
| Offline | It runs only on servers that cannot be reached | Nothing. It comes back by itself, and its settings still save |
| Not paired yet | It runs only on T3 Code servers that this window does not have. Service owners see this | Nothing here. Kiroshi is connected when you open T3 Code with one of those servers |
| Not assigned | It runs neither in Kiroshi itself nor on a T3 Code server that this window has | Ask a service owner, or open T3 Code with the server it runs on |
| Unavailable | It cannot run for another reason, which the sentence gives | Ask a service owner |
| Not installed | Your settings name a plugin that nobody has installed | Ask a service owner to add it, or choose **Reset to team defaults** on its page |
| Paused | Kiroshi does not answer. Everything else in T3 Code works | Choose **Try again**, or wait |

## Turn a plugin on or off

Open a plugin from the list and use the switch at the top of its page. Your team may already have turned it on for you.

A plugin that is on also needs your permission before it runs. Its page asks for it under **Waiting for you**, with everything the plugin has to be able to do. **Allow** gives it at once, and is yours alone to choose: turning a plugin on or changing its settings never does.

**What it can do** lists what you allowed. **Stop allowing** takes it back and stops the plugin's running work. While a plugin is off, you find **Allow** there too, so you can allow it before you turn it on. A permission marked **Optional** has a button of its own, and the plugin works without it.

**See when you send a message, and hold it back** lets a plugin [ask about a message](#when-a-plugin-asks-about-your-message) before it goes.

**Run another plugin** lets a plugin use another one as you do, with everything you allowed that one, and what it does there counts as done by you. With a name in brackets, such as **Run another plugin (example.votes)**, it is that plugin alone. Without a name it is every plugin you use, also those that you turn on later.

**About** names the version, who published it and every place it runs. A place where it does not run says why.

## Plugins that run on your T3 Code servers

Some plugins work beside a T3 Code server, for example because they read files there. When you turn such a plugin on, T3 Code connects Kiroshi to the server for you, in the background. When your team turned it on for everyone, that happens as soon as you sign in. T3 Code connects only servers that the window has and that a plugin of yours runs on.

![Turning on Host Monitor and allowing what it wants to do. A moment later it shows in the sidebar how busy the server studio is](assets/plugin-on-your-server.gif)

The recording starts on a thread with a message that is not sent yet. Host Monitor is off in **Settings → Plugins**. After the switch, **About** says **Connecting** for a moment beside the server. After **Allow**, the plugin shows in the sidebar how busy the server is. Nothing asked about the server, and the thread and the message are as they were.

**What Kiroshi can do there.** The connection lets Kiroshi read your projects and threads on that server and act in them, as you do when you send a message. Kiroshi uses that only for a plugin that you allow to read or to act in a thread. It cannot open files or terminals with it, change the server's settings or decide who has access. A coding agent that gets a message through it still does what the message asks. A plugin's own code runs beside the server with what your service owner allowed when adding it.

**Where you see it.** In T3 Code, open **Settings → Sharing & access**. Under **Clients**, Kiroshi stands beside your devices with your name, such as **Kiroshi (Ben Ortiz)**, and the servers it is connected to. Other people who use the same server have a line of their own.

**How to end it.** Choose the line with your name in that list, then **Revoke** beside a server. Your plugins stop there. Kiroshi is not connected to that server again until you turn on a plugin that runs there.

### When a server cannot be connected

The plugin's page says so:

| The page says | What to do |
| --- | --- |
| The connection was ended | You, or somebody at the server, ended it. Turn the plugin off and on again when you want it back |
| Your access does not allow connecting Kiroshi | Your access to that server lacks **Manage access**. Ask the person who runs the server for a pairing link that has it, and add the server to T3 Code again |
| T3 Code or Kiroshi is offline there | Nothing. The server is connected by itself when it is back |
| The server waits for approval | Ask a service owner to approve it on the Controller |
| Kiroshi could not connect | Turn the plugin off and on again to try once more. When that does not help, tell a service owner what the page says went wrong |

T3 Code does not repeat a failed attempt by itself while nothing has changed.

## Find plugins in the sidebar

![T3 Code's sidebar with an icon for the Releases page at the end of the row at the bottom, and the filter menu open with a section for releases](assets/sidebar-plugins.png)

**Pages.** A plugin's page has an icon in the row at the bottom of the sidebar, after T3 Code's own. Press it to open the page, and again to return to your last thread. When there are more pages than fit, the last icon opens a menu with the rest.

**Filter.** A plugin can say something about each thread, such as the release it belongs to. The filter button beside the thread search has a section for it. Untick what you do not want to see. A project filter applies as well. The chip below the search names the filter, and pressing it clears it.

**Group.** Open **Not grouped** in the same menu and choose what to group by. Snoozed and settled threads stay below the groups.

**On each thread.** A thread's row has room for one of these. **Show the release on each thread**, at the end of its section, puts it there in place of another.

## When a plugin asks about your message

![A message that was not sent. Above it, a plugin says that Codex has had its 40 messages of today, and offers to continue with Claude, a few more messages, or to send it and wait](assets/message-check.png)

A plugin that you allowed to **See when you send a message, and hold it back** can ask what to do before a message goes. Your message then stays in the message box, and the plugin's choices stand above it. Kiroshi does not give the plugin what you wrote. Like every plugin, it runs in T3 Code's window, so allow only plugins that you trust.

- **Choose** when you like. The message waits, also while you are in another thread.
- **Edit the message, press Escape or close the choices** to go on writing. Nothing is sent.
- **When a turn has begun meanwhile,** your message goes into the queue behind it.
- **A message for the turn in progress** goes at once. The choices beside it are about what comes next.
- **When the plugin does not answer** within two seconds, your message goes.

In a thread that was stopped at a limit, a plugin's choices can stand where T3 Code says **Usage limit reached**.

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
