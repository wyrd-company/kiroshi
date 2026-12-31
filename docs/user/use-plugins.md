---
title: Use and configure plugins
product: kiroshi
order: 3
---

# Use and configure plugins

![Settings → Plugins in Desktop, listing five plugins with the state of each: one needs permission, one is off, two are on and one is offline](assets/settings-plugins.png)

**Settings → Plugins** is where you sign in to Kiroshi, see every plugin and what it needs from you, turn plugins on and off, allow what they want to do and change their settings. It appears in T3 Code Desktop whenever a Kiroshi service with sign-in serves the window. Without a service it is absent, and Settings is the stock one.

## Open a plugin beside a conversation

Open the right panel in a thread. Choose the plugin’s surface under **Open a surface**. If you already have a tab open, choose **+** in the tab strip to see the same list. Plugin surfaces follow T3 Code’s own.

![Open a surface lists Bookmarks after Device, with the letter K beside it](assets/panel-surfaces.png)

While the list or menu is open, you can press the letter beside a surface. In this example, **K** opens Bookmarks. Typing in a text field leaves the panel alone.

Each thread remembers its tabs. If you work in two windows on different threads, both sets of tabs return when you reload.

## Sign in

Choose **Sign in**, in the line at the bottom of the sidebar or in **Settings → Plugins**. Your browser opens your identity provider. After you sign in there, the browser asks whether to open T3 Code. Agree, and the window you left is signed in, on the same thread and with your unsent message.

The first time on a computer, and when the account changes, T3 Code asks whether to continue as that person. Choose **That's not me** when it is somebody else's.

You stay signed in for 30 days, or for as long as your service owner chose, also when you close Desktop. Chats, tools and every other setting work without signing in, unless your team put [a setup before everything else](#when-the-setup-comes-before-everything-else). **Sign out** in **Settings → Plugins** ends the session and removes your plugins from the window.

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

The list shows every installed plugin. Those that wait for something from you come first and have a **Set up** or **Review** button, and the others follow by name. The sentence under a name says what is wrong, or what the plugin does when nothing is. A dot beside **Plugins** in the navigation of Settings says that a plugin waits for you.

| State | Meaning | What to do |
| --- | --- | --- |
| Set up needed | Your team requires it, and it lacks details or a permission from you | Choose **Set up**. See [Set up a plugin that your team requires](#set-up-a-plugin-that-your-team-requires) |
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

## Set up a plugin that your team requires

![A question about Git Identity over a thread with an unsent message. Its form already has the name and email, takes an SSH public key, and says that the plugin is set up. The message is still there afterwards](assets/required-plugin.gif)

A service owner can require a plugin for everyone and choose what each person fills in. When you have not done so yet, T3 Code asks, as soon as it opens or in the middle of your work. Your thread, a running turn and an unsent message stay as they are.

1. Choose **Set it up**. The plugin's page opens in **Settings → Plugins**. With **Later**, nothing changes, and the line at the bottom of the sidebar keeps offering **Set it up**.
2. Fill in **Your details**. Your name and email may be there already, **From your sign-in.** Change them when they are not right. A setting marked **(optional)** can stay empty.
3. Read what the plugin will be able to do, and choose **Allow and finish**. Kiroshi saves your details and then gives the plugin these permissions. The page says that the plugin is set up.

![The form that sets up Git Identity, with the name and email from the sign-in, an SSH public key, and an optional list of emails for other owners or hosts](assets/required-plugin.png)

When something is missing or not accepted, the plugin is not allowed anything yet. The form goes to the first setting to correct and says what it needs.

Kiroshi keeps your details for you, not for one computer. On another computer, sign in, and the plugin is already set up. You change your details later on the plugin's page.

T3 Code asks once on each computer, however many windows you have open. It asks again when your team requires something more, and then the form has what you entered before. A plugin that your team requires has no switch. When you choose **Stop allowing** on its page, it stops for you, and T3 Code offers to set it up again.

**Settings to repair** in the form lists settings of yours that do not suit your team's, also of another plugin. Change each one or choose **Undo my change**. **Allow and finish** saves them together with your details.

### When the setup comes before everything else

![A form covers a thread with an unsent message. It takes an SSH public key, and after Allow and finish the thread is there again with the message](assets/setup-first.gif)

A service owner can put a plugin's setup before everything else in T3 Code. A screen then covers the window until you have finished. It can come while you work. Everything beneath goes on: turns and terminals run, unsent messages stay, and an approval, a question or a plugin's choice about a message waits for you.

1. When you are not signed in, choose **Sign in**. Your browser opens your identity provider and brings you back.
2. Fill in **Your details** and choose **Allow and finish**, as [above](#set-up-a-plugin-that-your-team-requires). With several plugins, the next one follows, and the screen says how many are left.
3. The screen goes away, and you are where you were.

A thread in its own window is covered as well and says that the setup is open in the main window. It comes back by itself.

![The screen that sets up Git Identity, with the form, whose account is in use, and Restore Bundled Frontend at its lower edge](assets/setup-first.png)

| When you cannot finish | What to do |
| --- | --- |
| Kiroshi does not answer, or your plugins could not be loaded | Choose **Go on without it**. T3 Code works without your plugins, and the screen comes back when Kiroshi answers. What you typed is still there then, unless Kiroshi was started again: Desktop loads the window anew after that |
| Your identity provider cannot be reached, or something else is in the way | Choose **Restore Bundled Frontend**, in Desktop. T3 Code opens without Kiroshi, on the same thread. To return, choose **View → Use Custom Frontend…** and enter the address of your team's Kiroshi |
| It is somebody else's account | Choose **Sign out**, then sign in as yourself |
| You are a service owner and want to change this | Choose **Change who uses it**. Your browser opens the plugin's **People** page |

## Turn a plugin on or off

Open a plugin from the list and use the switch at the top of its page. Your team may already have turned it on for you. A plugin that your team requires says **Required by your team** there instead.

A plugin that is on also needs your permission before it runs. Its page asks for it under **Waiting for you**, with everything the plugin has to be able to do. **Allow** gives it at once, and is yours alone to choose: turning a plugin on or changing its settings never does.

**What it can do** lists what you allowed. **Stop allowing** takes it back and stops the plugin's running work. While a plugin is off, you find **Allow** there too, so you can allow it before you turn it on. A permission marked **Optional** has a button of its own, and the plugin works without it.

**See when you send a message, and hold it back** lets a plugin [ask about a message](#when-a-plugin-asks-about-your-message) before it goes.

**Run another plugin (example.votes)** lets a plugin use the one in brackets as you do, with everything you allowed that one, and what it does there counts as done by you. **Run any plugin you use** is every plugin you use, also those that you turn on later. What comes this way does not count as done by you, so a service that keeps some actions for people refuses them.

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

## See what a plugin adds to a thread

In thread details, a divider separates each plugin from the rows above it. Press a row with a right arrow to see more underneath. The arrow turns down while the row is open. Press it again to close it. A menu has a down arrow even when closed. Press Escape to close the menu.

![A budget below the workspace and branch rows, closed on the left and open on the right to show when it resets](assets/details-widget.png)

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

![The page of Git Identity, with its switch and Ben's details: a name, a default email, another email for one owner, and an SSH public key](assets/settings-plugin.png)

Most changes save at once. For a setting only you can set, the plugin may start with your name or email **From your sign-in.** Review or edit those details and choose **Save changes** to keep them.

- **Set by your team** marks a setting your team locked. The value appears as text.
- **Your team's choice** marks a value you can change. When it says **Changed by you**, choose **Undo my change** to return to the team's choice. **Reset to team defaults** returns the whole plugin, its switch included.
- Some settings take several lines, rows of two entries, or groups of fields. Use **Add an entry** or **Add an item** to extend those lists. Fill in the new item and choose **Save changes** to keep it.
- When a value is refused, the page keeps it as a draft and shows what to correct beside the setting. Correct it and choose **Save changes**, or choose **Discard draft**.
- When another window saved first, the page loads the latest values and keeps your change as a draft, so nothing is overwritten.

You can change the settings of a plugin that is off, offline or not allowed yet.

## Repair settings that are not in use

Your team's settings or an updated plugin can refuse a value you saved earlier. The page then says **Some of your settings are not in use**, names each plugin and setting, and keeps your last valid settings active. Each marked setting shows the value you saved, and **In use** beside it when another one applies for now. Change or undo each one, then choose **Save changes**. Settings of several plugins save together. When none of your earlier settings were valid, the plugin can be off: repairing a setting leaves it off, so turn it on again to use it.

What your team publishes applies at once, without signing in again. When it conflicts with your own settings, you keep your last valid ones until you repair them.

## Show hidden widgets

**Hide widget** under a plugin's widget hides it on this computer, and the message that follows offers **Undo**. Later, **Hidden widgets** under **Account** in **Settings → Plugins** counts them. Choose **Show all** to bring them back.

## Keep several personal layers

Kiroshi keeps your changes in personal layers. The page changes the last one that already names the plugin. When none does, it uses the layer whose ID is `personal`, whatever its name, and adds that layer with the name Personal if you have none. To add, order or edit layers yourself, use **My layers** under **Advanced** on the Controller's page, `/controller`. When you have more than one, **My layers** under **Account** links to it, and each setting names the layer that changed it.
