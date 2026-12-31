# The pictures of the user documentation

Every picture and recording in `docs/user/assets/` comes from the built product, with made-up people and data, and one of these commands takes it again. `DESIGN.md` shows the same files.

## T3 Code

[`capture.mjs`](capture.mjs) plays all scenes in unmodified T3 Code Desktop, in one container that reaches nothing outside. In it run a stock T3 Code server with Claude Code, a Kiroshi Controller, an Agent, and a [made-up model](stage/model.mjs) that plays back fixed steps.

```sh
node scripts/capture-docs/capture.mjs --build <out> --t3 <folder> --claude <file> --plugins <folder>
```

| Option | What it is |
| --- | --- |
| `--build` | The `--out` folder of a finished [`kiroshi-build.mjs build`](../../derivation/README.md#build-it) |
| `--t3` | The folder of the T3 Code server of the same release, with the program `t3` |
| `--claude` | The program of Claude Code, for Linux |
| `--plugins` | The folder `packages` in a checkout of [kiroshi-plugins](https://github.com/wyrd-company/kiroshi-plugins), for Bookmarks, Git Identity and Quick Prompts |
| `--only` | Some scenes, such as `arrive,work`. A scene needs those before it in the list |
| `--keep` | Leaves the container `kiroshi-capture` running, to look at a scene |

It needs Docker, ffmpeg and ImageMagick, and takes about three minutes. [`stage/scenes.mjs`](stage/scenes.mjs) says above each scene which files it writes. The other plugins in the pictures are [made up](plugins/), and **Decisions** is the one that [Write your first plugin](../../docs/user/first-plugin.md) builds, taken from the page.

## The Controller

The [Controller page check](../controller-page-check/README.md) replaces the `controller-*` files with `--docs`.

## Connecting a server

[`connect-server.mjs`](connect-server.mjs) takes no picture of the guides. It connects one server in Desktop and checks that the window stays as it was, for a new release of T3 Code.
