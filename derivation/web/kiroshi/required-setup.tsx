// The Controller checks the person's settings, including drafts that fail a local pattern.
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { Button } from "../../components/ui/button";
import type { LiveActivationState } from "./activation.ts";
import { pluginTitle } from "./plugin-status.ts";
import { accountSuggestions, lockedSettingKeys, problemsFor, savedSettings, shownConflicts, type InstalledPlugin, type PluginSettingsState, type SetupStatus } from "./plugin-settings.ts";
import { ConflictList } from "./settings-fields.tsx";
import { BUSY, pluginSettings, PluginSetting, Problem, useBusy } from "./settings-parts.tsx";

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

function hasValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (value === null || value === undefined) return false;
  return typeof value !== "object" || Object.keys(value).length > 0;
}

/**
 * The settings that the plugin names, or all of them when what it says names none, so that the person can still
 * change what it is about. Undefined while the plugin has not said what is missing, as between a save and
 * its next answer.
 */
function settingsNamedBy(answer: SetupStatus | undefined, declared: readonly string[]): readonly string[] | undefined {
  if (!answer || answer.ready || answer.unavailable || answer.problem === undefined) return undefined;
  const { fields } = problemsFor(answer, []);
  const named = declared.filter((key) => Object.hasOwn(fields, key));
  return named.length > 0 ? named : declared;
}

export function SetupForm({ plugin, activation, settings, everySetting = false, onFinished, children }: {
  plugin: InstalledPlugin;
  activation: LiveActivationState;
  settings: PluginSettingsState;
  /** Shows all settings, as a plugin's page does, and not only those that the plugin asks for. */
  everySetting?: boolean;
  onFinished?: () => void;
  children?: ReactNode;
}) {
  const { pluginId } = plugin;
  const { user } = activation;
  const configuration = settings.configuration!;
  const controls = pluginSettings();
  const disabled = activation.status === "reconnecting";
  const box = useRef<HTMLDivElement>(null);
  const [busy, run] = useBusy();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string>();
  // A suggestion that the person cleared stays away after a save, which has nothing to keep of it.
  const [cleared, setCleared] = useState<readonly string[]>([]);
  const declared = configuration.schemas[pluginId]?.settings ?? {};
  const locked = lockedSettingKeys(configuration, pluginId);
  const draft = settings.drafts[pluginId];
  // What the plugin asked for stays while the person is here, also once it is right. A later answer adds to it.
  const [asked, setAsked] = useState<readonly string[]>();
  const named = [plugin.setup, draft?.setup].flatMap((status) => settingsNamedBy(status, Object.keys(declared)) ?? []);
  const added = named.filter((key) => !asked?.includes(key));
  if (added.length > 0) setAsked([...(asked ?? []), ...added]);
  const wanted = everySetting || !asked ? Object.keys(declared) : asked;
  // Continue saves every edit, so one that was made in Settings is shown as well, here or among the repairs.
  const repaired = repairsOf(settings, pluginId, wanted).find((repair) => repair.pluginId === pluginId)?.settings.map(([key]) => key) ?? [];
  const edited = [...Object.keys(draft?.edit.settings ?? {}), ...(draft?.edit.resets ?? [])].filter((key) => !repaired.includes(key));
  const fields = Object.keys(declared).filter((key) => !locked.includes(key) && (wanted.includes(key) || edited.includes(key)));
  const suggestible = fields.filter((key) => !cleared.includes(key));
  const suggestions = accountSuggestions(settings, pluginId, suggestible, user);
  const repairs = repairsOf(settings, pluginId, fields);
  const answer = draft?.setup ?? plugin.setup;
  // What the plugin said of the saved settings as a whole does not come back over a correction.
  const correcting = draft !== undefined && !draft.setup;
  const unavailable = !correcting && answer?.unavailable;
  const changed = [...Object.keys(suggestions), ...Object.keys(draft?.edit.settings ?? {}), ...(draft?.edit.resets ?? [])];
  // A saved refusal can explain a value already there, but empty inputs wait for Continue.
  const saved = savedSettings(configuration, pluginId).settings;
  const empty = attempt || draft?.setup ? [] : fields.filter((key) => !hasValue(saved[key]));
  const problems = problemsFor(answer, draft?.setup ? [] : [...changed, ...empty]);
  const general = correcting || (fields.length && empty.length === fields.length) ? undefined : problems.message;
  const other = Object.entries(problems.fields).filter(([key]) => !fields.includes(key)).map(([key, message]) => {
    const title = declared[key]?.title ?? key;
    return locked.includes(key) ? `Your team sets ${title}. Ask a service owner to correct it. ${message}` : `${title}: ${message}`;
  });
  const refused = [pluginId, ...repairs.map((repair) => repair.pluginId)].flatMap((id) => settings.drafts[id] ?? []);
  const failure = refused.some(({ setup }) => setup) ? undefined : refused.find(({ message }) => message)?.message;
  const repairProblems = new Map(repairs.map((repair) => [repair.pluginId, problemsFor(settings.drafts[repair.pluginId]?.setup, [])]));
  const repairMessage = repairs.map(({ pluginId: id }) => settings.drafts[id]?.setup?.unavailable ? "The plugin did not answer. Try again." : repairProblems.get(id)?.message).find(Boolean);
  const message = error ?? failure ?? repairMessage ?? (unavailable ? "The plugin did not answer. Try again." : general ?? (other.join(" ") || undefined));

  useLayoutEffect(() => {
    if (!attempt) return;
    const row = box.current?.querySelector("[data-kiroshi-conflicts]")?.closest<HTMLElement>("[data-kiroshi-setting]");
    (row?.querySelector<HTMLElement>("[aria-invalid=true]") ?? row ?? box.current?.querySelector<HTMLElement>("[data-kiroshi-problem]"))?.focus();
  }, [attempt]);

  const finish = async () => {
    // An incomplete pair of inputs cannot be represented in the draft.
    const incomplete = box.current?.querySelector<HTMLElement>("[aria-invalid=true][aria-describedby$='-error']");
    if (incomplete) return incomplete.focus();
    const same = controls.session();
    setError(undefined);
    const now = controls.getState();
    const additions = accountSuggestions(now, pluginId, suggestible, user);
    const resets = now.drafts[pluginId]?.edit.resets ?? [];
    if (now.drafts[pluginId] || (!unavailable && Object.keys(additions).length) || repairs.some(({ pluginId: id }) => now.drafts[id])) {
      if (!(await controls.save(pluginId, additions))) {
        if (!same()) return;
        if (!controls.getState().drafts[pluginId]) setError("Your settings changed in another window. Check the latest values and try again.");
        setAttempt((n) => n + 1);
        return;
      }
      setCleared((keys) => [...keys, ...resets]);
    } else {
      // Saving unchanged settings does not ask the plugin again.
      const reason = await controls.retrySetup(pluginId);
      if (!same()) return;
      if (reason) {
        setError(reason);
        setAttempt((n) => n + 1);
        return;
      }
    }
    if (!same()) return;
    // A plugin can change or stop being required during the request. Only the latest catalogue can release the window.
    const loaded = await controls.reload();
    if (!same() || !loaded) return;
    if (controls.getState().plugins.find((entry) => entry.pluginId === pluginId)?.setup?.ready) onFinished?.();
    else setAttempt((n) => n + 1);
  };

  return (
    <div ref={box} data-kiroshi-setup={pluginId} className="grid min-w-0 gap-[17px]">
      {message ? <div tabIndex={-1} className="outline-none" data-kiroshi-problem=""><Problem>{message}</Problem></div> : null}
      {fields.map((key) => (
        <PluginSetting
          key={key}
          pluginId={pluginId}
          settingKey={key}
          schema={declared[key]!}
          settings={settings}
          user={user}
          suggestion={suggestions[key]}
          disabled={disabled || busy}
          form={{ problem: problems.fields[key] }}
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
          <PluginSetting key={`${repair.pluginId}/${key}`} pluginId={repair.pluginId} settingKey={key} schema={schema} settings={settings} user={user} suggestion={undefined} disabled={disabled || busy} repair repairProblem={repairProblems.get(repair.pluginId)?.fields[key]} />
        )),
        repair.others.length > 0 ? <div key={`${repair.pluginId}/`} className="px-3 py-3 sm:px-4"><ConflictList conflicts={repair.others} /></div> : null,
      ])}
      <div className="sticky bottom-0 mt-1 flex flex-wrap items-center gap-1.5 bg-background">
        <Button
          size="lg"
          className={BUSY}
          disabled={disabled}
          aria-disabled={busy || undefined}
          // Commit the active control on blur before reading the draft, without moving this button under the pointer.
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            const button = event.currentTarget;
            flushSync(() => button.focus());
            run(finish);
          }}
        >
          {busy ? "Checking…" : unavailable || error || fields.length === 0 ? "Try again" : "Continue"}
        </Button>
        {children}
      </div>
    </div>
  );
}
