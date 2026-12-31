import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Give CLI subprocesses a test-owned config and keep the parent's Kiroshi settings out.
export function isolatedCliEnv(scratch) {
  const config = join(scratch, "empty-config.yml");
  writeFileSync(config, "{}\n");
  return { PATH: process.env.PATH, KIROSHI_CONFIG: config, XDG_STATE_HOME: join(scratch, "xdg-state") };
}
