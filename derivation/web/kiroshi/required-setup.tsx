// Setting up a plugin that the person's team requires: the question when it is not set up yet, the line
// above the sidebar's footer, and the form that saves the person's details and approves what the plugin
// requires. The plugin settings design (docs/technical-designs/plugin-settings.yml) gives the rules.
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { DialogWindow } from "../../components/DialogWindow";
import { SettingsSection } from "../../components/settings/settingsLayout";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../../components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import { Button } from "../../components/ui/button";
import { isEmptyValue } from "../setting-text.ts";
import { KIROSHI_PLUGINS_PATH, type KiroshiUser, type LiveActivationState } from "./activation.ts";
import { useKiroshiActivationState } from "./activation-react.ts";
import { ASKED_SETUPS_STORAGE_KEY, askedKey, isUnasked, readAskedSetups, rememberAsked } from "./asked-setups.ts";
import { listed, pluginRows, pluginTitle } from "./plugin-status.ts";
import { accountSuggestions, lockedSettingKeys, missingAccess, needsSetup, requiredSettingKeys, shownConflicts, shownValues, type InstalledPlugin, type PluginSettingsState } from "./plugin-settings.ts";
import { ConflictList } from "./settings-fields.tsx";
import { BUSY, Permissions, PluginMark, pluginRoute, pluginSettings, PluginSetting, Problem, useBusy, usePluginSettings } from "./settings-parts.tsx";

/**
 * The settings to repair before anything can be saved, for each plugin, apart from those that the form
 * asks for anyway. They stay until a save succeeds, so that a repaired one still shows what will be saved.
 */
function repairsOf(settings: PluginSettingsState, pluginId: string, asked: readonly string[]) {
  const { conflicts, schemas } = settings.configuration!;
  const pluginIds = new Set([pluginId, ...conflicts.flatMap((conflict) => conflict.pluginId ?? [])]);
  return [...pluginIds].flatMap((id) => {
    const declared = Object.hasOwn(schemas, id) ? schemas[id]!.settings : {};
    const locked = lockedSettingKeys(settings.configuration!, id);
    const shown = shownConflicts(settings, id);
    // Only the other setting of a rule can change when the first one is locked.
    const named = [...conflicts.filter((conflict) => conflict.pluginId === id), ...shown].flatMap(({ setting = "", relatedSetting = "" }) => (locked.includes(setting) ? [setting, relatedSetting] : [setting]));
    const keys = [...new Set(named)].filter((key) => Object.hasOwn(declared, key) && !(id === pluginId && asked.includes(key)));
    const others = shown.filter(({ setting = "" }) => !Object.hasOwn(declared, setting));
    return keys.length + others.length > 0 ? [{ pluginId: id, settings: keys.map((key) => [key, declared[key]!] as const), others }] : [];
  });
}

/** What the form of a plugin asks for, and what it would save now. */
function formOf(settings: PluginSettingsState, pluginId: string, user: KiroshiUser | null) {
  const configuration = settings.configuration!;
  const declared = Object.hasOwn(configuration.schemas, pluginId) ? configuration.schemas[pluginId]!.settings : {};
  const own = Object.keys(declared).filter((key) => declared[key]!.own);
  const required = requiredSettingKeys(configuration, pluginId);
  const fields = [...own.filter((key) => required.includes(key)), ...own.filter((key) => !required.includes(key))];
  const { settings: values } = shownValues(settings, pluginId);
  const suggestions = accountSuggestions(settings, pluginId, fields, user);
  // A switch that nobody touched shows as off, and off is an answer.
  const switches = Object.fromEntries(fields.filter((key) => required.includes(key) && declared[key]!.type === "boolean" && values[key] === undefined).map((key) => [key, false]));
  const shown: Readonly<Record<string, unknown>> = { ...suggestions, ...switches };
  const unanswered = fields.filter((key) => required.includes(key) && !Object.hasOwn(shown, key) && isEmptyValue(values[key]));
  return { declared, required, fields, suggestions, shown, unanswered };
}

const OBSTACLES = {
  overtaken: "Not saved, because your settings changed in another window. The latest ones are here now. Try again.",
  unchecked: "Kiroshi could not check whether anything is still missing. Try again.",
  more: "This is not finished yet. Your team asks for something more now, or does not accept a detail any more. Look at the form again.",
} as const;

/**
 * The form that sets up a required plugin: the settings the team asks for, the person's other own ones,
 * what has to be repaired before a save, and what the plugin will be able to do. It saves in one revision,
 * and approves only when the Controller then says that no setting is missing, and the session is still the one
 * in which the person decided it. `onFinished` is called once the Controller says that the setup is finished. `children` stand beside the form's button.
 */
export function SetupForm({ plugin, activation, settings, onFinished, children }: {
  plugin: InstalledPlugin;
  activation: LiveActivationState;
  settings: PluginSettingsState;
  onFinished?: () => void;
  children?: ReactNode;
}) {
  const { pluginId } = plugin;
  const { user } = activation;
  const configuration = settings.configuration!;
  const controls = pluginSettings();
  const disabled = activation.status === "reconnecting";
  const title = pluginTitle(configuration, pluginId);
  const box = useRef<HTMLDivElement>(null);
  const [busy, run] = useBusy();
  /** The settings that were missing when the person last tried to finish. */
  const [skipped, setSkipped] = useState<readonly string[]>([]);
  const [refusals, setRefusals] = useState(0);
  /** What kept the last try from finishing, when no setting says it. */
  const [obstacle, setObstacle] = useState<keyof typeof OBSTACLES | null>(null);
  const { declared, required, fields, suggestions, unanswered } = formOf(settings, pluginId, user);
  const repairs = repairsOf(settings, pluginId, fields);
  const access = missingAccess(plugin);

  // A refusal marks what is wrong. The person goes on at the first of it.
  useEffect(() => {
    if (refusals === 0) return;
    const row = box.current?.querySelector("[data-kiroshi-conflicts]")?.closest<HTMLElement>("[data-kiroshi-setting]");
    (row?.querySelector<HTMLElement>("[aria-invalid=true]") ?? row)?.focus();
  }, [refusals]);

  const finish = async () => {
    // A half-filled row of two inputs says so itself, and would be left out of the save.
    const incomplete = box.current?.querySelector<HTMLElement>("[aria-invalid=true][aria-describedby$='-error']");
    if (incomplete) return incomplete.focus();
    const same = controls.session();
    const now = formOf(controls.getState(), pluginId, user);
    const refuse = (missing: readonly string[], why: typeof obstacle = null) => {
      setSkipped(missing);
      setObstacle(why);
      setRefusals((count) => count + 1);
    };
    if (now.unanswered.length > 0) return refuse(now.unanswered);
    setObstacle(null);
    const saved = await controls.save(pluginId, now.shown);
    if (!same()) return;
    if (!saved) return refuse([], controls.getState().drafts[pluginId] === undefined ? "overtaken" : null);
    // Only the Controller knows what the owner asks for now, and which saved values that refuses.
    const progress = async () => {
      const loaded = await controls.reload();
      if (!same()) return undefined;
      if (!loaded) {
        refuse([], "unchecked");
        return undefined;
      }
      return controls.getState().plugins.find((entry) => entry.pluginId === pluginId)?.setup;
    };
    let setup = await progress();
    if (setup && setup.missing.settings.length === 0 && access.length > 0) {
      if (!(await controls.setGrants(pluginId, access, true))) return;
      setup = await progress();
    }
    if (setup?.finished) onFinished?.();
    else if (setup) refuse(setup.missing.settings, "more");
  };

  const drafts = [pluginId, ...repairs.map((repair) => repair.pluginId)].flatMap((id) => settings.drafts[id] ?? []);
  const refused = drafts.find(({ message }) => message !== null)?.message;
  const problem =
    (refused && drafts.some(({ conflicts }) => conflicts.length > 0) ? "Not saved. Correct what is marked, then try again." : refused) ??
    (obstacle ? OBSTACLES[obstacle] : settings.grantErrors[pluginId]);
  return (
    <div ref={box}>
      <SettingsSection title={fields.length > 0 ? "Your details" : "Allow it"} description={fields.length > 0 ? "Kiroshi keeps these for you, so they are there on every computer you sign in from." : undefined} data-kiroshi-setup={pluginId}>
        {fields.map((key) => (
          <PluginSetting
            key={key}
            pluginId={pluginId}
            settingKey={key}
            schema={declared[key]!}
            settings={settings}
            user={user}
            suggestion={suggestions[key]}
            disabled={disabled}
            form={{ optional: !required.includes(key), problem: skipped.includes(key) && unanswered.includes(key) ? "Your team needs this." : undefined }}
          />
        ))}
        {repairs.length > 0 ? (
          <div className="space-y-1 px-3 pt-4 pb-3 sm:px-4" data-kiroshi-setup-repairs="">
            <h3 className="text-sm font-medium">Settings to repair</h3>
            <p className="max-w-prose text-pretty text-xs text-muted-foreground">These do not suit your team's settings or an updated plugin, and nothing can be saved until they do. Change each one or undo your change. They are saved together with the rest.</p>
          </div>
        ) : null}
        {repairs.flatMap((repair) => [
          repair.pluginId === pluginId ? null : (
            <h4 key={repair.pluginId} dir="auto" className="px-3 pt-3 text-[13px] font-medium text-muted-foreground sm:px-4">{pluginTitle(configuration, repair.pluginId)}</h4>
          ),
          ...repair.settings.map(([key, schema]) => (
            <PluginSetting key={`${repair.pluginId}/${key}`} pluginId={repair.pluginId} settingKey={key} schema={schema} settings={settings} user={user} suggestion={undefined} disabled={disabled} repair />
          )),
          repair.others.length > 0 ? <div key={`${repair.pluginId}/`} className="px-3 py-3 sm:px-4"><ConflictList conflicts={repair.others} /></div> : null,
        ])}
        <div className="space-y-3 px-3 py-4 sm:px-4">
          {access.length > 0 ? (
            <>
              <h3 dir="auto" className="text-sm font-medium">{`${title} will ${access.length < plugin.access.required.length ? "also " : ""}be able to`}</h3>
              <Permissions pluginId={pluginId} access={access} allowed={() => true} />
            </>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              className={BUSY}
              disabled={disabled}
              aria-disabled={busy || undefined}
              // A field takes what was typed when it loses the focus, and what it then says moves this button. So the
              // focus stays until the press is over.
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                const button = event.currentTarget;
                flushSync(() => button.focus());
                run(finish);
              }}
            >
              {access.length > 0 ? "Allow and finish" : "Finish"}
            </Button>
            {children}
          </div>
          <Problem>{problem}</Problem>
        </div>
      </SettingsSection>
    </div>
  );
}

/** The plugins that the person still has to set up, by title. While the Controller does not answer, nothing can be. */
const waitingSetups = (settings: PluginSettingsState, activation: LiveActivationState) => (activation.status === "signed-in" ? pluginRows(settings, activation).filter(({ plugin }) => needsSetup(plugin)) : []);

/** What a plugin waits for from the person, in one or two sentences. */
function needsOf({ configuration }: PluginSettingsState, { pluginId, setup }: InstalledPlugin): string {
  const { settings, access } = setup!.missing;
  if (settings.length === 0) return "It waits until you allow what it wants to do.";
  const declared = configuration!.schemas[pluginId]?.settings ?? {};
  const details = listed(settings.map((key) => declared[key]?.title ?? key));
  return `It needs ${access.length > 0 ? "your permission and " : ""}these details from you: ${details}. This takes about a minute.`;
}

/** Asks the person to set up a plugin that their team requires, once on this computer and again when the owner requires more. */
export function KiroshiSetupDialog() {
  const activation = useKiroshiActivationState();
  const settings = usePluginSettings();
  const navigate = useNavigate();
  // The list and the pages of the plugins say the same.
  const inPlugins = useLocation({ select: ({ pathname }) => pathname.startsWith(KIROSHI_PLUGINS_PATH) });
  const [asked, setAsked] = useState(readAskedSetups);
  // Another window on this computer can ask the same. What it was answered closes the question here too.
  useEffect(() => {
    const read = ({ key }: StorageEvent) => {
      if (key === ASKED_SETUPS_STORAGE_KEY) setAsked(readAskedSetups());
    };
    window.addEventListener("storage", read);
    return () => window.removeEventListener("storage", read);
  }, []);
  const keyOf = (pluginId: string) => askedKey(activation.config?.origin ?? "", activation.user?.userId ?? "", pluginId);
  const next = inPlugins ? undefined : waitingSetups(settings, activation).find(({ pluginId, plugin }) => !plugin!.setup!.first && isUnasked(asked, keyOf(pluginId), plugin!.setup!));
  // The question keeps its words while it closes.
  const [last, setLast] = useState<{ readonly pluginId: string; readonly title: string; readonly text: string } | null>(null);
  const text = next ? [next.description, needsOf(settings, next.plugin!)].filter(Boolean).join(" ") : "";
  if (next && (last?.pluginId !== next.pluginId || last.title !== next.title || last.text !== text)) setLast({ pluginId: next.pluginId, title: next.title, text });
  const answered = () => {
    if (next) setAsked(rememberAsked(asked, keyOf(next.pluginId), [...requiredSettingKeys(settings.configuration!, next.pluginId), ...next.plugin!.access.required]));
  };
  const setUp = () => {
    answered();
    // The question can be in the window of a thread, and Settings opens in the main one.
    void window.desktopBridge?.revealWindow();
    if (next) void navigate({ to: pluginRoute(next.pluginId) });
  };
  return (
    <DialogWindow key={last?.pluginId} open={next !== undefined} onWindowClosed={answered}>
      <AlertDialog
        open={next !== undefined}
        onOpenChange={(open) => {
          if (!open) answered();
        }}
      >
        {last ? (
          <AlertDialogPopup data-kiroshi-setup-dialog={last.pluginId}>
            <AlertDialogHeader>
              <div className="pb-1 max-sm:self-center">
                <PluginMark title={last.title} large />
              </div>
              <AlertDialogTitle>Your team uses {last.title}</AlertDialogTitle>
              <AlertDialogDescription>{last.text}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>Later</AlertDialogClose>
              <AlertDialogAction onClick={setUp}>Set it up</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogPopup>
        ) : null}
      </AlertDialog>
    </DialogWindow>
  );
}

/** The line above the sidebar's footer while a required plugin is not set up. */
export function SetupLine({ activation }: { activation: LiveActivationState }) {
  const settings = usePluginSettings();
  const navigate = useNavigate();
  const [next] = waitingSetups(settings, activation);
  if (!next) return null;
  return (
    // The stock description colour falls below 4.5:1 on this surface.
    <Alert variant="sidebar" role="status" className="[&_[data-slot=alert-description]]:text-sidebar-foreground" data-kiroshi-sidebar-line="setup">
      <AlertTitle>{`Set up ${next.title}`}</AlertTitle>
      <AlertDescription>Your team requires it.</AlertDescription>
      <AlertAction>
        <Button size="xs" variant="outline" onClick={() => void navigate({ to: pluginRoute(next.pluginId) })}>
          Set it up
        </Button>
      </AlertAction>
    </Alert>
  );
}
