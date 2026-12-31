// One native settings row for each setting a plugin's schema declares.
import { LockIcon, PlusIcon, XIcon } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { Button, InlineButton } from "../../components/ui/button";
import { DraftInput } from "../../components/ui/draft-input";
import { Input } from "../../components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import { Textarea } from "../../components/ui/textarea";
import { useCommitOnBlur } from "../../hooks/useCommitOnBlur";
import { cn } from "../../lib/utils";
import { choiceLabel } from "../choice-label.js";
import { FORMAT_RULES, wholeValue } from "../setting-text.ts";
import type { Conflict, LayerSource, SettingItemSchema, SettingSchema } from "./plugin-settings.ts";

interface FieldProps {
  readonly label: string;
  readonly schema: SettingSchema;
  /** Undefined when no layer sets the value. */
  readonly value: unknown;
  readonly disabled: boolean;
  readonly invalid: boolean;
  readonly describedBy?: string | undefined;
  readonly conflicts?: readonly Conflict[];
  readonly formSuggestion?: string | undefined;
  readonly onClear?: (() => void) | undefined;
  readonly onChange: (value: unknown, stage?: boolean) => void;
}

const show = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));
export const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Who chose a value. The layer's name helps only people who keep several. */
function sourceLabel(source: LayerSource, severalLayers: boolean): string {
  if (source.layerKind === "base") return "Your team's choice";
  return severalLayers ? `Changed by you in “${source.layerName}”` : "Changed by you";
}

/** Parses what a person typed as the schema's scalar type, or says what it must be. */
export function parseScalar(type: SettingItemSchema["type"], text: string): { readonly value: unknown } | { readonly error: string } {
  if (type === "string") return { value: text };
  const value = Number(text);
  if (text.trim() === "" || !Number.isFinite(value) || (type === "integer" && !Number.isInteger(value))) {
    return { error: type === "integer" ? "Enter a whole number." : "Enter a number." };
  }
  return { value };
}

function limits(schema: SettingSchema): string | null {
  const range = (min: number | undefined, max: number | undefined, unit: string): string | null => {
    if (min !== undefined && max !== undefined) return `${min} to ${max}${unit}.`;
    if (min !== undefined) return `At least ${min}${unit}.`;
    return max === undefined ? null : `At most ${max}${unit}.`;
  };
  return range(schema.minimum, schema.maximum, "") ?? range(schema.minLength === 1 ? undefined : schema.minLength, schema.maxLength, " characters") ?? range(schema.minItems, schema.maxItems, " items");
}

function SwitchField({ describedBy, label, value, disabled, invalid, onChange }: FieldProps) {
  return <Switch aria-describedby={describedBy} aria-label={label} aria-invalid={invalid || undefined} disabled={disabled} checked={value === true} onCheckedChange={(checked) => onChange(checked)} />;
}

function ScalarField({ describedBy, label, schema, value, disabled, invalid, onChange }: FieldProps) {
  // The input returns to the saved value after a mistake, so the message quotes what was typed. It
  // belongs to that value and goes once another one shows.
  const [mistake, setMistake] = useState<{ readonly message: string; readonly value: unknown } | null>(null);
  const error = mistake !== null && same(mistake.value, value) ? mistake.message : null;
  return (
    <div className={cn("flex w-full flex-col gap-1", schema.type === "string" ? "@min-[32rem]/settings-row:w-72" : "@min-[32rem]/settings-row:w-40")}>
      <DraftInput
        aria-describedby={describedBy}
        size={describedBy ? "lg" : "sm"}
        aria-label={label}
        aria-invalid={invalid || error !== null || undefined}
        inputMode={schema.type === "string" ? "text" : "decimal"}
        disabled={disabled}
        value={value === undefined ? "" : show(value)}
        onCommit={(text) => {
          const parsed = parseScalar(schema.type, text);
          setMistake("error" in parsed ? { message: `“${text}” was not saved. ${parsed.error}`, value } : null);
          if ("value" in parsed) onChange(parsed.value);
        }}
      />
      {error ? <p role="alert" className="text-xs text-destructive-foreground">{error}</p> : null}
    </div>
  );
}

/** Values that need a correction stay in the form's draft and get the Controller's preview message. */
function refusesText(schema: SettingSchema, value: string): boolean {
  const format = schema.format && FORMAT_RULES[schema.format];
  if (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity)) return true;
  if (format && !format.pattern.test(value)) return true;
  return schema.pattern !== undefined && !wholeValue(schema.pattern).test(value);
}

function SignInSource({ value, suggestion }: { readonly value: unknown; readonly suggestion: string | undefined }) {
  return suggestion !== undefined && value === suggestion
    ? <p className="text-xs text-muted-foreground" data-kiroshi-setting-source="">From your sign-in.</p>
    : null;
}

function TextField({ describedBy, label, schema, value, disabled, invalid, onChange, onClear, formSuggestion }: FieldProps) {
  const saved = value === undefined ? "" : show(value);
  const [draft, setDraft] = useState<string | null>(null);
  const commit = (text: string) => {
    const next = text.trim();
    if (next === saved) return;
    const refused = refusesText(schema, next);
    if (next === "" && onClear && (refused || schema.suggest)) onClear();
    else onChange(next, refused);
  };
  const common = {
    size: describedBy ? "lg" as const : "sm" as const,
    "aria-describedby": describedBy,
    "aria-label": label,
    "aria-invalid": invalid || undefined,
    disabled,
    spellCheck: false,
  };
  const input = useCommitOnBlur(saved, commit);
  if (schema.format === "multiline") {
    return (
      <>
        <Textarea
          {...common}
          className={describedBy ? "font-mono text-[13px] leading-5 sm:text-[13px]" : undefined}
          rows={3}
          value={draft ?? saved}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => {
            if (draft !== null) commit(draft);
            setDraft(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && draft !== null) {
              event.stopPropagation();
              setDraft(null);
            }
          }}
        />
        <SignInSource value={draft ?? saved} suggestion={formSuggestion} />
      </>
    );
  }
  return (
    <>
      <Input
        {...common}
        {...input}
        className="w-full @min-[32rem]/settings-row:w-72"
        inputMode={schema.format === "email" ? "email" : schema.format === "uri" ? "url" : "text"}
      />
      <SignInSource value={input.value} suggestion={formSuggestion} />
    </>
  );
}

function ChoiceField({ describedBy, label, schema, value, disabled, invalid, onChange }: FieldProps) {
  const choices = schema.enum ?? [];
  const selected = choices.findIndex((choice) => same(choice, value));
  return (
    <Select value={selected === -1 ? null : String(selected)} disabled={disabled} onValueChange={(next) => next !== null && onChange(choices[Number(next)])}>
      <SelectTrigger size="sm" aria-describedby={describedBy} aria-label={label} aria-invalid={invalid || undefined}>
        <SelectValue>{choiceLabel(value, choices)}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {choices.map((choice, index) => (
          <SelectItem key={show(choice)} value={String(index)}>
            {choiceLabel(choice, choices)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** Adds one of a list's known values. The same one can be added again: a list keeps its order and repeats. */
function ItemPicker({ label, choices, disabled, invalid, onAdd }: Pick<FieldProps, "label" | "disabled" | "invalid"> & { readonly choices: readonly unknown[]; readonly onAdd: (item: unknown) => void }) {
  return (
    <Select value={null} disabled={disabled} onValueChange={(next: string | null) => next !== null && onAdd(choices[Number(next)])}>
      <SelectTrigger size="sm" className="max-w-sm" aria-label={`Add to ${label}`} aria-invalid={invalid || undefined}>
        <SelectValue>Add an item</SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        {choices.map((choice, index) => (
          <SelectItem key={show(choice)} value={String(index)}>
            {choiceLabel(choice, choices)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

interface CollectionRow<Value> {
  readonly id: number;
  readonly value: Value;
}

/** Keep local input state with its row through edits and through a fresh Controller response. */
function useCollectionRows<Value>(source: unknown, values: readonly Value[], identify: (value: Value) => string) {
  const [tracked, setTracked] = useState(() => ({
    source,
    rows: values.map((value, id): CollectionRow<Value> => ({ id, value })),
    nextId: values.length,
  }));
  let rows = tracked.rows;
  if (source !== tracked.source) {
    const byValue = new Map<string, CollectionRow<Value>[]>();
    // Match repeated items in their original order. A changed external value gets a fresh row.
    for (const row of rows.toReversed()) {
      const key = identify(row.value);
      const matches = byValue.get(key);
      if (matches) matches.push(row);
      else byValue.set(key, [row]);
    }
    let nextId = tracked.nextId;
    rows = [];
    for (const value of values) {
      const previous = byValue.get(identify(value))?.pop();
      rows.push({ id: previous?.id ?? nextId++, value });
    }
    setTracked({ source, rows, nextId });
  }

  return {
    rows,
    allocate() {
      setTracked((current) => ({ ...current, nextId: current.nextId + 1 }));
      return tracked.nextId;
    },
    track(source: unknown, rows: CollectionRow<Value>[]) {
      setTracked((current) => ({ ...current, source, rows }));
    },
  };
}

/** A list in its own order: known values, and On and Off, come from a picker, others are typed. */
function ListField({ label, schema, value, disabled, invalid, onChange }: FieldProps) {
  const { type, enum: declared } = schema.items!;
  const choices = declared ?? (type === "boolean" ? [true, false] : undefined);
  const { rows, allocate, track } = useCollectionRows<unknown>(value, Array.isArray(value) ? value : [], JSON.stringify);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const change = (next: CollectionRow<unknown>[]) => {
    const values = next.map((row) => row.value);
    track(values, next);
    onChange(values);
  };
  const addItem = (value: unknown) => change([...rows, { id: allocate(), value }]);
  const add = () => {
    const parsed = parseScalar(type, text);
    if ("error" in parsed || text === "") return setError("error" in parsed ? parsed.error : "Enter a value to add.");
    setError(null);
    setText("");
    addItem(parsed.value);
  };
  return (
    <div className="space-y-2 pb-2">
      {rows.length > 0 ? (
        <ul aria-label={label} className="flex flex-wrap gap-1.5">
          {rows.map(({ id, value: item }) => (
            <li key={id} className="flex items-center gap-1 rounded-md border bg-muted/40 ps-2 text-xs">
              <span className="max-w-64 truncate">{choiceLabel(item, choices)}</span>
              <Button size="icon-micro" variant="ghost-muted" disabled={disabled} aria-label={`Remove ${choiceLabel(item, choices)}`} onClick={() => change(rows.filter((row) => row.id !== id))}>
                <XIcon className="size-3" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {choices ? (
        <ItemPicker label={label} choices={choices} disabled={disabled} invalid={invalid} onAdd={addItem} />
      ) : (
        <form
          className="flex max-w-sm gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            add();
          }}
        >
          <Input size="sm" aria-label={`Add to ${label}`} aria-invalid={invalid || error !== null || undefined} placeholder="Add an item" disabled={disabled} value={text} onChange={(event) => setText(event.target.value)} />
          <Button type="submit" size="sm" variant="outline" disabled={disabled}>
            <PlusIcon /> Add
          </Button>
        </form>
      )}
      {error ? <p role="alert" className="text-xs text-destructive-foreground">{error}</p> : null}
    </div>
  );
}

function JsonField({ label, schema, value, disabled, invalid, onChange }: FieldProps) {
  const saved = value === undefined ? "" : JSON.stringify(value, null, 2);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const commit = () => {
    if (text === null || text === saved) return setText(null);
    try {
      const parsed: unknown = JSON.parse(text);
      if (schema.type === "array" ? !Array.isArray(parsed) : typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return setError(schema.type === "array" ? "Enter a JSON array." : "Enter a JSON object.");
      }
      setError(null);
      setText(null);
      onChange(parsed);
    } catch {
      setError("This is not valid JSON.");
    }
  };
  return (
    <div className="space-y-1 pb-2">
      <Textarea size="sm" rows={3} className="font-mono" spellCheck={false} aria-label={label} aria-invalid={invalid || error !== null || undefined} disabled={disabled} value={text ?? saved} onChange={(event) => setText(event.target.value)} onBlur={commit} />
      {error ? <p role="alert" className="text-xs text-destructive-foreground">{error}</p> : null}
    </div>
  );
}

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function EntryRow({ names, entry, label, disabled, invalid, rename, remove }: {
  readonly names: NonNullable<SettingSchema["entries"]>;
  readonly entry: readonly [string, unknown] | undefined;
  readonly label: string;
  readonly disabled: boolean;
  readonly invalid: boolean;
  readonly rename: (key: string, value: string) => boolean;
  readonly remove: () => void;
}) {
  const keyId = useId();
  const valueId = useId();
  const keyInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (entry === undefined) keyInput.current?.focus();
  }, [entry]);
  const [draft, setDraft] = useState<readonly [string, string] | null>(null);
  const [problem, setProblem] = useState<{ input: "key" | "value"; message: string } | null>(null);
  const key = draft?.[0] ?? entry?.[0] ?? "";
  const text = draft?.[1] ?? (entry === undefined ? "" : show(entry[1]));
  const set = (next: readonly [string, string]) => {
    setDraft(next);
    setProblem(null);
  };
  const commit = () => {
    if (draft === null) return;
    const name = draft[0] === entry?.[0] ? draft[0] : draft[0].trim();
    const value = draft[1] === entry?.[1] ? draft[1] : draft[1].trim();
    if (name === "") {
      if (entry !== undefined || value !== "") setProblem({ input: "key", message: `Enter a value for “${names.key.title}”.` });
    } else if (entry === undefined && value === "") {
      setProblem({ input: "value", message: `Enter a value for “${names.value.title}”.` });
    } else if (rename(name, value)) {
      setDraft(null);
      setProblem(null);
    } else {
      setProblem({ input: "key", message: "Use a different name. This one is already in the list." });
    }
  };
  const valueProps = {
    id: valueId, value: text, disabled, size: "sm" as const, spellCheck: false,
    "aria-invalid": invalid || problem?.input === "value" || undefined,
    "aria-describedby": problem?.input === "value" ? `${valueId}-error` : undefined,
  };
  return (
    <div
      className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-2 @min-[25rem]/settings-row:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) commit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
          event.preventDefault();
          commit();
        }
        if (event.key === "Escape" && draft !== null) {
          event.stopPropagation();
          setDraft(null);
          setProblem(null);
        }
      }}
    >
      <div className="col-start-1 flex min-w-0 flex-col gap-1">
        <label htmlFor={keyId} className="text-xs">{names.key.title}</label>
        <Input
          ref={keyInput}
          id={keyId}
          size="sm"
          spellCheck={false}
          value={key}
          disabled={disabled}
          aria-invalid={problem?.input === "key" || undefined}
          aria-describedby={problem?.input === "key" ? `${keyId}-error` : undefined}
          onChange={(event) => set([event.target.value, text])}
        />
      </div>
      <div className="col-start-1 flex min-w-0 flex-col gap-1 @min-[25rem]/settings-row:col-start-2">
        <label htmlFor={valueId} className="text-xs">{names.value.title}</label>
        {names.value.format === "multiline" ? (
          <Textarea {...valueProps} rows={2} onChange={(event) => set([key, event.target.value])} />
        ) : (
          <Input {...valueProps} inputMode={names.value.format === "email" ? "email" : names.value.format === "uri" ? "url" : "text"} onChange={(event) => set([key, event.target.value])} />
        )}
      </div>
      <Button type="button" size="icon-sm" variant="ghost-muted" aria-label={key ? `Remove ${key} from ${label}` : `Remove new entry from ${label}`} disabled={disabled} onClick={remove}>
        <XIcon className="size-4" />
      </Button>
      {problem ? <p id={`${problem.input === "key" ? keyId : valueId}-error`} className="col-span-full text-xs text-destructive-foreground" role="alert">{problem.message}</p> : null}
    </div>
  );
}

function EntriesField({ label, schema, value, disabled, invalid, onChange }: FieldProps) {
  const names = schema.entries!;
  const { rows, allocate, track } = useCollectionRows(value, Object.entries(record(value)), ([key]) => key);
  const [pendingId, setPendingId] = useState<number | null>(null);
  const change = (next: CollectionRow<[string, unknown]>[], stage?: boolean) => {
    const values = Object.fromEntries(next.map((row) => row.value));
    track(values, next);
    onChange(values, stage);
  };
  const rename = (id: number, name: string, text: string): boolean => {
    if (rows.some((row) => row.id !== id && row.value[0] === name)) return false;
    const updated: CollectionRow<[string, unknown]> = { id, value: [name, text] };
    const next = id === pendingId ? [...rows, updated] : rows.map((row) => row.id === id ? updated : row);
    change(next, refusesText({ type: "string", ...(names.value.format && { format: names.value.format }) }, text));
    if (id === pendingId) setPendingId(null);
    return true;
  };
  return (
    <div className="space-y-3 pb-2">
      {(pendingId === null ? rows : [...rows, { id: pendingId, value: undefined }]).map(({ id, value: entry }) => (
        <EntryRow
          key={id}
          names={names}
          entry={entry}
          label={label}
          disabled={disabled}
          invalid={invalid}
          rename={(key, text) => rename(id, key, text)}
          remove={() => {
            if (id === pendingId) setPendingId(null);
            else change(rows.filter((row) => row.id !== id));
          }}
        />
      ))}
      {pendingId !== null ? null : (
        <Button type="button" size="sm" variant="outline" aria-label={`Add an entry to ${label}`} disabled={disabled} onClick={() => setPendingId(allocate())}>
          <PlusIcon /> Add an entry
        </Button>
      )}
    </div>
  );
}

/** The Controller's value messages identify grouped members by key and one-based item number. */
function groupMember(conflict: Conflict): { key: string; index: number } | null {
  if (conflict.code !== "invalid_setting_type" && conflict.code !== "invalid_setting_value") return null;
  const match = /^"([A-Za-z][A-Za-z0-9._-]*)"(?: \(.*\))? of item (\d+) of setting "/u.exec(conflict.message);
  return match ? { key: match[1]!, index: Number(match[2]) - 1 } : null;
}

function ItemGroupsField({ label, schema, value, disabled, conflicts = [], onChange }: FieldProps) {
  const { rows, allocate, track } = useCollectionRows<unknown>(value, Array.isArray(value) ? value : [], JSON.stringify);
  const members = Object.entries(schema.items!.properties!);
  const [pendingId, setPendingId] = useState<number | null>(null);
  const change = (next: CollectionRow<unknown>[], stage?: boolean) => {
    const values = next.map((row) => row.value);
    track(values, next);
    onChange(values, stage);
  };
  return (
    <div className="space-y-3 pb-2">
      {(pendingId === null ? rows : [...rows, { id: pendingId, value: {} }]).map(({ id, value: item }, index) => {
        const pending = id === pendingId;
        const fields = record(item);
        const update = (value: unknown, stage?: boolean) => {
          if (pending) {
            change([...rows, { id, value }], true);
            setPendingId(null);
          } else {
            change(rows.map((row) => row.id === id ? { id, value } : row), stage);
          }
        };
        return (
          <fieldset key={id} className="min-w-0 space-y-2 rounded-md border p-2.5">
            <legend className="px-1 text-xs font-medium">{`Item ${index + 1}`}</legend>
            {members.map(([key, rules]) => {
              const memberLabel = rules.title ?? key;
              const { Field } = fieldFor(rules);
              const problems = conflicts.filter((conflict) => {
                const member = groupMember(conflict);
                return member?.key === key && member.index === index;
              });
              const hint = [rules.description, limits(rules), rules.patternHint].filter(Boolean).join(" ");
              return (
                <div key={key}>
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 grow basis-24 wrap-anywhere text-sm">
                      <p>{memberLabel}</p>
                      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
                    </div>
                    <Field
                      label={`${memberLabel}, item ${index + 1}`}
                      schema={rules}
                      value={Object.hasOwn(fields, key) ? fields[key] : undefined}
                      disabled={disabled}
                      invalid={problems.length > 0}
                      onClear={() => update(Object.fromEntries(Object.entries(fields).filter(([member]) => member !== key)))}
                      onChange={(next, stage) => update({ ...fields, [key]: next }, stage)}
                    />
                  </div>
                  <ConflictList conflicts={problems} />
                </div>
              );
            })}
            <Button type="button" size="sm" variant="ghost-muted" aria-label={`Remove item ${index + 1} from ${label}`} disabled={disabled} onClick={() => {
              if (pending) setPendingId(null);
              else change(rows.filter((row) => row.id !== id));
            }}>
              <XIcon className="size-4" /> Remove item
            </Button>
          </fieldset>
        );
      })}
      <Button type="button" size="sm" variant="outline" aria-label={`Add an item to ${label}`} disabled={disabled || pendingId !== null} onClick={() => setPendingId(allocate())}>
        <PlusIcon /> Add an item
      </Button>
    </div>
  );
}

const readableValue = (value: unknown, schema?: SettingSchema): string => {
  if (schema?.enum) return choiceLabel(value, schema.enum);
  if (value === undefined) return "Not set";
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (Array.isArray(value)) return value.map((item) => readableValue(item, schema?.items)).join("\n");
  if (value !== null && typeof value === "object") return Object.entries(value).map(([key, entry]) => `${key}: ${readableValue(entry)}`).join("\n");
  return String(value);
};

function LockedValue({ schema, value }: Pick<FieldProps, "schema" | "value">) {
  const itemProperties = schema.items?.properties;
  if (itemProperties && Array.isArray(value) && value.length > 0) {
    return (
      <ul className="mt-1 space-y-2 text-sm">
        {value.map((item, index) => (
          <li className="whitespace-pre-wrap wrap-anywhere" dir="auto" key={index}>
            <p className="font-medium">{`Item ${index + 1}`}</p>
            {Object.entries(record(item)).map(([key, entry]) => <p key={key}>{`${Object.hasOwn(itemProperties, key) ? (itemProperties[key]!.title ?? key) : key}: ${readableValue(entry, itemProperties[key])}`}</p>)}
          </li>
        ))}
      </ul>
    );
  }
  const shown = readableValue(value, schema);
  return <p className="min-w-0 whitespace-pre-wrap wrap-anywhere text-sm @min-[32rem]/settings-row:max-w-64" dir="auto">{shown || (typeof value === "string" ? "Empty" : "None")}</p>;
}

const isScalar = (type: string | undefined): boolean => type === "string" || type === "number" || type === "integer";

/** The editor for a setting: beside its title when it is one value, below it when it is a list or JSON. */
function fieldFor(schema: SettingSchema): { readonly Field: (props: FieldProps) => ReactNode; readonly below: boolean } {
  if (schema.enum !== undefined) return { Field: ChoiceField, below: false };
  if (schema.type === "boolean") return { Field: SwitchField, below: false };
  if (schema.type === "string" && (schema.format || schema.pattern !== undefined || schema.suggest)) {
    return { Field: TextField, below: schema.format === "multiline" };
  }
  if (isScalar(schema.type)) return { Field: ScalarField, below: false };
  if (schema.entries) return { Field: EntriesField, below: true };
  if (schema.type === "array") {
    if (schema.items?.enum !== undefined || schema.items?.type === "boolean" || isScalar(schema.items?.type)) return { Field: ListField, below: true };
    if (schema.items?.properties) return { Field: ItemGroupsField, below: true };
  }
  return { Field: JsonField, below: true };
}

export function ConflictList({ conflicts }: { conflicts: readonly Conflict[] }) {
  if (conflicts.length === 0) return null;
  return (
    <div role="alert" data-kiroshi-conflicts="">
      <ul className="space-y-1 text-xs text-destructive-foreground">
        {conflicts.map((conflict) => (
          <li key={`${conflict.code}:${conflict.setting ?? ""}:${conflict.message}`}>{conflict.message}</li>
        ))}
      </ul>
    </div>
  );
}

/** The Controller's messages name the setting, the plugin and the layer. Beside its own control in the setup form, a value needs none of them. */
export const withoutSubject = ({ message, ...conflict }: Conflict): Conflict => ({
  ...conflict,
  message: message.replace(/^Setting "[^"]+"(?: \(.*?\))? on "[^"]+" from layer ".*?" (?=must |does |could )/u, "This ").replace(/ (?:in|of) setting "[^"]+" on "[^"]+" from layer ".*?" (?=must |does |could )/u, " "),
});

export function SettingFieldRow({
  settingKey,
  schema,
  value,
  source,
  severalLayers,
  inUse,
  unsaved,
  locked = false,
  suggested = false,
  formSuggestion,
  conflicts,
  disabled,
  form,
  onChange,
  onClear,
  onReset,
}: Pick<FieldProps, "schema" | "value" | "disabled" | "onChange" | "onClear"> & {
  readonly settingKey: string;
  readonly source: LayerSource | undefined;
  readonly severalLayers: boolean;
  /** What applies instead of the saved value while layers need repair, or null when the saved value does. */
  readonly inUse: { readonly value: unknown } | null;
  readonly unsaved: boolean;
  readonly locked?: boolean;
  readonly suggested?: boolean;
  readonly formSuggestion?: string | undefined;
  readonly conflicts: readonly Conflict[];
  /** Set in a form that saves as a whole: the control stands below its title, and says neither who chose the value nor that it is not saved yet. */
  readonly form?: { readonly problem: string | undefined } | undefined;
  /** Absent when the user has nothing of their own to reset. */
  readonly onReset: (() => void) | undefined;
}) {
  const descriptionId = useId();
  const label = schema.title ?? settingKey;
  const { Field, below } = fieldFor(schema);
  if (locked) {
    const display = <LockedValue schema={schema} value={value} />;
    return (
      <SettingsRow
        title={label}
        description={schema.description}
        data-kiroshi-setting={settingKey}
        status={
          <>
            <span className="inline-flex items-center gap-1" data-kiroshi-setting-source=""><LockIcon aria-hidden="true" className="size-3" /> Set by your team</span>
            <ConflictList conflicts={conflicts} />
          </>
        }
        control={below ? undefined : display}
      >
        {below ? display : undefined}
      </SettingsRow>
    );
  }
  const generalConflicts = Field === ItemGroupsField ? conflicts.filter((conflict) => {
    const member = groupMember(conflict);
    return !member || !Array.isArray(value) || !Object.hasOwn(value, member.index) || !Object.hasOwn(schema.items!.properties!, member.key);
  }) : conflicts;
  const field = <Field describedBy={form ? descriptionId : undefined} label={label} schema={schema} value={value} disabled={disabled} invalid={generalConflicts.length > 0} conflicts={conflicts} onClear={onClear} onChange={onChange} formSuggestion={formSuggestion} />;
  const hint = schema.patternHint;
  const shownHint = hint && conflicts.every(({ message }) => !message.includes(hint)) ? hint : undefined;
  if (form) {
    return (
      <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-y-1.5 [&>*]:col-span-full [&>[data-kiroshi-setting-source]]:col-start-2 [&>[data-kiroshi-setting-source]]:row-start-1" data-kiroshi-setting={settingKey} tabIndex={-1}>
        <div className="col-end-2! pr-1 font-medium">{label}</div>
        {field}
        <div id={descriptionId} className="empty:hidden">
          {schema.description ? <p className="text-muted-foreground">{schema.description}</p> : null}
          {Field !== TextField && <SignInSource value={value} suggestion={formSuggestion} />}
          <ConflictList conflicts={form.problem ? generalConflicts : generalConflicts.map(withoutSubject)} />
        </div>
      </div>
    );
  }
  const from = unsaved ? "Not saved yet" : suggested ? "From your sign-in." : source ? sourceLabel(source, severalLayers) : null;
  const description = [schema.description, schema.own && "Only you can set this.", limits(schema), shownHint].filter(Boolean).join(" ");
  return (
    <SettingsRow
      title={label}
      description={description || undefined}
      data-kiroshi-setting={settingKey}
      status={
        from || inUse || conflicts.length > 0 ? (
          <>
            {from ? <span data-kiroshi-setting-source="">{from}</span> : null}
            {inUse ? <span data-kiroshi-setting-in-use="">{`${from ? " · " : ""}${inUse.value === undefined ? "Not in use" : `In use: ${readableValue(inUse.value, schema)}`}`}</span> : null}
            {onReset ? (
              <>
                {" · "}
                <InlineButton
                  className="underline"
                  aria-label={`Undo my change: ${label}`}
                  disabled={disabled}
                  onClick={(event) => {
                    // Undoing removes this button, so the focus stays on the setting.
                    event.currentTarget.closest<HTMLElement>("[data-kiroshi-setting]")?.focus({ preventScroll: true });
                    onReset();
                  }}
                >
                  Undo my change
                </InlineButton>
              </>
            ) : null}
            <ConflictList conflicts={generalConflicts} />
          </>
        ) : null
      }
      control={below ? undefined : field}
    >
      {below ? <div className="pt-2">{field}</div> : undefined}
    </SettingsRow>
  );
}
