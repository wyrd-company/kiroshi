---
title: Use and configure plugins
product: kiroshi
order: 3
---

# Use and configure plugins

**Settings → Plugins** is where you see every plugin and what it needs from you, turn plugins on and off and change their settings. It appears in T3 Code Desktop whenever a Kiroshi service with sign-in serves the window. Without a service it is absent, and Settings is the stock one.

## Open a plugin beside a conversation

Open the right panel in a thread. Choose the plugin’s surface under **Open a surface**. If you already have a tab open, choose **+** in the tab strip to see the same list. Plugin surfaces follow T3 Code’s own.

![Open a surface lists Bookmarks after Device, with the letter K beside it](assets/panel-surfaces.png)

While the list or menu is open, you can press the letter beside a surface. In this example, **K** opens Bookmarks. Typing in a text field leaves the panel alone.

Each thread remembers its tabs. If you work in two windows on different threads, both sets of tabs return when you reload.

## Sign in

When your team uses an identity provider, Kiroshi asks you to sign in before you see T3 Code. If your session ends while you work, your turn and terminal keep running and your unsent message waits for you.

![Kiroshi's sign-in screen in Desktop with Sign in and Use the standard T3 Code](assets/kiroshi-sign-in.png)

Choose **Sign in**. Your browser opens your identity provider. After you sign in there, the browser asks whether to open T3 Code. Agree, and the window you left is signed in, on the same thread and with your unsent message.

If you sign in with a different account from the last one on this computer, T3 Code asks whether to continue as that person. Choose **That's not me** when it is somebody else's.

You stay signed in for 30 days, or for as long as your service owner chose, also when you close Desktop. After sign-in, [required setup](#when-the-setup-comes-before-everything-else) comes before T3 Code. **Sign out** in **Settings → Plugins** ends the session and removes your plugins from the window.

### When T3 Code does not open

The page in the browser also shows a code of eight characters. Use it when the browser is on another computer, or when nothing happens in T3 Code. On a computer without T3 Code, Safari first says that the address is invalid. Choose **OK**, and the code is on the page.

1. In the window where you started, choose **Signed in, but still waiting here? Enter the code from the browser** under **Finish in your browser**.
2. Type the code from the browser and choose **Sign in**.

Type the code only in a T3 Code window where you started signing in yourself. If somebody asks you for it, close the page: whoever has the code can sign in as you.

| T3 Code says | What to do |
| --- | --- |
| The sign-in took too long, or has ended | Choose **Sign in** again. A sign-in waits for five minutes, and the code works for two |
| The identity provider or the Kiroshi Controller cannot be reached | Try again in a few minutes. To work without Kiroshi, choose **Use the standard T3 Code** |

## Find out what a plugin needs

Choose a row in **Settings → Plugins** to open that plugin. Look for its icon or, for a plugin without one, its initial. A row normally says what the plugin does. When something goes wrong, it says what happened instead. Plugins with settings to repair come first.

![The plugin list with four icons and Quick Prompts turned off](assets/settings-plugins.png)

If you own the service, the plugin’s row shows the available version, for example **Update to 1.3.0**. Open its page and choose **Review update** under **About** to see what changed on the Controller.

| State | Meaning | What to do |
| --- | --- | --- |
| Set up needed | Your team requires the plugin and it needs details from you | See [Set up a plugin that your team requires](#set-up-a-plugin-that-your-team-requires) |
| Connecting | It runs only on a T3 Code server that Kiroshi is being connected to now | Nothing. It takes a moment |
| Not connected | It runs only on a T3 Code server that Kiroshi could not be connected to | See [Plugins that run on your T3 Code servers](#plugins-that-run-on-your-t3-code-servers) |
| Waiting for approval | It runs only on a T3 Code server that a service owner has not approved yet | Ask a service owner. The server is connected by itself after that |
| Not loaded | Kiroshi runs the plugin, and its part in T3 Code did not load, so what it adds to this window is missing | Reload T3 Code. When that does not help, tell a service owner what its page says went wrong |
| Off | You turned it off, or never turned it on | Turn it on on its page |
| Offline | It runs only on servers that cannot be reached | Nothing. It comes back by itself, and its settings still save |
| Not paired yet | It runs only on T3 Code servers that this window does not have. Service owners see this | Nothing here. Kiroshi is connected when you open T3 Code with one of those servers |
| Not assigned | It runs neither in Kiroshi itself nor on a T3 Code server that this window has | Ask a service owner, or open T3 Code with the server it runs on |
| Unavailable | It cannot run for another reason, which the sentence gives | Ask a service owner |
| Not installed | Your settings name a plugin that nobody has installed | Ask a service owner to add it, or choose **Reset to team defaults** on its page |
| Paused | Kiroshi does not answer. Everything else in T3 Code works | Choose **Try again**, or wait |

## Set up a plugin that your team requires

The plugin tells you what it needs. A required plugin that needs nothing opens without a setup step. For an optional plugin, look on its page in **Settings → Plugins**.

1. Fill in the settings the plugin asks for. You find its other settings in **Settings → Plugins** afterwards. Check any name or email suggested from your sign-in.
2. Choose **Continue**. The plugin checks your answers before Kiroshi stores them. If it asks you to correct a setting, your edits stay in place. Look for the message beside the setting or above the form.
3. If the plugin does not answer, choose **Try again**. Anyone who had already finished stays ready. An unsuccessful save leaves the previous settings in place.

![Git Identity asks for a public key next to the SSH public key box. Continue, Not Ben Ortiz? and Use the standard T3 Code are below.](assets/kiroshi-required-setup.png)

In this example, Git Identity asks for the line from the file ending in `.pub`. Keep your private key to yourself. If you sent a real private key, replace it.

Kiroshi keeps your details across computers. The plugin can ask again when your team changes its settings or installs a new version. Only you see the messages about your settings. Service owners see whether you have finished.

**Settings to repair** in the form lists settings of yours that do not suit your team's, also of another plugin. Change each one or choose **Undo my change**. Choose **Continue** to apply all the changes together.

### When the setup comes before everything else

Required setup comes before T3 Code. A screen then covers the window until you have finished. It can come while you work. Turns and terminals keep running underneath. Unsent messages, approvals and questions wait for you.

1. When you are not signed in, choose **Sign in**. Your browser opens your identity provider and brings you back.
2. Fill in the settings and choose **Continue**, as [above](#set-up-a-plugin-that-your-team-requires). With several required plugins, the next one follows.
3. The screen goes away, and you are where you were.

A thread in its own window is covered as well and tells you whether to sign in or finish setup in the main window. It comes back by itself.

| When you cannot finish | What to do |
| --- | --- |
| Kiroshi does not answer, or your plugins could not be loaded | Try again when the Controller is available. If you need to work without Kiroshi, choose **Use the standard T3 Code** in Desktop |
| Your identity provider cannot be reached, or something else is in the way | Choose **Use the standard T3 Code** in Desktop. If the button fails, choose **View → Restore Bundled Frontend** in the menu. T3 Code opens without Kiroshi. To return, choose **View → Use Custom Frontend…** and enter the address of your team's Kiroshi |
| The plugin refuses a setting your team controls | Ask a service owner to correct the setting named on the screen |
| It is somebody else's account | Choose **That's not me** at the account question or **Not** followed by the name on the setup screen. Sign in as yourself |
| You are a service owner and want to change this | Open the plugin’s **People** page in the [Controller](manage-plugins-and-policies.md#require-a-plugin-and-check-who-has-finished) |

## Turn a plugin on or off

Open a plugin from the list and use the switch at the top of its page. Your team may already have turned it on for you. A plugin that your team requires says **Required by your team** there instead.

If a plugin you can switch off finds a problem with your settings, its page tells you what to fix. You can keep working in T3 Code. If the plugin did not answer, choose **Try again**.

**What it uses** lists what the plugin can do. When a service owner adds or updates a plugin, they accept what it declares for everyone who uses it. There is no separate approval. An **Optional** plugin starts off. **On by default** means it starts on and you can turn it off. Only a **Required** plugin stays on for everyone.

**Upgrading from 0.6.1** keeps your switches and settings. A plugin that is on for everyone now works for you even if you never allowed it. If you refused an optional permission and the plugin is on for you, it can now use that permission. Turn the plugin off if you do not want it to run. To work without Kiroshi, choose **Use the standard T3 Code** where Kiroshi asks you to sign in or set something up, or **View → Restore Bundled Frontend** in Desktop. [What else changes](upgrade-and-rollback.md#update-from-061-to-070) has the rest.

**See which thread and model a message goes to and hold it back before sending, without seeing its text** lets a plugin [ask about a message](#when-a-plugin-asks-about-your-message) before it goes.

**Run another plugin (example.votes)** lets a plugin use the one in brackets as you do, with everything that plugin declares, and what it does there counts as done by you. **Run any available plugin** is every plugin you use, also those that you turn on later. What comes this way does not count as done by you, so a service that keeps some actions for people refuses them.

**About** names the version, who published it and every place it runs. A place where it does not run says why.

## Plugins that run on your T3 Code servers

Some plugins work beside a T3 Code server, for example because they read files there. When you turn such a plugin on, T3 Code connects Kiroshi to the server for you, in the background. When your team turned it on for everyone, that happens as soon as you sign in. T3 Code connects only servers that the window has and that a plugin of yours runs on.

**What Kiroshi can do there.** The connection lets Kiroshi read your projects and threads on that server and act in them, as you do when you send a message. Kiroshi uses that only for an enabled plugin that declares access to read or act in a thread. It cannot open files or terminals with it, change the server's settings or decide who has access. A coding agent that gets a message through it still does what the message asks. A plugin's own code runs beside the server with what your service owner allowed when adding it.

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

### Work with a message

Point at a message or tab to its actions. A plugin can add a button beside **Copy message**, for example to save a link from an answer. It can offer a different action on your own messages. Hold the pointer over an icon or focus it to see what it does.

To use a prompt while citing, select some of an answer and choose **Cite selection in composer**. Open the plugin's button beside the comment controls. What you pick goes at the cursor in the comment, leaving any selected words in place. Escape closes the picker. **Save** keeps the comment in your draft.

![The citation comment with a Quick prompts button beside the comment controls](assets/citation-comment.png)

### Find actions for a thread or group

Look beside the panel buttons for actions you use often. Right-click a thread or open the menu on a group heading for actions on that thread or group. You can use another thread's menu while keeping the current thread open.

Below the message box, a plugin can show what the next turn will use, such as your Git identity or the remaining budget. A notice above the box leaves you free to send. Only a [message check](#when-a-plugin-asks-about-your-message) can hold a message.

## Find plugins in the sidebar

![T3 Code's sidebar with an icon for the Releases page at the end of the row at the bottom, and the filter menu open with a section for releases](assets/sidebar-plugins.png)

**Pages.** A plugin's page has an icon in the row at the bottom of the sidebar, after T3 Code's own. Press it to open the page, and again to return to your last thread. When there are more pages than fit, the last icon opens a menu with the rest.

A blue dot can tell you something on a page needs you. Point at its icon to see the title and any words the plugin added. If the page is in the menu, the dot appears on the menu button and beside the page. Hiding the page hides its dot too.

![Blue dots on T3 Code's gift and the Releases rocket beside it](assets/sidebar-dot.png)

**Filter.** A plugin can say something about each thread, such as the release it belongs to. The filter button beside the thread search has a section for it. Untick what you do not want to see. A project filter applies as well. The chip below the search names the filter, and pressing it clears it.

**Group.** Open **Not grouped** in the same menu and choose what to group by. Snoozed and settled threads stay below the groups.

**On each thread.** A thread's row has room for one of these. **Show the release on each thread**, at the end of its section, puts it there in place of another.

## When a plugin asks about your message

![A message that was not sent. Above it, a plugin says that Codex has had its 40 messages of today, and offers to continue with Claude, a few more messages, or to send it and wait](assets/message-check.png)

A plugin that declares **See which thread and model a message goes to and hold it back before sending, without seeing its text** can ask what to do before a message goes. Your message then stays in the message box, and the plugin's choices stand above it. Kiroshi does not give the plugin what you wrote. Like every plugin, it runs in T3 Code's window, so allow only plugins that you trust.

- **Choose** when you like. The message waits, also while you are in another thread.
- **Edit the message, press Escape or close the choices** to go on writing. Nothing is sent.
- **When a turn has begun meanwhile,** your message goes into the queue behind it.
- **A message for the turn in progress** goes at once. The choices beside it are about what comes next.
- **When the plugin does not answer** within two seconds, your message goes.

In a thread that was stopped at a limit, a plugin's choices can stand where T3 Code says **Usage limit reached**.

## Change a setting

![Git Identity is required by the team. Ana can change when to check, while the team sets when to sign.](assets/settings-plugin.png)

Most changes save at once. For a setting only you can set, the plugin may start with your name or email **From your sign-in.** Review or edit those details and choose **Save changes** to keep them.

- **Set by your team** marks a setting your team locked. You see the same words as in the list of choices. Only a service owner can change it.
- **Your team's choice** marks a value you can change. When it says **Changed by you**, choose **Undo my change** to return to the team's choice. **Reset to team defaults** returns the whole plugin, its switch included.
- Some settings take several lines, rows of two entries, or groups of fields. Use **Add an entry** or **Add an item** to extend those lists. Fill in the new item and choose **Save changes** to keep it.
- When a value is refused, the page keeps it as a draft and shows what to correct beside the setting. Correct it and choose **Save changes**, or choose **Discard draft**.
- When another window saved first, the page loads the latest values and keeps your change as a draft, so nothing is overwritten.

You can change the settings of a plugin that is off or offline.

## Repair settings that are not in use

Your team's settings or an updated plugin can refuse a value you saved earlier. The page then says **Some of your settings are not in use**, names each plugin and setting, and keeps your last valid settings active. Each marked setting shows the value you saved, and **In use** beside it when another one applies for now. Change or undo each one, then choose **Save changes**. Settings of several plugins save together. When none of your earlier settings were valid, the plugin can be off: repairing a setting leaves it off, so turn it on again to use it.

What your team publishes applies at once, without signing in again. When it conflicts with your own settings, you keep your last valid ones until you repair them.

## Choose where a plugin shows up

Right-click the thread details card. Under **Plugins**, check or uncheck an item to show or hide it. You can bring it back from the same menu, even when the card shows no plugins. **Reset to default** restores all the items in this menu, including those that start hidden. It leaves your choices for other places alone.

For other places, open **Settings → Plugins** and choose the plugin. Under **Where it shows**, switch each item on or off. **Message box** and **Cite window** are the plugin’s buttons in those places. The thread details switches make the same changes as the menu. A plugin needs to be on and loaded for its switches to appear.

![Where it shows on the Issue Links page with switches for Linked issue and Reviewer](assets/plugin-places.png)

These choices apply across windows signed in to the same account on this computer. Hiding an item leaves the plugin running. Anything you hid before upgrading stays off. Older plugins can still open pages from the sidebar, but the block below the icons is gone.

## Keep several personal layers

Kiroshi keeps your changes in personal layers. The page changes the last one that already names the plugin. When none does, it uses the layer whose ID is `personal`, whatever its name, and adds that layer with the name Personal if you have none. When two layers set the same value, your change reaches the plugin through the last one. Resetting that setting clears it from every personal layer, so the team value applies again. You can see which layer supplied the value beside the setting.
