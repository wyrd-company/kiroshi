---
version: alpha
name: Kiroshi
description: How plugins look and behave inside T3 Code, and how Kiroshi's own pages look.
colors:
  primary: "#fc036a"
  on-primary: "#010108"
  background: "#010108"
  surface: "#0c0c14"
  line: "#262632"
  text: "#f7f3ef"
  text-muted: "#a8a3ac"
  light-primary: "#d1004f"
  light-on-primary: "#ffffff"
  light-background: "#faf8f6"
  light-surface: "#ffffff"
  light-line: "#e6dfd8"
  light-text: "#121324"
  light-text-muted: "#625c69"
typography:
  title:
    fontFamily: system-ui, sans-serif
    fontSize: 24px
    fontWeight: 600
  heading:
    fontFamily: system-ui, sans-serif
    fontSize: 16px
    fontWeight: 600
  body:
    fontFamily: system-ui, sans-serif
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.5
rounded:
  control: 8px
  panel: 11px
spacing:
  row-gap: 10px
  panel: 18px
components:
  controller-page:
    backgroundColor: "{colors.background}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
  controller-panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.panel}"
    padding: "{spacing.panel}"
  controller-note:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text-muted}"
  main-button:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    rounded: "{rounded.control}"
  controller-page-light:
    backgroundColor: "{colors.light-background}"
    textColor: "{colors.light-text}"
  controller-panel-light:
    backgroundColor: "{colors.light-surface}"
    textColor: "{colors.light-text}"
  controller-note-light:
    backgroundColor: "{colors.light-surface}"
    textColor: "{colors.light-text-muted}"
  main-button-light:
    backgroundColor: "{colors.light-primary}"
    textColor: "{colors.light-on-primary}"
---

# Kiroshi's design

## Overview

Kiroshi has two kinds of surface, and each has a look of its own:

- **Inside T3 Code,** a plugin looks like a part of T3 Code. It uses T3 Code's colours, type, spacing and controls. Kiroshi's brand does not show there, apart from the logo.
- **On the Controller,** Kiroshi's own brand applies. The tokens above are for these pages.

One rule stands above all others: **every element earns its place.** An element stays when the person looking at it would act on it or decide something by it. A plugin shares a small space with T3 Code and with other plugins, and people look at it all day. What is true and useless there costs attention each time.

**A plugin decides what it shows.** Kiroshi gives it the space, ready-made parts and these rules, and does not draw a plugin's content for it. Plugins know what their people need, and a fixed shape for every row would limit what they can say. The parts make the good way the easy way, and a plugin can draw something of its own when the parts do not fit.

The pictures show the built product with made-up people and projects. They are those of the published guides, and [one command](scripts/capture-docs/README.md) takes them again. Authors of plugins read [Show a plugin in T3 Code](docs/user/plugin-interface.md), which has these rules in short. Change both together.

## Colors

**Inside T3 Code,** take every colour from T3 Code's theme, so that a plugin follows dark, light and any theme a person makes.

- Text is T3 Code's text colour, and an icon or a side note its muted one.
- **Colour means something is wrong** or waits for the person. A row at rest has none. A status that is fine has none.
- Never let colour carry a meaning alone. The words say it too.

**On the Controller,** pink marks the page a person is on and the main button, and nothing else. Two pink things in one view compete, and the main action stops standing out. The text on pink is near-black in the dark look, because white on it is too faint to read. The light look has a darker pink with white text.

Semantic colours for working, waiting and failed are apart from the brand. A failure is never pink.

![The Controller's plugins: pink marks the current page and the button that adds a plugin](docs/user/assets/controller-updates.png)

## Typography

Inside T3 Code, inherit its font and sizes. A plugin's row has the weight and size of the rows around it, and a value at its end is smaller and muted.

The Controller uses the system's font, so its pages load no font. A page has one title, and a panel one heading.

## Layout

### Thread details

The card gives a plugin the same edges as T3 Code's rows. A plugin adds no margin of its own.

- **One line at rest.** It says the one thing worth knowing. A press can show more, in place, and [an arrow says so](#rows).
- **A divider sets each plugin apart,** drawn by Kiroshi. People can then tell whose row is whose without a heading.
- **Nothing to say, nothing there.** A plugin that has no content leaves no row, no divider and no gap.

![A budget below T3 Code's own rows, closed on the left and pressed on the right](docs/user/assets/details-widget.png)

### Where something belongs

Choose the place where a person is when they need the thing. Use as few places as do the job: the same fact in three places is two too many.

| Place | Extension point | What belongs there |
| --- | --- | --- |
| Thread details | `thread-details-widget` | What is true of this thread and worth a line all the time |
| Side panel | `right-panel-tab` | A whole list or a tool that a person works in |
| The thread list | `thread-field` | One short value that tells threads apart, for those that have one |
| Sidebar icons | `sidebar-page` | A page that is about no single thread |
| Message box | `composer-button` | Something that helps to write the message |
| Cite window | `cite-button` | The same, for a comment on a cited text |
| Below the message box | `composer-below` | What the next message will run with, such as a budget or an identity |
| Above the message box | `composer-above` | Something about the conversation that cannot wait for a look elsewhere |
| Before a message is sent | `message-check` | A reason to hold this message, and the ways to go on |
| Under a message | `message-action` | An action on that message, shown only when it applies to it |
| Beside the panel buttons | `thread-header` | Quick access to what a person opens many times a day |
| Menus of a thread and a group | `thread-menu`, `group-menu` | An action that is needed now and then |
| Popup of a thread in the sidebar | `thread-hover-widget` | What a person wants to know before opening a thread. It is for reading only |
| Menu of a link | `link-menu` | An action on that link |
| Settings | `settings-section` | What a person sets once |

![T3 Code with a number at each of ten places that a plugin can use](docs/user/assets/plugin-places-map.png)

Two pairs of neighbours are easy to confuse. `composer-above` shows something and never holds a message back. `message-check` can hold one, and shows itself only then. `thread-hover-widget` repeats in one line what the thread details have in full, because a popup that follows the pointer cannot be reached by touch and its content cannot be pressed.

### The popup of a thread

People pass over many threads on the way to one, so the popup never waits for a plugin and never moves under the pointer.

- **Draw at once what is known,** and ask for the rest only when the pointer stays. Show nothing meanwhile: no spinner and no placeholder.
- **For reading only.** Put every button and link into the thread details or the side panel.
- **The ready-made row** has an icon, a muted label and its value at the end. Kiroshi draws one line above all plugins together.

### The menu of a link

T3 Code's own entries come first. A plugin adds an entry only for a link that it can do something with, and decides that without waiting. An entry says what it does, such as **Add bookmark**.

### The side panel

A plugin's surface is a surface like T3 Code's own. It is listed with them under **Open a surface** and in the **+** menu, after T3 Code's, with its icon, and its tab has the icon too. It can ask for a letter as its shortcut. When T3 Code uses the letter, T3 Code keeps it.

![The side panel's list of surfaces, with those of plugins after T3 Code's own](docs/user/assets/panel-surfaces.png)

A surface has the edges of T3 Code's Linked items: 6 px around it, and rows that bring 8 px of their own, as the ready-made row does. Text that is not a row, such as a heading or a form, brings the same 8 px.

A thing with many entries has its whole list in the side panel, and only what somebody pinned in the thread details. The card stays short, and people decide what is worth a line in it.

### Signing in and setting up

Three layers lie on top of each other: signing in, then the setup of each required plugin, then T3 Code. A person reaches a layer only through the one above it. [The decision](docs/decisions/sign-in-and-required-setup-come-first.yml) has the reasons.

- **Each screen asks for one thing** and has one main button. The setup shows only the settings that the plugin says are missing or wrong. All others are in Settings.
- **The only other way on** is T3 Code's own frontend, as a quiet link.
- **What is wrong stands at the field it is about,** in words that say what to do.
- **No reminders.** Nothing about signing in or setting up stays on screen in T3 Code.

![The setup of Git Identity, which says at the field that a private key was pasted](docs/user/assets/kiroshi-required-setup.png)

## Elevation & Depth

Inside T3 Code, menus and popups use the shared parts, so that they stack, close and return the focus as T3 Code's do. On the Controller, a panel is set apart by its surface colour and a thin line, without a shadow.

## Shapes

Inside T3 Code, corners are T3 Code's. On the Controller, controls and panels use the two radii above.

## Motion

Use T3 Code's own transitions. A plugin adds none that a person has to wait for, and respects reduced motion.

## Voice & Content Strategy

- **Say what a person can use,** not how the plugin works. "Identity binds once the thread starts" is about the plugin. The name that the thread will use is about the person's work.
- **No empty states in small places.** "Not started yet", "Unassigned" and "No thread open" are not news. Show nothing. A surface that a person opened may say that it is empty, together with the way to add something.
- **No headings and no plugin names** in the thread details. The icon says whose row it is, and its tooltip has the words.
- **A failure says what failed and offers the way on,** in the same line.
- **Use the words of the interface.** A button says what happens when it is pressed.

## Components

### Rows

A row is an icon, a text and at most one value or one action after it. It has the height, padding and hover of T3 Code's rows. Long text is cut with an ellipsis and has the full text as its tooltip.

When a press does more than one obvious thing, an arrow at the very end of the row says what. T3 Code's rows use two, and a plugin's rows use them the same way:

- **The row expands:** an arrow that points right while the row is closed and turns down when it is open, as on T3 Code's usage limits. The whole row can be pressed, and what it shows stands directly beneath it. Assistive technology hears whether it is open, through `aria-expanded`.
- **The row opens a menu:** an arrow that always points down, as on T3 Code's branch.

A row that opens a link or does nothing has no arrow. A link opens where the person's T3 Code opens links, and its tooltip has the address. A row expands only when there is more to show.

### Actions

- **An action is an icon** with a tooltip and an accessible name. A row of text buttons is louder than the fact it belongs to.
- **It shows only when it applies.** **Use my identity** shows on a thread that has somebody else's identity, and not on one that has yours.
- **No button for settings in a row, and none to refresh anywhere.** Settings are a right click away, and data refreshes itself.

### Forms

A form stands where its result will be, such as in the row that it edits. Ask only for what the plugin cannot find out.

- **A field has its name above it.** An example can stand in the empty field, and never in place of the name. A hint below says what a person has to know before they type, so most fields have none.
- **What is wrong stands below its field** once the person has tried to go on, and goes away as they correct it.
- **One main button.** It says what it does. The way back beside it is quiet. A form is the place for buttons with words, and [a row has icons](#actions).

### Showing and hiding

People turn a plugin's places on and off where they do it for T3 Code's own items: in the menu that a right click on the thread details opens, and on the plugin's page in Settings. Kiroshi adds both, and a plugin does nothing for them. No element carries a control to hide itself, because a person needs that once and would see it every day.

![The menu of the thread details with the items of plugins under T3 Code's own](docs/user/assets/details-menu.png)

![The switches on a plugin's page in Settings](docs/user/assets/plugin-places.png)

### Popups for picking

A popup to pick from has a search field with an icon, the entries, and its rare actions as icons at the edge. An entry shows its title, and its text only while it is pointed at or selected. Who changed an entry and when belongs in Settings, because nobody needs it to pick.

![The popup of Quick Prompts above the message box, with one entry selected and its text below it](docs/user/assets/composer-popup.png)

### Icons

- **A plugin has one icon of its own,** an SVG with its colours. It shows in the lists of plugins and on the setup screen, and the plugin can use it wherever it draws.
- **A button among T3 Code's icons** has a plain SVG in one colour, on a 24 by 24 grid with lines 2 wide. A coloured picture there would stand out from its neighbours for no reason.
- **A dot earns its place when the person can do something on the page.** Clear it as soon as they have done it. Use the same blue dot as T3 Code's gift. A few words such as “2 budgets need you” can explain it in the tooltip. Leave counts and colours off the icon itself.
- **Two plugins need two icons.** Do not reuse a sign that means something else in T3 Code or in a plugin that people often have beside yours.

### What a plugin uses

The list of plugins to add, and the page that adds one, say in plain words what the plugin uses. Adding it is the consent, so this is the one place where the words have to be complete. No screen in T3 Code asks a person to allow anything. [The decision](docs/decisions/adding-a-plugin-is-the-consent.yml) has the reasons.

![The Controller's list of plugins to add, each with its icon and what it uses](docs/user/assets/controller-add-list.png)

### The Controller's frame

The logo and the pages stand at the top. The footer has **Raise an issue**, which opens an issue with the version filled in, and the version. Each setting stands with the thing it is about, and there is no page for whatever is left over.

## Do's and Don'ts

Before you hand over a change to what people see, look at it in dark and light, next to T3 Code's own rows, with nothing to show, with a long name and with a failure. Then ask of each element: what would the reader do differently without it? When the answer is nothing, take it out.

- **Do** show the thing itself: the name, the budget, the link.
- **Do** put what is about a thread in front of everyone in it. [Who things belong to](AGENTS.md#who-things-belong-to) says what is personal.
- **Do** use the ready-made parts first.
- **Do** attach pictures of each state to the pull request.
- **Don't** explain the plugin in the place where it works.
- **Don't** show a state only to prove that the plugin runs.
- **Don't** add a border, a card or a background inside T3 Code's card.
- **Don't** add a margin to line up. When it does not line up, the place is at fault, so fix it there.
