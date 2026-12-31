// The `thread-field` extension point's part of the sidebar: runs the fields for the rows the stock
// sidebar has, and applies what the user chose in the filter menu, which FieldMenu.tsx draws.
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import {
  FIELD_CHOICES_MAX,
  fieldDisplayText,
  fieldFilterChoices,
  fieldFilterKey,
  fieldKeepsThread,
  groupHostedField,
  hostThreadField,
  threadKey,
  type FieldChoice,
  type FieldReading,
  type HostedField,
  type RegisteredField,
  type ThreadRef,
} from "../frontend-extensions/index.ts";
import { getKiroshiActivation } from "../host/activation.ts";
import { useKiroshiActivationState, useVisibleContributions } from "../host/activation-react.ts";
import { reportFailure } from "../host/contribution-failures.ts";
import { cn } from "../../lib/utils";
import { contributionMessage } from "./views.tsx";

type Row = { readonly environmentId: string; readonly id: string };
const asRef = ({ environmentId, id }: Row): ThreadRef => ({ environmentId, threadId: id });
const noFields: ReadonlyMap<RegisteredField, Reading> = new Map();
interface Reading extends FieldReading {
  /** How many different values a text field has. */
  readonly textCount: number;
  /** The filter keys its section listed when there were last few enough values. */
  readonly listed: ReadonlySet<string>;
}
const nothingListed: ReadonlySet<string> = new Set();

/**
 * A field changes in place, and React compares what it renders from by identity. So this copies what a
 * field says, and keeps the last copy while it says the same, for the rows not to draw again.
 */
function read({ field, current, state, threads, values }: HostedField, last: Reading | undefined): Reading {
  if (last !== undefined && last.current === current && last.state === state && last.threads === threads && last.values === values) return last;
  let textCount = 0;
  let listed = last?.listed ?? nothingListed;
  if (field.valueType === "text") {
    const keys = new Set(threads.map((thread) => fieldFilterKey(values.get(threadKey(thread)))));
    textCount = keys.size - (keys.has("") ? 1 : 0);
    // A field that starts again has no values for a moment, and what it listed stays.
    if (textCount > 0 && textCount <= FIELD_CHOICES_MAX) listed = keys;
    // The section also listed what the user had left out, whether a thread had it or not.
    else if (textCount > FIELD_CHOICES_MAX && !((last?.textCount ?? 0) > FIELD_CHOICES_MAX)) listed = new Set([...listed, ...(useFieldView.getState().leftOut[field.qualifiedId] ?? [])]);
  }
  return { field, current, state, threads, values, textCount, listed };
}

/** What the user chose. It outlives the window, as the stock sidebar's own filters do. */
interface FieldView {
  /** By field, the filter keys of the choices left out. A choice the plugin adds later shows. */
  readonly leftOut: Readonly<Record<string, readonly string[]>>;
  /** The field to group by. */
  readonly groupBy: string | null;
  /** The field on each row, or null for none. Without it, the first field that a row can show. */
  readonly onRow?: string | null;
}

function isFieldView(saved: unknown): saved is FieldView {
  if (typeof saved !== "object" || saved === null) return false;
  const { leftOut, groupBy, onRow } = saved as Record<string, unknown>;
  const isId = (value: unknown) => value === null || typeof value === "string";
  return (
    typeof leftOut === "object" && leftOut !== null &&
    Object.values(leftOut).every((keys) => Array.isArray(keys) && keys.every((key) => typeof key === "string")) &&
    isId(groupBy) && (onRow === undefined || isId(onRow))
  );
}

export const useFieldView = create<FieldView>()(
  persist((): FieldView => ({ leftOut: {}, groupBy: null }), {
    name: "kiroshi:thread-fields:v1",
    merge: (saved, initial) => (isFieldView(saved) ? saved : initial),
  }),
);

/** A field with what the filter menu and the chips need of it. */
export interface ShownField {
  readonly id: string;
  readonly field: RegisteredField;
  /** What it says, once it runs. */
  readonly reading: Reading | undefined;
  /** The filter keys the user left out. While there are any, the filter is on. */
  readonly leftOut: ReadonlySet<string>;
  /** What its section lists. A field without a section has none. */
  readonly choices: readonly FieldChoice[];
  /** What there is to choose from now, and what of it shows. With too many values, the section lists others. */
  readonly now: readonly FieldChoice[];
  readonly kept: readonly FieldChoice[];
}

function show(field: RegisteredField, reading: Reading | undefined, view: FieldView): ShownField {
  const leftOut = new Set(view.leftOut[field.qualifiedId]);
  const now = reading === undefined ? [] : fieldFilterChoices(reading, leftOut);
  let choices = now;
  // A text can have any number of values. With too many it has no section. A filter that is on keeps the
  // section as it was, and so the way back.
  if (reading !== undefined && reading.textCount > FIELD_CHOICES_MAX) {
    const listed = new Set([...reading.listed, ...leftOut]);
    choices = leftOut.size === 0 ? [] : fieldFilterChoices(reading, listed).filter(({ value }) => listed.has(value));
  }
  return { id: field.qualifiedId, field, reading, leftOut, choices, now, kept: now.filter(({ value }) => !leftOut.has(value)) };
}

/** A plugin that sets the choices takes away the ones it leaves out, and what the user chose about them. */
function forgetTakenChoices({ field, current }: HostedField): void {
  const { leftOut } = useFieldView.getState();
  const keys = leftOut[field.qualifiedId];
  // Until it sets them, the field has the choices it declares, which can lack those of the last visit.
  if (keys === undefined || current === field) return;
  const left = keys.filter((key) => key === "" || current.choices?.some(({ value }) => value === key));
  if (left.length < keys.length) useFieldView.setState({ leftOut: { ...leftOut, [field.qualifiedId]: left } });
}

export type SidebarFieldValue = { readonly title: string; readonly value: string };

type Partition = Readonly<Record<"pinnedThreads" | "activeThreads" | "workingThreads" | "snoozedThreads" | "settledThreads" | "searchableThreads", readonly Row[]>>;

/** The fields and their effect on the list. `useObservedThreads` gives them their threads. */
export function useSidebarFields() {
  const registered = useVisibleContributions("thread-field");
  const view = useFieldView();
  const mounted = useRef(new Map<RegisteredField, HostedField>());
  const [readings, setReadings] = useState(noFields);

  const all = registered.map((field) => show(field, readings.get(field), view));
  const shown = all.filter(({ reading }) => reading?.state.status === "mounted");
  // A filter is on until the user clears it, whatever the field says at the moment, or it would come back
  // by itself. The dot, the chips and the name of the filter button all come from this list.
  const filters = all.filter(({ leftOut }) => leftOut.size > 0);
  const groupBy = shown.find(({ id, field }) => id === view.groupBy && field.capabilities.includes("group")) ?? null;
  const displayable = registered.filter((field) => field.capabilities.includes("display"));
  const onRow = view.onRow === null ? null : (displayable.find((field) => field.qualifiedId === view.onRow) ?? displayable[0] ?? null);
  // A group's heading says it already.
  const onRows = onRow !== null && onRow !== groupBy?.field ? readings.get(onRow) : undefined;
  // The rows compare these objects, so they stay the same until this field says something new.
  const rowValues = useMemo(() => {
    const values = new Map<string, SidebarFieldValue>();
    for (const [key, value] of onRows?.values ?? []) {
      const text = fieldDisplayText(onRows!.current, value);
      if (text) values.set(key, { title: onRows!.field.title, value: text });
    }
    return values;
  }, [onRows]);

  const keeps = (row: Row) =>
    filters.every(({ reading, leftOut }) => reading === undefined || fieldKeepsThread(reading, asRef(row), leftOut));
  return {
    registered,
    mounted,
    readings,
    setReadings,
    view,
    shown,
    filters,
    groupBy,
    onRow: onRow?.qualifiedId ?? null,
    /** The stock sections and search candidates without the threads a filter leaves out. */
    filter<Threads extends Partition>(partition: Threads): Threads {
      if (filters.length === 0) return partition;
      return {
        ...partition,
        pinnedThreads: partition.pinnedThreads.filter(keeps),
        activeThreads: partition.activeThreads.filter(keeps),
        workingThreads: partition.workingThreads.filter(keeps),
        snoozedThreads: partition.snoozedThreads.filter(keeps),
        settledThreads: partition.settledThreads.filter(keeps),
        searchableThreads: partition.searchableThreads.filter(keeps),
      };
    },
    /** The rows by the chosen field, or null for the stock list. */
    group<RowType extends Row>(rows: readonly RowType[]) {
      const groups = groupBy && groupHostedField(groupBy.reading!, rows.map(asRef));
      if (!groups) return null;
      const byKey = new Map(rows.map((row) => [threadKey(asRef(row)), row]));
      return groups.map(({ key, label, threads }) => ({ key, label, rows: threads.map((thread) => byKey.get(threadKey(thread))!) }));
    },
    value: (row: Row): SidebarFieldValue | undefined => (rowValues.size === 0 ? undefined : rowValues.get(threadKey(asRef(row)))),
  };
}

export type SidebarFields = ReturnType<typeof useSidebarFields>;

/**
 * Runs the fields: for the rows that are listed, and for one the user filters by, for every row the
 * filter decides on, listed or not.
 */
export function useObservedThreads({ registered, mounted: { current: mounted }, readings, setReadings, view }: SidebarFields, getRows: () => { readonly listed: readonly Row[]; readonly inScope: readonly Row[] }): void {
  const { suspendedByPlugin } = useKiroshiActivationState();
  const activation = getKiroshiActivation();
  const rows = registered.length > 0 ? getRows() : null;
  const listed = rows?.listed.map(asRef);
  const filtersAny = registered.some((field) => view.leftOut[field.qualifiedId]?.length);
  const inScope = filtersAny ? rows?.inScope.map(asRef) : undefined;

  useEffect(() => () => {
    const old = [...mounted.values()];
    mounted.clear();
    for (const field of old) field.dispose();
  }, [mounted]);
  useEffect(() => {
    const publish = () => {
      for (const host of mounted.values()) forgetTakenChoices(host);
      setReadings((last) => new Map([...mounted].map(([registration, host]) => [registration, read(host, last.get(registration))])));
    };
    const threadsFor = (field: RegisteredField): readonly ThreadRef[] => (view.leftOut[field.qualifiedId]?.length ? inScope : listed) ?? [];
    let changed = false;
    for (const [registration, field] of mounted) {
      if (!registered.includes(registration)) {
        mounted.delete(registration);
        field.dispose();
        changed = true;
        continue;
      }
      const threads = threadsFor(registration);
      const isSame = field.threads.length === threads.length && field.threads.every((thread, index) =>
        thread.environmentId === threads[index]!.environmentId && thread.threadId === threads[index]!.threadId);
      if (isSame) continue;
      field.update(threads);
      changed = true;
    }
    for (const registration of registered) {
      if (mounted.has(registration)) continue;
      const notify = () => {
        if (mounted.has(registration)) publish();
      };
      const host = hostThreadField(registration, {
        threads: threadsFor(registration),
        onValues: notify,
        onStateChange: notify,
        callOperation: (operation, options) => activation.callOperation(registration.pluginId, operation, options),
        activeTargets: () => activation.activeTargets(registration.pluginId),
        onActiveTargetsChange: (listener) => activation.onActiveTargetsChange(registration.pluginId, listener),
        getSettings: () => activation.pluginSettings(registration.pluginId),
        onSettingsChange: (listener) => activation.onPluginSettingsChange(registration.pluginId, listener),
        onDataChange: (of, listener) => activation.onDataChange(registration.pluginId, of, listener),
      });
      const initialSuspension = suspendedByPlugin[registration.pluginId]?.reason ?? null;
      if (initialSuspension !== null) host.suspend(initialSuspension);
      mounted.set(registration, host);
      changed = true;
    }
    if (changed) publish();
  }, [registered, listed, inScope, view]);

  useEffect(() => {
    for (const [registration, host] of mounted) {
      const reason = suspendedByPlugin[registration.pluginId]?.reason ?? null;
      if (reason !== null) {
        if (host.state.status !== "unavailable" || host.state.reason !== reason) host.suspend(reason);
      } else if (host.state.status === "unavailable") {
        host.resume();
      }
    }
  }, [suspendedByPlugin]);

  // A field that failed leaves nothing in the sidebar. The plugin's page in Settings says why and tries again.
  useEffect(() => {
    const reports = [...readings].flatMap(([field, { state }]) => (state.status === "failed" ? [reportFailure(field, contributionMessage(state)!, () => mounted.get(field)?.retry())] : []));
    return () => reports.forEach((withdraw) => withdraw());
  }, [readings]);
}

/** The order for the keyboard: the groups, then what the stock list has below them. */
export function groupedOrder<RowType>(groups: readonly { readonly rows: readonly RowType[] }[], stockKeys: readonly string[], keyOf: (row: RowType) => string): readonly string[] {
  const grouped = groups.flatMap(({ rows }) => rows.map(keyOf));
  const isGrouped = new Set(grouped);
  return [...grouped, ...stockKeys.filter((key) => !isGrouped.has(key))];
}

export function SidebarFieldText({ field, className }: { readonly field: SidebarFieldValue | undefined; readonly className?: string }) {
  if (!field) return null;
  return (
    <span data-kiroshi-field="" className={cn("max-w-[8rem] shrink-0 truncate text-xs text-sidebar-muted-foreground", className)} title={`${field.title} · ${field.value}`}>
      <span className="sr-only">{field.title} </span>
      {field.value}
    </span>
  );
}
