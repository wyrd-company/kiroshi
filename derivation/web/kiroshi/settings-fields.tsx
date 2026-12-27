// One native settings row for each setting a plugin's schema declares.
import { PlusIcon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { Button, InlineButton } from "../../components/ui/button";
import { DraftInput } from "../../components/ui/draft-input";
import { Input } from "../../components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import { Textarea } from "../../components/ui/textarea";
import { cn } from "../../lib/utils";
import type { Conflict, LayerSource, SettingItemSchema, SettingSchema } from "./plugin-settings.ts";

interface FieldProps {
  readonly label: string;
  readonly schema: SettingSchema;
  /** Undefined when no layer sets the value. */
  readonly value: unknown;
  readonly disabled: boolean;
  readonly invalid: boolean;
  readonly onChange: (value: unknown) => void;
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
  return range(schema.minimum, schema.maximum, "") ?? range(schema.minLength, schema.maxLength, " characters") ?? range(schema.minItems, schema.maxItems, " items");
}

function SwitchField({ label, value, disabled, onChange }: FieldProps) {
  return <Switch aria-label={label} disabled={disabled} checked={value === true} onCheckedChange={(checked) => onChange(checked)} />;
}

function ScalarField({ label, schema, value, disabled, invalid, onChange }: FieldProps) {
  // The input returns to the saved value after a mistake, so the message quotes what was typed. It
  // belongs to that value and goes once another one shows.
  const [mistake, setMistake] = useState<{ readonly message: string; readonly value: unknown } | null>(null);
  const error = mistake !== null && same(mistake.value, value) ? mistake.message : null;
  return (
    <div className={cn("flex w-full flex-col gap-1", schema.type === "string" ? "@min-[32rem]/settings-row:w-72" : "@min-[32rem]/settings-row:w-40")}>
      <DraftInput
        size="sm"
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

function ChoiceField({ label, schema, value, disabled, invalid, onChange }: FieldProps) {
  const choices = schema.enum ?? [];
  const selected = choices.findIndex((choice) => same(choice, value));
  return (
    <Select value={selected === -1 ? null : String(selected)} disabled={disabled} onValueChange={(next) => next !== null && onChange(choices[Number(next)])}>
      <SelectTrigger size="sm" aria-label={label} aria-invalid={invalid || undefined}>
        <SelectValue>{selected === -1 ? (value === undefined ? "Not set" : show(value)) : show(choices[selected])}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {choices.map((choice, index) => (
          <SelectItem key={show(choice)} value={String(index)}>
            {show(choice)}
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
            {show(choice)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/** A list in its own order: known values come from a picker, others are typed. */
function ListField({ label, schema, value, disabled, invalid, onChange }: FieldProps) {
  const { type, enum: choices } = schema.items!;
  const items = Array.isArray(value) ? value : [];
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const add = () => {
    const parsed = parseScalar(type, text);
    if ("error" in parsed || text === "") return setError("error" in parsed ? parsed.error : "Enter a value to add.");
    setError(null);
    setText("");
    onChange([...items, parsed.value]);
  };
  return (
    <div className="space-y-2 pb-2">
      {items.length > 0 ? (
        <ul aria-label={label} className="flex flex-wrap gap-1.5">
          {items.map((item, index) => (
            // Items can repeat, so their position is part of what identifies them.
            <li key={`${index}:${show(item)}`} className="flex items-center gap-1 rounded-md border bg-muted/40 ps-2 text-xs">
              <span className="max-w-64 truncate">{show(item)}</span>
              <Button size="icon-micro" variant="ghost-muted" disabled={disabled} aria-label={`Remove ${show(item)}`} onClick={() => onChange(items.filter((_, position) => position !== index))}>
                <XIcon className="size-3" />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {choices ? (
        <ItemPicker label={label} choices={choices} disabled={disabled} invalid={invalid} onAdd={(item) => onChange([...items, item])} />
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

const isScalar = (type: string | undefined): boolean => type === "string" || type === "number" || type === "integer";

/** The editor for a setting: beside its title when it is one value, below it when it is a list or JSON. */
function fieldFor(schema: SettingSchema): { readonly Field: (props: FieldProps) => ReactNode; readonly below: boolean } {
  if (schema.enum !== undefined) return { Field: ChoiceField, below: false };
  if (schema.type === "boolean") return { Field: SwitchField, below: false };
  if (isScalar(schema.type)) return { Field: ScalarField, below: false };
  if (schema.type === "array" && (schema.items?.enum !== undefined || isScalar(schema.items?.type))) return { Field: ListField, below: true };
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

export function SettingFieldRow({
  settingKey,
  schema,
  value,
  source,
  severalLayers,
  inUse,
  unsaved,
  conflicts,
  disabled,
  onChange,
  onReset,
}: Pick<FieldProps, "schema" | "value" | "disabled" | "onChange"> & {
  readonly settingKey: string;
  readonly source: LayerSource | undefined;
  readonly severalLayers: boolean;
  /** What applies instead of the saved value while layers need repair, or null when the saved value does. */
  readonly inUse: { readonly value: unknown } | null;
  readonly unsaved: boolean;
  readonly conflicts: readonly Conflict[];
  /** Absent when the user has nothing of their own to reset. */
  readonly onReset: (() => void) | undefined;
}) {
  const label = schema.title ?? settingKey;
  const { Field, below } = fieldFor(schema);
  const field = <Field label={label} schema={schema} value={value} disabled={disabled} invalid={conflicts.length > 0} onChange={onChange} />;
  const from = unsaved ? "Not saved yet" : source ? sourceLabel(source, severalLayers) : null;
  const description = [schema.description, limits(schema)].filter(Boolean).join(" ");
  return (
    <SettingsRow
      title={label}
      description={description || undefined}
      data-kiroshi-setting={settingKey}
      status={
        from || inUse || conflicts.length > 0 ? (
          <>
            {from ? <span data-kiroshi-setting-source="">{from}</span> : null}
            {inUse ? <span data-kiroshi-setting-in-use="">{`${from ? " · " : ""}${inUse.value === undefined ? "Not in use" : `In use: ${show(inUse.value)}`}`}</span> : null}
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
            <ConflictList conflicts={conflicts} />
          </>
        ) : null
      }
      control={below ? undefined : field}
    >
      {below ? <div className="pt-2">{field}</div> : undefined}
    </SettingsRow>
  );
}
