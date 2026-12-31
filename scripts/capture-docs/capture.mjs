#!/usr/bin/env node
// Takes the pictures and recordings of T3 Code in the user documentation again, in unmodified T3 Code Desktop:
//
//   node scripts/capture-docs/capture.mjs --build <out> --t3 <folder> --claude <file> --plugins <folder> [--only <scene>,<scene>] [--keep]
//
// writes them to docs/user/assets/. README.md in this folder says where each option comes from and which
// scene takes what. Needs Docker, ffmpeg and ImageMagick.
//
// Everything runs in one container that reaches nothing outside: Desktop, a stock T3 Code server with Claude Code, a
// Kiroshi Controller and an Agent. The people, the project and the model's answers are made up.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../../", import.meta.url));
const here = fileURLToPath(new URL(".", import.meta.url));
const { values } = parseArgs({
  options: {
    build: { type: "string" },
    t3: { type: "string" },
    claude: { type: "string" },
    plugins: { type: "string" },
    only: { type: "string", default: "" },
    keep: { type: "boolean", default: false },
    input: { type: "string", default: join(root, "release-inputs/v0.1.18.json") },
  },
});
for (const name of ["build", "t3", "claude", "plugins"]) if (!values[name]) throw new Error(`--${name} is missing. scripts/capture-docs/README.md says what it is.`);

const NAME = "kiroshi-capture";
const REAL_PLUGINS = ["bookmarks", "git-identity", "quick-prompts"];
const assets = join(root, "docs/user/assets");
const web = join(resolve(values.build), "source/apps/web");
const playwright = dirname(createRequire(createRequire(join(web, "package.json")).resolve("playwright")).resolve("playwright-core/package.json"));
const scratch = mkdtempSync(join(tmpdir(), "kiroshi-capture-"));
const out = join(scratch, "out");
const plugins = join(scratch, "plugins");
const docker = (args, options = {}) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options })?.trim();
const quietly = (args) => spawnSync("docker", args, { stdio: "ignore" });

/** The package that a guide builds, as a reader copies it. */
function fromGuide(page, name) {
  const text = readFileSync(join(root, "docs/user", page), "utf8");
  const block = (start) => new RegExp(`\`\`\`(?:json|js)\\n(${start}[\\s\\S]*?)\`\`\``, "u").exec(text)[1];
  mkdirSync(join(plugins, name));
  writeFileSync(join(plugins, name, "package.json"), block("\\{"));
  for (const file of ["backend.mjs", "frontend.mjs"]) writeFileSync(join(plugins, name, file), block(`// ${file.replace(".", "\\.")}`));
}

/** Makes a GIF of the frames of a recording. They keep the time between them. */
function animate(folder, file) {
  const frames = JSON.parse(readFileSync(join(folder, "frames.json"), "utf8"));
  const end = frames.at(-1).at + 2.5;
  const list = join(folder, "frames.txt");
  writeFileSync(list, [...frames.map(({ file: frame, at }, index) => `file '${frame}'\nduration ${((frames[index + 1]?.at ?? end) - at).toFixed(3)}`), `file '${frames.at(-1).file}'`].join("\n"));
  const filter = "fps=10,scale=1080:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle";
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-filter_complex", filter, file], { stdio: "inherit" });
}

try {
  mkdirSync(out);
  mkdirSync(plugins);
  fromGuide("first-plugin.md", "decisions");
  cpSync(join(here, "plugins"), plugins, { recursive: true });
  const skip = (path) => !/\/(?:node_modules|test)(?:\/|$)/u.test(path);
  for (const name of REAL_PLUGINS) cpSync(realpathSync(join(resolve(values.plugins), name)), join(plugins, name), { recursive: true, filter: skip });

  const { desktop } = JSON.parse(readFileSync(values.input, "utf8"));
  const { name, sha256 } = desktop.assets["linux-x64"];
  const image = `${NAME}:${desktop.version}`;
  docker(["build", "--quiet", "--tag", image, "--build-arg", `DESKTOP_URL=${desktop.release.replace("/tag/", "/download/")}/${name}`, "--build-arg", `DESKTOP_SHA256=${sha256}`, here]);
  quietly(["rm", "--force", NAME]);
  quietly(["network", "rm", NAME]);
  // An internal network has no way out. With no network at all, the window would count itself offline.
  docker(["network", "create", "--internal", NAME]);
  const mounts = { "/kiroshi": root, "/plugins": plugins, "/dist": join(web, "dist"), "/t3": resolve(values.t3), "/claude": resolve(values.claude), "/stage": join(here, "stage"), "/node_modules/playwright-core": playwright };
  docker([
    ...["run", "--detach", "--name", NAME, "--network", NAME, "--memory", "10g", "--memory-swap", "10g", "--pids-limit", "1500", "--shm-size", "1g", "--user", `${process.getuid()}:${process.getgid()}`, "--env", "HOME=/tmp/home", "--workdir", "/tmp"],
    ...Object.entries(mounts).flatMap(([to, from]) => ["--volume", `${from}:${to}:ro`]),
    ...["--volume", `${out}:/out`, image],
  ]);
  execFileSync("docker", ["exec", NAME, "bash", "-c", "until test -f /tmp/ready; do sleep .2; done; (node /stage/model.mjs >/tmp/model.log 2>&1 &); (node --disable-warning=ExperimentalWarning /stage/world.mjs >/tmp/world.log 2>&1 &); for _ in $(seq 200); do test -f /tmp/world.json && exit 0; sleep .3; done; cat /tmp/world.log; exit 1"], { stdio: "inherit" });
  execFileSync("docker", ["exec", NAME, "node", "/stage/scenes.mjs", ...values.only.split(",").filter(Boolean)], { stdio: "inherit" });

  for (const file of readdirSync(out)) {
    if (file.endsWith(".frames")) animate(join(out, file), join(assets, file.replace(".frames", ".gif")));
    else if (!file.includes(".part.")) cpSync(join(out, file), join(assets, file));
  }
  // The budget row closed and open, one beside the other.
  const part = (state) => join(out, `details-widget.part.${state}.png`);
  if (existsSync(part("open"))) execFileSync("magick", [part("closed"), part("open"), "-background", "none", "-gravity", "north", "+append", "-strip", join(assets, "details-widget.png")]);
  console.log(`Wrote ${readdirSync(out).filter((file) => !file.includes(".part.")).join(", ")} to ${assets}`);
} finally {
  if (!values.keep) {
    quietly(["rm", "--force", NAME]);
    quietly(["network", "rm", NAME]);
    rmSync(scratch, { recursive: true, force: true });
  }
}
