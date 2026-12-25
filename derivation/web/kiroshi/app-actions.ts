import type { HostNotification, OpenFileOptions, ProjectRef, StartThreadOptions, StartThreadResult } from "../frontend-extensions/index.ts";

const TITLE_MAX_LENGTH = 200;
const DESCRIPTION_MAX_LENGTH = 1_000;
const NOTIFICATION_TYPES = ["info", "success", "warning", "error"] as const;

function shortened(text: unknown, max: number): string {
  const characters = Array.from(typeof text === "string" ? text.trim() : "");
  return characters.length <= max ? characters.join("") : `${characters.slice(0, max - 1).join("")}…`;
}

/** The text of a stock notification. Plugins pass data, so anything but plain text is refused. */
export function notificationContent(notification: HostNotification) {
  const title = shortened(notification?.title, TITLE_MAX_LENGTH);
  if (title === "") throw new TypeError("A notification needs a title.");
  const type = notification.type ?? "info";
  if (!NOTIFICATION_TYPES.includes(type)) throw new TypeError(`A notification cannot have the type ${String(type)}.`);
  const description = shortened(notification.description, DESCRIPTION_MAX_LENGTH);
  return { type, title, ...(description === "" ? {} : { description }) };
}

/** A path inside the thread's workspace, with forward slashes, and the line to show. */
export function fileLocation(path: string, options: OpenFileOptions): { path: string; line?: number } {
  const segments = typeof path === "string" ? path.replaceAll("\\", "/").split("/").filter((part) => part !== "." && part !== "") : [];
  const relative = segments.join("/");
  // The stock app reads a drive or home prefix as a path outside the workspace, so the test is on what it gets.
  if (relative === "" || /^[\\/]/.test(path) || /^(?:~|[A-Za-z]:)/.test(relative) || segments.includes(".."))
    throw new TypeError("A file path is relative to the workspace and stays inside it.");
  const { line } = options;
  if (line !== undefined && !(Number.isInteger(line) && line >= 1)) throw new TypeError("A line is a whole number from 1.");
  return { path: relative, ...(line === undefined ? {} : { line }) };
}

export interface NewThreads<Draft> {
  hasProject(project: ProjectRef): boolean;
  /** Opens a project's draft. The stock app leaves a draft that holds the user's text as it is. */
  open(project: ProjectRef, prompt: string | undefined): Promise<{ readonly draftId: Draft; readonly threadId: string } | null>;
  draftText(draft: Draft): string;
}

/** The `startThread` host call. It never sends the message. */
export async function startThread<Draft>(threads: NewThreads<Draft>, project: ProjectRef, options?: StartThreadOptions): Promise<StartThreadResult> {
  if (!threads.hasProject(project)) return { ok: false, reason: "unknown-project" };
  const prompt = typeof options?.prompt === "string" && options.prompt.trim() !== "" ? options.prompt : undefined;
  const opened = await threads.open(project, prompt);
  if (!opened) return { ok: false, reason: "failed" };
  return {
    ok: true,
    thread: { environmentId: project.environmentId, threadId: opened.threadId },
    promptUsed: prompt !== undefined && threads.draftText(opened.draftId).includes(prompt),
  };
}
