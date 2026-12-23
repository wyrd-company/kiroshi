import { useEffect, useRef, useState } from "react";
import {
  fieldDisplayText,
  fieldFilterOperators,
  filterHostedField,
  groupHostedField,
  hostThreadField,
  isValidFieldFilter,
  threadKey,
  type FieldFilter,
  type HostedField,
  type RegisteredField,
  type ThreadRef,
} from "../frontend-extensions/index.ts";
import { getKiroshiActivation } from "../host/activation.ts";
import { useKiroshiActivationState, useSuspendedContributions } from "../host/activation-react.ts";
import { useKiroshiRegistry } from "../host/registry.ts";
import { contributionMessage } from "./views.tsx";

type Row = { readonly environmentId: string; readonly id: string };
const asRef = ({ environmentId, id }: Row): ThreadRef => ({ environmentId, threadId: id });
const noFields: ReadonlyMap<RegisteredField, HostedField> = new Map();
const noThreads: readonly ThreadRef[] = [];
const labels = {
  "has-value": "Has a value",
  "no-value": "Has no value",
  equals: "Equals",
  contains: "Contains",
  eq: "Equals",
  lt: "Less than",
  lte: "At most",
  gt: "Greater than",
  gte: "At least",
  is: "Is",
  in: "Is one of",
} satisfies Record<FieldFilter["op"], string>;

type FilterDraft = {
  readonly id: string;
  readonly op: FieldFilter["op"];
  readonly value: string;
  readonly choices: readonly string[];
};

function readFilter(field: RegisteredField, draft: FilterDraft): FieldFilter | null {
  const { op, value } = draft;
  switch (op) {
    case "has-value":
    case "no-value":
      return { op };
    case "equals":
    case "contains":
      return { op, value };
    case "in":
      return { op, values: draft.choices };
    case "is":
      return { op, value: value === "true" };
    default: {
      const filter = { op, value: value === "" ? Number.NaN : Number(value) };
      return isValidFieldFilter(field, filter) ? filter : null;
    }
  }
}

export function useSidebarFields<RowType extends Row>(getRows: () => readonly RowType[]) {
  const registered = useKiroshiRegistry().contributions("thread-field");
  const suspendedFields = useSuspendedContributions("thread-field");
  const { suspendedByPlugin } = useKiroshiActivationState();
  const activation = getKiroshiActivation();
  const rows = registered.length > 0 ? getRows() : [];
  const threads = rows.length > 0 ? rows.map(asRef) : noThreads;
  const currentHosts = useRef(new Map<RegisteredField, HostedField>());
  const [hosts, setHosts] = useState(noFields);
  const currentThreads = useRef(noThreads);

  useEffect(() => {
    const mounted = currentHosts.current;
    return () => {
      const old = [...mounted.values()];
      mounted.clear();
      for (const field of old) field.dispose();
    };
  }, []);
  useEffect(() => {
    const mounted = currentHosts.current;
    const publish = () => setHosts(new Map(mounted));
    const previousThreads = currentThreads.current;
    const scopeChanged = previousThreads.length !== threads.length ||
      previousThreads.some((thread, index) => {
        const current = threads[index];
        return thread.environmentId !== current?.environmentId || thread.threadId !== current?.threadId;
      });
    if (scopeChanged) currentThreads.current = threads;

    let changed = false;
    for (const [registration, field] of mounted) {
      if (!registered.includes(registration)) {
        mounted.delete(registration);
        field.dispose();
        changed = true;
      } else if (scopeChanged) {
        field.update(threads);
      }
    }
    for (const registration of registered) {
      if (mounted.has(registration)) continue;
      const notify = () => {
        if (mounted.has(registration)) publish();
      };
      const host = hostThreadField(registration, {
        threads,
        onValues: notify,
        onStateChange: notify,
        callOperation: (operation, options) => activation.callOperation(registration.pluginId, operation, options),
        activeTargets: () => activation.activeTargets(registration.pluginId),
        onActiveTargetsChange: (listener) => activation.onActiveTargetsChange(registration.pluginId, listener),
        getSettings: () => activation.pluginSettings(registration.pluginId),
        onSettingsChange: (listener) => activation.onPluginSettingsChange(registration.pluginId, listener),
      });
      const initialSuspension = suspendedByPlugin[registration.pluginId]?.reason ?? null;
      if (initialSuspension !== null) host.suspend(initialSuspension);
      mounted.set(registration, host);
      changed = true;
    }
    if (changed) publish();
  }, [registered, threads]);

  useEffect(() => {
    const mounted = currentHosts.current;
    for (const [registration, host] of mounted) {
      const reason = suspendedByPlugin[registration.pluginId]?.reason ?? null;
      if (reason !== null) {
        if (host.state.status !== "unavailable" || host.state.reason !== reason) {
          host.suspend(reason);
        }
      } else if (host.state.status === "unavailable") {
        host.resume();
      }
    }
  }, [suspendedByPlugin]);

  const [hiddenIds, setHiddenIds] = useState<readonly string[]>([]);
  const [groupId, setGroupId] = useState("");
  const [draft, setDraft] = useState<FilterDraft>({ id: "", op: "has-value", value: "", choices: [] });
  const group = registered.find((field) => field.qualifiedId === groupId && field.capabilities.includes("group"));
  const filter = registered.find((field) => field.qualifiedId === draft.id && field.capabilities.includes("filter"));
  const groupHost = group && hosts.get(group);
  const filterHost = filter && hosts.get(filter);
  const query = filter && readFilter(filter, draft);
  const filtering = filterHost?.state.status === "mounted" && Boolean(query);
  const matching = filterHost && query ? filterHostedField(filterHost, threads, query) : threads;
  const groups = groupHost ? groupHostedField(groupHost, matching) : null;
  const rowsByKey = groups || filtering ? new Map(rows.map((row) => [threadKey(asRef(row)), row])) : null;
  const grouped = rowsByKey && groups?.map((result) => ({
    key: result.key,
    label: result.label,
    rows: result.threads.map((ref) => rowsByKey.get(threadKey(ref))!),
  }));
  const shown = grouped ? grouped.flatMap((result) => result.rows) : rowsByKey
    ? matching.map((ref) => rowsByKey.get(threadKey(ref))!) : rows;
  const matchingKeys = filtering ? new Set(matching.map(threadKey)) : null;
  const displays = registered.flatMap((field) => {
    const host = hosts.get(field);
    return field.capabilities.includes("display") && !hiddenIds.includes(field.qualifiedId) && host?.state.status === "mounted" ? [host] : [];
  });
  const values = (row: Row) => displays.length === 0 ? undefined : displays.flatMap((host) => {
    const value = fieldDisplayText(host.field, host.value(asRef(row)));
    return value === null ? [] : [{ id: host.field.qualifiedId, title: host.field.title, value }];
  });

  const controls = registered.length > 0 || suspendedFields.length > 0 ? (
    <details className="px-2 text-sm" data-kiroshi-field-controls="">
      <summary className="min-h-6 cursor-pointer">Thread fields</summary>
      <div className="space-y-2 pb-2">
        {registered.some((field) => field.capabilities.includes("display")) ? (
          <fieldset>
            <legend>Display</legend>
            {registered.filter((field) => field.capabilities.includes("display")).map((field) => (
              <label key={field.qualifiedId} className="flex min-h-6 items-center gap-2">
                <input
                  type="checkbox"
                  checked={!hiddenIds.includes(field.qualifiedId)}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked;
                    setHiddenIds((ids) => checked ? ids.filter((id) => id !== field.qualifiedId) : [...ids, field.qualifiedId]);
                  }}
                />
                {field.title}
              </label>
            ))}
          </fieldset>
        ) : null}
        {registered.some((field) => field.capabilities.includes("group")) ? (
          <label className="block">
            Group by field
            <select className="block min-h-6 w-full rounded border border-border bg-background"
              value={group?.qualifiedId ?? ""} onChange={(event) => setGroupId(event.currentTarget.value)}>
              <option value="">Stock grouping</option>
              {registered.filter((field) => field.capabilities.includes("group")).map((field) => (
                <option key={field.qualifiedId} value={field.qualifiedId}>{field.title}</option>
              ))}
            </select>
          </label>
        ) : null}
        {registered.some((field) => field.capabilities.includes("filter")) ? (
          <label className="block">
            Filter by field
            <select className="block min-h-6 w-full rounded border border-border bg-background"
              value={filter?.qualifiedId ?? ""} onChange={(event) => setDraft({ id: event.currentTarget.value, op: "has-value", value: "", choices: [] })}>
              <option value="">No field filter</option>
              {registered.filter((field) => field.capabilities.includes("filter")).map((field) => (
                <option key={field.qualifiedId} value={field.qualifiedId}>{field.title}</option>
              ))}
            </select>
          </label>
        ) : null}
        {filter ? (
          <>
            <label className="block">
              Filter condition
              <select className="block min-h-6 w-full rounded border border-border bg-background"
                value={draft.op} onChange={(event) => {
                  const op = fieldFilterOperators(filter).find((item) => item === event.currentTarget.value);
                  if (op) setDraft({ ...draft, op, value: op === "is" ? "true" : "", choices: [] });
                }}>
                {fieldFilterOperators(filter).map((op) => <option key={op} value={op}>{labels[op]}</option>)}
              </select>
            </label>
            <FilterValue field={filter} draft={draft} change={setDraft} />
          </>
        ) : null}
        {registered.map((field) => {
          const host = hosts.get(field);
          if (!host) return null;
          const message = contributionMessage(host.state);
          return message ? (
            <div key={field.qualifiedId} role="status">
              {field.title} · {message}
              {host.state.status === "failed" ? (
                <button className="ml-2 min-h-6 underline" type="button" onClick={() => host.retry()}>Retry</button>
              ) : null}
            </div>
          ) : null;
        })}
        {suspendedFields.map((item) => (
          <div
            key={item.qualifiedId}
            role="status"
            data-kiroshi-suspended={item.qualifiedId}
            data-kiroshi-unavailable={item.reason}
          >
            {item.title} · {contributionMessage({ status: "unavailable", reason: item.reason })}
          </div>
        ))}
      </div>
    </details>
  ) : null;

  return {
    controls,
    groups: grouped,
    shown,
    filtering,
    keeps: (row: Row) => matchingKeys?.has(threadKey(asRef(row))) ?? true,
    values,
  };
}

function FilterValue({ field, draft, change }: {
  readonly field: RegisteredField;
  readonly draft: FilterDraft;
  readonly change: (draft: FilterDraft) => void;
}) {
  const control = "block min-h-6 w-full rounded border border-border bg-background";
  if (draft.op === "has-value" || draft.op === "no-value") return null;
  if (draft.op === "is") {
    return (
      <label className="block">
        Filter value
        <select className={control} value={draft.value} onChange={(event) => change({ ...draft, value: event.currentTarget.value })}>
          <option value="true">Yes</option>
          <option value="false">No</option>
        </select>
      </label>
    );
  }
  if (draft.op === "in") {
    return (
      <fieldset>
        <legend>Filter values</legend>
        {field.choices?.map((choice) => (
          <label className="flex min-h-6 items-center gap-2" key={choice.value}>
            <input type="checkbox" checked={draft.choices.includes(choice.value)} onChange={(event) => change({
              ...draft,
              choices: event.currentTarget.checked ? [...draft.choices, choice.value] : draft.choices.filter((value) => value !== choice.value),
            })} />
            {choice.label}
          </label>
        ))}
      </fieldset>
    );
  }
  return (
    <label className="block">
      Filter value
      <input className={control} type={field.valueType === "number" ? "number" : "text"} step="any"
        value={draft.value} onChange={(event) => change({ ...draft, value: event.currentTarget.value })} />
    </label>
  );
}

export type SidebarFieldValue = { readonly id: string; readonly title: string; readonly value: string };

export function SidebarFieldValues({ values }: { readonly values: readonly SidebarFieldValue[] | undefined }) {
  return values?.map(({ id, title, value }) => (
    <span key={id} data-kiroshi-field={id} className="max-w-[8rem] shrink-0 truncate text-xs text-sidebar-muted-foreground" title={`${title} · ${value}`}>
      <span className="sr-only">{title} </span>
      {value}
    </span>
  )) ?? null;
}
