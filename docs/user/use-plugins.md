---
title: Use plugins in T3 Code
product: kiroshi
order: 3
---

# Use plugins in T3 Code

Plugins add things to T3 Code: a row in the thread details, a list in the side panel, a tool for the agents in your thread. Your team's service owner chooses which plugins there are. This page shows how to sign in, where plugins show up and how to change what they do for you.

## Sign in

When your team uses an identity provider, Kiroshi asks you to sign in before you see T3 Code.

![Kiroshi's sign-in screen in Desktop with Sign in and Use the standard T3 Code](assets/kiroshi-sign-in.png)

![Signing in, the setup of Git Identity with a wrong key and then the right one, and T3 Code](assets/setup-first.gif)

Choose **Sign in**. Your browser opens your identity provider, and afterwards asks whether to open T3 Code. Agree, and the window that you left is signed in.

You stay signed in for 30 days, or for as long as your service owner chose. When a session ends while you work, your turn and terminal keep running and your unsent message waits for you. **Sign out** is in **Settings → Plugins**.

If you sign in with another account than last time on this computer, T3 Code asks whether to continue as that person.

### When T3 Code does not open

The page in the browser also shows a code of eight characters, for a browser on another computer or when nothing happens in T3 Code.

1. In T3 Code, under **Finish in your browser**, choose **Signed in, but still waiting here? Enter the code from the browser**.
2. Type the code and choose **Sign in**.

The code works for two minutes, and only in the window where you started. If somebody asks you for it, close the page: whoever has the code can sign in as you.

## Set up a plugin that your team requires

A plugin that your team requires can need something from you, such as your name. It asks before you see T3 Code, and only for what is missing.

![Git Identity asks for a public key next to the SSH public key box. Continue, Not Ben Ortiz? and Use the standard T3 Code are below](assets/kiroshi-required-setup.png)

1. Fill in what it asks for. Check a name or an email that comes from your sign-in.
2. Choose **Continue**. When something is wrong, it says so at the field, and nothing is saved yet.

Then T3 Code opens where you were. When several plugins need something, the next one follows. Kiroshi keeps your details for all your computers. Service owners see whether you have finished, and not what you entered.

This can also come while you work, when your team begins to require a plugin. Turns and terminals keep running underneath. A thread in a window of its own waits until you have finished in the main window.

### When you cannot go on

**Use the standard T3 Code** opens T3 Code without Kiroshi, so you can always work. When the button does nothing, choose **View → Restore Bundled Frontend** in Desktop's menu, which **Alt** shows on Windows and Linux. To come back, choose **View → Use Custom Frontend…** and enter the address of your team's Kiroshi.

When a setting that your team controls is wrong, the screen names it. Ask a service owner to correct it. When the screen greets somebody else, choose **That's not me** or **Not** with the name, and sign in as yourself.

## Find what plugins add

### In a thread

Open the thread details. Each plugin's rows stand below T3 Code's own, with a line between them. An arrow at the end of a row says that a press shows more, or opens a menu.

![A budget below T3 Code's rows and a decision, closed on the left and open on the right to show when it resets](assets/details-widget.png)

A list or a tool opens beside the conversation. Open the right panel and choose it under **Open a surface**, or press the letter beside it. With a tab open already, choose **+** first.

If the tab says it is waiting for the Kiroshi Controller, you can leave it open. Its contents return automatically when the Controller reconnects.

![The list of surfaces has Decisions and Bookmarks after T3 Code's own, with the letter K beside Bookmarks](assets/panel-surfaces.png)

- **Under a message,** point at it to see its actions. A plugin's action shows only where it applies.
- **In the message box and in a comment on a cited text,** a plugin can have a button that helps you write. What you pick goes in at the cursor and is not sent.
- **Below the message box** stands what the next turn uses, such as a budget. A notice above it leaves you free to send.
- **Right-click a thread** or open the menu of a group for a plugin's actions there.

![The comment on a cited text with a Quick prompts button beside its controls](assets/citation-comment.png)

### What agents can do with them

When a plugin gives agents tools, every coding agent in a thread of that server has them, with nothing to set up. Ask in your own words, such as "Bookmark this page for the thread". What an agent does with such a tool belongs to the thread, and everyone in it sees it. When you turn the plugin off for yourself, agents keep the tool.

### Use new tools in a thread that is already running

A running thread keeps the tool list it started with when an owner adds or updates a plugin. If a tool was removed, the agent learns that it is no longer available on this server. To give the thread the new tools, press **Ctrl+K** (**Cmd+K** on macOS), choose **Restart agent session** and send your next message. The conversation stays. A new thread has the tools at once.

### In the sidebar

![T3 Code's sidebar with an icon for the Releases page at the end of the row at the bottom, and the filter menu open with sections for releases and Git identities](assets/sidebar-plugins.png)

A plugin's page has an icon at the bottom of the sidebar, after T3 Code's own. A blue dot on it means that something there needs you. Press the icon again to return to your last thread.

![The icons at the bottom of the sidebar. The last one, the rocket of Releases, has a blue dot](assets/sidebar-dot.png)

A plugin can also know something about each thread, such as its release. The filter button beside the thread search then has a section for it, such as **All releases**: untick what you do not want to see, or group by it under **Not grouped**. **Show the release on each thread** puts it on the row, which has room for one such value.

## When a plugin asks about your message

![A message that was not sent. Above it, a plugin says that the budget has 2% left, and offers to send it with Haiku, to send it with Sonnet, or to go back to the message](assets/message-check.png)

Some plugins look at where a message goes before it leaves, for example because a budget is used up. Your message then stays in the message box, and the choices stand above it. The plugin does not see what you wrote.

Choose when you like. The message waits, also while you are in another thread. To go on writing, edit the message or press Escape. When the plugin does not answer within two seconds, your message goes.

## Choose what shows, and turn plugins off

Everything about your plugins is in **Settings → Plugins**.

![The plugin list with six plugins and Quick Prompts turned off](assets/settings-plugins.png)

The list says when a plugin needs you or does not work, and why. Open a plugin to turn it on or off. One that your team requires stays on.

To hide a single thing that a plugin adds and keep the rest, use **Where it shows** on its page.

![Where it shows on the page of Bookmarks, with switches for the thread details, the side panel and the button under an answer](assets/plugin-places.png)

For the thread details there is a shorter way: right-click the card and untick the item under **Plugins**. These choices apply on this computer.

![The menu of the thread details, with the plugins under T3 Code's own items](assets/details-menu.png)

**What it uses** says what the plugin can read and do. A service owner agreed to it for the whole team when they added the plugin, and nobody is asked again.

## Change a setting

![The page of Git Identity, which the team requires, with the name, the email and the key that Ben entered](assets/settings-plugin.png)

Change a setting on the plugin's page. Most are saved at once. Where you type details, choose **Save changes**.

- **Set by your team** marks a value that only a service owner can change.
- **Changed by you** marks one that you changed. **Undo my change** takes your team's value again, and **Reset to team defaults** does so for the whole plugin.

When your team or an update no longer accepts a value of yours, the page says **Some of your settings are not in use** and marks them. Your last valid ones stay active. Correct or undo each one and choose **Save changes**.

You can change settings while the plugin is off.

## Plugins that run on your T3 Code servers

Some plugins work beside a T3 Code server, because they read files or run programs there. When you use one, T3 Code connects Kiroshi to that server for you, in the background. This lets Kiroshi read your projects and threads there and act in them, as you do when you send a message. It cannot open files or terminals with it, or change the server.

In T3 Code, **Settings → Sharing & access** lists the connection with your name under **Clients**, such as **Kiroshi (Ben Ortiz)**. Choose it and **Revoke** to end it.

### When a server cannot be connected

The plugin's page names the server and says what helps. T3 Code tries again by itself when the server is back. When the connection was ended or failed, turn the plugin off and on to connect again. When your access does not allow it, ask the person who runs the server for a pairing link with **Manage access**, and add the server to T3 Code again.
