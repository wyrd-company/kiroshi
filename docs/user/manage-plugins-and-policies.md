---
title: Manage plugins for your team
product: kiroshi
order: 9
---

# Manage plugins for your team

As a service owner, you decide which plugins your team has, who uses them and where they run. You do that on the Controller's page, at `/controller` of its address, such as `http://127.0.0.1:3780/controller`. It signs you in through your identity provider, for 12 hours or for [`session-ttl`](cli-and-configuration.md#configuration-settings) when that is shorter.

To do the same from a program, see [Manage plugins from a program](manage-plugins-api.md).

## Add a plugin

![The list of plugins with their icons, publishers and what each plugin uses](assets/controller-add-list.png)

1. On **Plugins**, choose **Add plugin**. The list has the plugins on npm and those of the [GitHub organizations you added](#list-the-plugins-of-a-github-organization).
2. Choose a plugin, and read **What it uses** and who published it. **Adding a plugin is your agreement to that for everyone,** and nobody is asked again.
3. Under **Who uses it**, choose **Optional** to let each person turn it on, **On by default** to turn it on for everyone who does not turn it off, or **Required** to keep it on for everyone.
4. Keep **Everywhere it can run**, which includes servers that you approve later, or choose single places.
5. Choose **Add** with the plugin's name.

If the plugin gives tools to coding agents, new threads have them at once. Tell people to [choose **Restart agent session** in the command palette](use-plugins.md#use-new-tools-in-a-thread-that-is-already-running) in threads that are already running.

![The checked Issue Links package with Optional selected and the service it can call](assets/controller-add-plugin.png)

![An owner opens the list, reviews Issue Links and adds it with Optional selected](assets/controller-add-plugin.gif)

**Add only plugins whose publisher you trust.** A plugin's code can read everything that the account running Kiroshi can read, on the Controller and on each server where it runs, and its part in T3 Code can do what T3 Code's own window can. **Nothing proves where its code comes from** marks a package that could have been built from anything.

### Add one from a folder or another registry

At the end of the list, choose **Add from a folder or registry**. Enter the full path of a folder on the Controller, or the address of a public registry with the package's name and version, and choose **Review package**. The rest is as above.

### List the plugins of a GitHub organization

![Adding the GitHub organization acme-robotics with a token, then its plugin Robot Logs, until it runs on the Controller and one server](assets/controller-add-organization.gif)

An organization can keep plugins for itself in GitHub's npm registry. GitHub gives them only to someone with a token.

1. On GitHub, create a [classic token](https://github.com/settings/tokens/new?scopes=read:packages&description=Kiroshi) with the scope `read:packages` and nothing else. Its owner has to be able to read the organization's packages. When your organization uses single sign-on, authorize the token for it.
2. Choose **Add plugin**, then **Add GitHub organization**.
3. Enter the organization's name as it is in its address on GitHub, and the token. When Kiroshi is [connected to OpenBao](keep-secrets-in-openbao.md), you can choose **Use one that is in OpenBao already** instead.
4. Choose **Add organization**. The list then shows its plugins before those from npm.

A package without the keyword `kiroshi-plugin` is not listed. Type its full name to find it. Kiroshi sends the token to GitHub only.

![The page saying that GitHub needs another token for acme-robotics, with a button to enter one, above the plugins from npm](assets/controller-organization-token.png)

To replace a token, choose **Token** beside the organization, or **Enter another token** when the page says that GitHub needs one. The cross beside its name removes the organization. Plugins that you installed from it keep working without updates.

## See whether a plugin works

![Issue Links on Overview with the three choices under Who uses it and the list of what it uses](assets/controller-plugin.png)

**Plugins** says for each plugin how many people use it and whether it works. Choose one to see each place where it runs. When something is wrong there, the page says what it is and what helps. Three states wait for you:

| State | What to do |
| --- | --- |
| **One step left** | The plugin needs something on that server that Kiroshi cannot do. [Do it](#do-what-a-plugin-needs-on-a-server) |
| **Waiting for you** | The plugin's code could read something there that no owner has agreed to, such as after a Controller begins to run an Agent too. Choose **Review**, then **Run it** |
| **Cannot run here** | The page names what the server lacks, such as a newer Node.js |

**Change where it runs** has the same choice as adding the plugin. Under **Only where I choose** you can also pick a whole [group of servers](manage-agents.md#3-group-servers-or-remove-one). To stop a plugin and keep it installed, clear every place.

![Issue Links runs on the Controller, the engineering group and build box](assets/controller-places.png)

When a shared rule from an earlier version runs the plugin, it stands below. A change to the rule applies to every plugin in it.

### Do what a plugin needs on a server

![The step that is left for the plugin Commit Identity: choosing Show it beside the server studio, copying the command, running it in a terminal there, and choosing Check again, until nothing is left to do](assets/controller-plugin-step.gif)

1. On the plugin's page, choose **Show it** beside the server.
2. Read the step, choose **Copy command** and run the command yourself on that server. It comes from the plugin's author, and Kiroshi never runs it.
3. Choose **Check again**. When another step is left, the page shows that one next.

![The step that is left on a server, with the command to run there](assets/controller-plugin-step.png)

**Running, not checked** means that the plugin runs and gave no answer that Kiroshi can use. Choose **Check again** to ask once more.

### See who has finished the setup

A required plugin can need something from each person. They [enter it](use-plugins.md#set-up-a-plugin-that-your-team-requires) before they see T3 Code. **People** on the plugin's page shows who has **Finished** and who **Needs setup**. What they enter stays theirs. A plugin made for Kiroshi 0.6 cannot tell, so there you only see who is **Using it**.

![The People tab shows the saved choice and each person's setup status](assets/controller-plugin-people.png)

![An owner adds Commit Identity as Required and opens People to check readiness](assets/controller-plugin-people.gif)

To end the requirement, choose **On by default** or **Optional** and **Save**.

## Set a plugin's values for everyone

![Setting up the plugin Review Desk: opening Settings, entering the address and the credential of its issue tracker, then setting two reviewers for each change that nobody can change](assets/controller-plugin-settings.gif)

On the plugin's page, choose **Settings**:

1. Under **Only for owners**, fill in what the plugin asks of you. Nobody else sees these.
2. Under **For everyone**, set the values that people start with. **Not set** means that there is none.
3. Beside a value, choose whether people can change it. **No, same for all** holds it for everyone.
4. Choose **Save**. It applies to everyone at once.

![The settings of Review Desk: its connections, what only owners set, and the values for everyone, one of which is the same for all](assets/controller-plugin-settings.png)

**Each person's own** names what every person fills in for themselves. The button with an **i** beside a value says where it comes from. These values are plain text: a password or a token belongs in a connection.

When another owner saves while you edit, your changes stay. A setting that you both changed shows both values: choose **Use it** to take theirs, or save again to keep yours.

![The Settings view after another owner saved first, with their value shown below the edited one](assets/controller-plugin-settings-two-owners.png)

### Connect a plugin to a service

A plugin that calls an outside service, such as an issue tracker, shows it under **Connections**.

1. Enter the **Address** of the service. Every machine that runs the plugin has to reach it. `http://localhost:<port>` means the machine that makes the call.
2. When the service needs a credential, choose **Enter it here** and paste it. Only this plugin can use it, and Kiroshi never shows it again.
3. Choose **Save connection**.

Prefer `https://`. With `http://`, whoever controls the name of the service can send the calls and the credential to another machine. Kiroshi follows no redirect, so enter the address that the service answers at.

Above **Address**, the form says when Kiroshi signs the calls. The service then learns who uses the plugin, as [Check who began a call to your service](signed-calls.md) describes.

## Update a plugin

Kiroshi looks for newer versions by itself. Only service owners are told, here and in **Settings → Plugins** of T3 Code.

![The Plugins page with an Update to button on each row that has a newer version](assets/controller-updates.png)

1. On **Plugins**, choose **Update to** with the version.
2. Read **What's new** and **What it uses**. **New** marks what the installed version did not use.
3. Choose **Update to** again. Running calls finish on the old version. **There is no way back to it.**

![The update for Issue Links marks reading the thread as new before the owner installs it](assets/controller-update-plugin.png)

![An owner reviews the changes in Issue Links and installs the update](assets/controller-update-plugin.gif)

If the plugin gives tools to coding agents, tell people to [choose **Restart agent session** in the command palette](use-plugins.md#use-new-tools-in-a-thread-that-is-already-running) in open threads.

When the new version does not fit, the page says so and nothing changes until you decide:

- **It needs a newer Kiroshi.** **Plugins** and the plugin's page do not offer it as an ordinary update; they note that the newer version needs a newer Kiroshi and keep your installed version running. [Update Kiroshi](upgrade-and-rollback.md) first, then update the plugin. On Kiroshi 0.6.1, plugins made for 0.7.0 or later are still offered as an update and then fail with "Its package is damaged, or its code does not start" — update Kiroshi first.
- **A server cannot run it.** Update that server, or choose **Stop on** the server **and update** to leave it out.
- **It does not accept some of your team settings.** Remove or change each one there. They are saved with the update.

![The page for an update that the server build box cannot run, because its Node.js is too old](assets/controller-update-unfit.png)

A plugin from a folder or another registry gets its next version under **Versions → Install from a folder or registry**. A plugin only gets versions from where it came from. To change that, remove it and add it again.

## Remove a plugin

On its page, choose **Versions**, then **Remove**. It stops for everyone at once. When you add it again, choose anew who uses it, what is locked and what stands under **Only for owners**. The other values that you set for everyone, and what people entered and saved, come back.

When a new version is faulty and there is no other yet, turn the plugin off or remove it.

## Copy the team's settings, or go back to earlier ones

From the menu beside **Add plugin**, choose **Export team settings** to save them as a file. It has what owners alone can see, so keep it private. It has no credentials and nothing of single people. **Import team settings** shows what would change before you choose **Change for everyone**.

![Reviewing a change for everyone before importing](assets/controller-team-import.png)

**Activity** has every change that an owner made. Open one and choose **Go back to before this change** to see what restoring would change, also from later edits. Then choose **Restore for everyone**. Installed versions stay as they are.

![Activity shows the old and new values and offers to restore the earlier settings](assets/controller-team-history.png)
