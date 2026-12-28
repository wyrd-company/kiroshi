// The thread fields in the stock filter menu, and the chips that show and clear their filters. Each
// section is built as the stock one for environments, in SidebarEnvironmentFilter.tsx.
import { ChevronDownIcon, ChevronUpIcon, LayersIcon, ListFilterIcon, TagIcon, XIcon } from "lucide-react";
import { useId, useState, type ReactNode, type RefObject } from "react";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Radio, RadioGroup } from "../../components/ui/radio-group";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";
import type { RegisteredField } from "../frontend-extensions/index.ts";
import { ContributionIcon } from "./ContributionIcon.tsx";
import { useFieldView, type ShownField, type SidebarFields } from "./fields.tsx";

const ROW = "flex min-h-8 cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-base hover:bg-accent sm:min-h-7 sm:text-sm";
const NOT_GROUPED = "";

/** A field written before contract 1.3 names neither one of what it holds nor several. */
const oneOf = (field: RegisteredField) => field.singular ?? field.title;
const allOf = (field: RegisteredField) => (field.plural === undefined ? "All" : `All ${field.plural}`);

/** What a filter leaves, in words. `most` is the number of choices it names, instead of counting them. */
function filterText({ field, leftOut, choices, kept, unlisted }: ShownField, most: number): string {
  // The field does not run, or has not said yet what its choices are.
  if (choices.filter(({ value }) => leftOut.has(value)).length < leftOut.size) return field.title;
  if (kept.length > 0 && kept.length + unlisted <= most) return kept.map(({ label }) => label).join(", ");
  const count = kept.length + unlisted;
  if (field.plural === undefined) return `${field.title}: ${count} of ${choices.length + unlisted}`;
  return `${count === 0 ? "No" : count} ${field.plural}`;
}

function sectionLabel(shown: ShownField): string {
  if (shown.leftOut.size === 0) return shown.field.plural === undefined ? shown.field.title : allOf(shown.field);
  return filterText(shown, 1);
}

/** A section's label, with the field's name before a choice: another field can have one of the same name. */
function fullLabel(shown: ShownField): string {
  const label = sectionLabel(shown);
  return shown.leftOut.size > 0 && label === shown.kept[0]?.label ? `${shown.field.title}: ${label}` : label;
}

/** The filters in words, for the filter button's name. */
export const filterLabel = ({ filters }: SidebarFields): string => filters.map(fullLabel).join(" · ");

const leaveOut = (id: string, keys: readonly string[]) =>
  useFieldView.setState(({ leftOut }) => ({ leftOut: { ...leftOut, [id]: keys } }));

function Section({ icon, label, fullLabel = label, name, startsOpen, children }: {
  readonly icon: ReactNode;
  readonly label: string;
  /** The button's accessible name, when the label alone does not say what it is about. */
  readonly fullLabel?: string;
  readonly name: string;
  readonly startsOpen: boolean;
  readonly children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(startsOpen);
  const panelId = useId();
  const Chevron = expanded ? ChevronUpIcon : ChevronDownIcon;
  return (
    <div className="shrink-0 border-t border-border/70 p-1">
      <button
        type="button"
        aria-label={fullLabel}
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((value) => !value)}
        className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-base outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-7 sm:text-sm"
      >
        {icon}
        <span dir="auto" className="min-w-0 flex-1 truncate">{label}</span>
        <Chevron aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
      {expanded ? (
        <div id={panelId} role="group" aria-label={name} className="max-h-[min(14rem,calc(var(--available-height)-10rem))] overflow-y-auto">
          {children}
        </div>
      ) : null}
    </div>
  );
}

function Tick({ checked, indeterminate, onChange, wraps = false, children }: {
  readonly checked: boolean;
  readonly indeterminate?: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly wraps?: boolean;
  readonly children: string;
}) {
  return (
    <label className={ROW}>
      <Checkbox checked={checked} indeterminate={indeterminate ?? false} onCheckedChange={onChange} />
      <span dir="auto" className={cn("min-w-0 flex-1", !wraps && "truncate")}>{children}</span>
    </label>
  );
}

/** A row has room for one field, so ticking one takes the place of another. */
function OnRowTick({ shown: { id, field }, onRow }: { readonly shown: ShownField; readonly onRow: string | null }) {
  return (
    <Tick wraps checked={onRow === id} onChange={(checked) => useFieldView.setState({ onRow: checked ? id : null })}>
      {`Show the ${oneOf(field)} on each thread`}
    </Tick>
  );
}

function FieldSection({ shown, onRow, onFilterChange }: { readonly shown: ShownField; readonly onRow: string | null; readonly onFilterChange: () => void }) {
  const { id, field, leftOut, choices, kept, unlisted } = shown;
  const isWhole = leftOut.size === 0;
  const change = (keys: readonly string[]) => {
    leaveOut(id, keys);
    onFilterChange();
  };
  return (
    <Section
      icon={<ContributionIcon icon={field.icon} general={TagIcon} className="size-4 shrink-0 text-muted-foreground" />}
      label={sectionLabel(shown)}
      fullLabel={fullLabel(shown)}
      name={field.title}
      startsOpen={!isWhole}
    >
      <Tick checked={isWhole} indeterminate={!isWhole && kept.length + unlisted > 0} onChange={(checked) => change(checked ? [] : choices.map(({ value }) => value))}>
        {allOf(field)}
      </Tick>
      {choices.map((choice) => (
        <Tick
          key={choice.value}
          checked={kept.includes(choice)}
          onChange={(checked) => change(checked ? [...leftOut].filter((value) => value !== choice.value) : [...leftOut, choice.value])}
        >
          {choice.label}
        </Tick>
      ))}
      {field.capabilities.includes("display") ? (
        <>
          <div className="mx-2 my-1 border-t border-border/70" />
          <OnRowTick shown={shown} onRow={onRow} />
        </>
      ) : null}
    </Section>
  );
}

function GroupSection({ fields, groupBy }: { readonly fields: readonly ShownField[]; readonly groupBy: ShownField | null }) {
  return (
    <Section
      icon={<LayersIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
      label={groupBy ? `Grouped by ${oneOf(groupBy.field)}` : "Not grouped"}
      name="Group threads"
      startsOpen={groupBy !== null}
    >
      <RadioGroup
        aria-label="Group threads"
        className="gap-0"
        value={groupBy?.id ?? NOT_GROUPED}
        onValueChange={(id) => useFieldView.setState({ groupBy: id === NOT_GROUPED ? null : (id as string) })}
      >
        {[{ id: NOT_GROUPED, label: "Not grouped" }, ...fields.map(({ id, field }) => ({ id, label: `By ${oneOf(field)}` }))].map(({ id, label }) => (
          <label key={id} className={ROW}>
            <Radio value={id} />
            <span dir="auto" className="min-w-0 flex-1 truncate">{label}</span>
          </label>
        ))}
      </RadioGroup>
    </Section>
  );
}

/** What the thread fields add below the stock sections of the filter menu, or null when nothing. */
export function fieldMenu({ shown, filters, groupBy, onRow }: SidebarFields, onFilterChange: () => void) {
  const sections = shown.filter(({ choices }) => choices.length > 0);
  const groups = shown.filter(({ field }) => field.capabilities.includes("group"));
  const others = shown.filter(({ field, choices }) => choices.length === 0 && field.capabilities.includes("display"));
  if (sections.length + groups.length + others.length === 0) return null;
  return {
    filtering: filters.length > 0,
    sections: (
      // The line above stays when these scroll in a short window, so it is not the first section's.
      <div data-kiroshi-field-menu="" className="min-h-0 overflow-y-auto border-t border-border/70 *:first:border-t-0">
        {sections.map((field) => <FieldSection key={field.id} shown={field} onRow={onRow} onFilterChange={onFilterChange} />)}
        {groups.length > 0 ? <GroupSection fields={groups} groupBy={groupBy} /> : null}
        {others.length > 0 ? (
          <div className="border-t border-border/70 p-1">
            {others.map((field) => <OnRowTick key={field.id} shown={field} onRow={onRow} />)}
          </div>
        ) : null}
      </div>
    ),
  };
}

/** The fields that filter the list, as the stock sidebar shows a chosen project. Pressing one clears it. */
export function FieldFilterChips({ fields: { filters }, onFilterChange, triggerRef }: {
  readonly fields: SidebarFields;
  readonly onFilterChange: () => void;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
}) {
  if (filters.length === 0) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1 px-2" data-kiroshi-field-filters="">
      {filters.map((shown) => {
        const { id, field } = shown;
        const clear = field.plural === undefined ? `Show all: ${field.title}` : `Show all ${field.plural}`;
        return (
          <SharedTooltipTrigger
            key={id}
            label={clear}
            render={
              <Button
                variant="outline"
                size="xs"
                className="max-w-full"
                onClick={(event) => {
                  leaveOut(id, []);
                  onFilterChange();
                  // Clearing unmounts this button. A press from the keyboard (detail 0) keeps focus in the header.
                  if (event.detail === 0) triggerRef.current?.focus();
                }}
              />
            }
          >
            <span className="sr-only">{clear}</span>
            <ListFilterIcon aria-hidden />
            <span className="truncate" dir="auto">
              {filterText(shown, 2)}
            </span>
            <XIcon aria-hidden />
          </SharedTooltipTrigger>
        );
      })}
    </div>
  );
}
