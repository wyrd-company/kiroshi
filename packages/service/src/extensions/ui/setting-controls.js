// A control for each kind of setting, made from the setting's schema. T3 Code's Settings page has the same
// kinds and says the same. A control says what is wrong beside the input that is wrong.
import { choiceLabel } from "./choice-label.js";
import { h, icon } from "./dom.js";

/** What a control holds while its text is no value, such as letters in a number or an entry without a name. */
export const UNREADABLE = Symbol("unreadable");

const isScalar = (type) => ["string", "number", "integer"].includes(type);
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const written = (value) => (typeof value === "string" ? value : JSON.stringify(value));
export const same = (a, b) => a === b || (![a, b].includes(UNREADABLE) && JSON.stringify(a) === JSON.stringify(b));

/** The formats that the Controller checks, by its own expressions. */
const FORMATS = {
  email: { pattern: /^[^\s@]+@[^\s@]+$/u, ask: "Enter an email address, such as name@example.com." },
  uri: { pattern: /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/u, ask: "Enter an address with its scheme, such as https://example.com." },
};

/** What keeps the Controller from accepting a value, or null. It leaves out what a control cannot hold. */
export function problemWith({ type, minimum, maximum, minLength, maxLength, minItems, maxItems, format, pattern, patternHint }, value) {
  if (value === UNREADABLE) return type === "integer" ? "Enter a whole number." : "Enter a number.";
  if (typeof value === "number") {
    if (value < minimum) return `Enter ${minimum} or more.`;
    if (value > maximum) return `Enter ${maximum} or less.`;
  }
  if (typeof value === "string") {
    if (value.length < minLength) return `Enter at least ${minLength} characters.`;
    if (value.length > maxLength) return `Enter at most ${maxLength} characters.`;
    if (FORMATS[format]?.pattern.test(value) === false) return FORMATS[format].ask;
    if (pattern !== undefined && !new RegExp(`^(?:${pattern})$`, "u").test(value)) return patternHint ?? "This does not have the form it needs.";
  }
  if (Array.isArray(value)) {
    if (value.length < minItems) return `Add items until there are at least ${minItems}.`;
    if (value.length > maxItems) return `Remove items until there are at most ${maxItems}.`;
  }
  return null;
}

/** What people read about a setting before they fill it in. */
export function hintOf({ description, minimum, maximum, minLength, maxLength, minItems, maxItems, patternHint }) {
  const range = (min, max, unit) => {
    const counted = unit ? ` ${unit}${(max ?? min) === 1 ? "" : "s"}` : "";
    if (min !== undefined && max !== undefined) return `${min} to ${max}${counted}.`;
    if (min !== undefined) return `At least ${min}${counted}.`;
    return max !== undefined && `At most ${max}${counted}.`;
  };
  return [description, range(minimum, maximum) || range(minLength, maxLength, "character") || range(minItems, maxItems, "item"), patternHint].filter(Boolean).join(" ");
}

/** A value in words, a line for each entry or item. One of another kind than the schema says, because the setting changed meanwhile, is shown as it is. */
export function linesOf(schema, value) {
  const kind = kindOf(schema);
  if (kind === entriesControl && isRecord(value)) return Object.entries(value).map(([key, text]) => `${key}: ${choiceLabel(text)}`);
  if (kind === groupsControl && Array.isArray(value) && value.every(isRecord)) return value.map((item) => Object.entries(item).map(([key, member]) => `${schema.items.properties[key]?.title ?? key}: ${choiceLabel(member, schema.items.properties[key]?.enum)}`).join(", "));
  return kind === listControl && Array.isArray(value) ? value.map((item) => choiceLabel(item, schema.items.enum)) : [choiceLabel(value, schema.enum)];
}

/**
 * The line that says what is wrong with an input. `say` answers the input while it is wrong, for the focus. A
 * button that has the focus for its rows is itself not wrong. `refuse` says what the Controller did not accept:
 * `check` goes on saying that until `typed`, also when the page finds nothing wrong itself.
 */
function problemOf(id, input, isButton = false) {
  const line = h("p", { class: "problem tone-error", id: `${id}-problem`, role: "alert" });
  let refusal = null;
  function say(why) {
    line.replaceChildren(...(why ? [why] : []));
    if (why && !isButton) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
    return why ? input : null;
  }
  return { line, say, refuse: (why) => say((refusal = why)), check: (why) => say(why ?? refusal), typed: () => void (refusal = null) };
}

const described = (id, by) => [by, `${id}-problem`].filter(Boolean).join(" ");
/** A button inside a form. `more` says to a screen reader what it is about, which is beside it for everybody else. */
export const small = (label, more, attributes) => h("button", { type: "button", class: "btn btn-small", ...attributes }, label, h("span", { class: "visually-hidden" }, " ", more));

/** An input for text or a number. `whyNot` says what is wrong with what it holds, and `attributes` are more of its own. */
export function textControl({ id, schema, value, by, whyNot = (now) => problemWith(schema, now), attributes: own = {}, changed = () => {} }) {
  const { type, format, pattern } = schema;
  const isNumber = type !== "string";
  // Spaces around a value with a form of its own come from pasting it.
  const isTrimmed = isNumber || format !== undefined || pattern !== undefined;
  const read = () => {
    const text = isTrimmed ? input.value.trim() : input.value;
    if (text === "") return undefined;
    if (!isNumber) return text;
    const number = Number(text);
    return Number.isFinite(number) && (type === "number" || Number.isInteger(number)) ? number : UNREADABLE;
  };
  const check = () => problem.check(whyNot(read()));
  const attributes = {
    id,
    autocomplete: "off",
    spellcheck: isTrimmed && "false",
    "aria-describedby": described(id, by),
    oninput() {
      problem.typed();
      if (input.getAttribute("aria-invalid")) check();
      changed(read());
    },
    // An empty one is not wrong before the person says that they are done.
    onblur: () => void (read() !== undefined && check()),
  };
  const input = format === "multiline" ? h("textarea", { ...attributes, rows: "3" }) : h("input", { ...attributes, type: "text", inputmode: isNumber ? "decimal" : { email: "email", uri: "url" }[format], ...own });
  input.value = value === undefined ? "" : written(value);
  const problem = problemOf(id, input);
  return { element: h("div", {}, input, problem.line), input, read, check, say: problem.say, refuse: problem.refuse };
}

function choiceControl({ id, schema: { enum: choices }, value, by, none = "Not set", changed }) {
  const read = () => (input.value === "" ? undefined : choices[Number(input.value)]);
  const input = h("select", { id, "aria-describedby": described(id, by), onchange: () => (problem.say(null), changed(read())) }, h("option", { value: "" }, none), choices.map((choice, index) => h("option", { value: String(index) }, choiceLabel(choice, choices))));
  const index = choices.findIndex((choice) => same(choice, value));
  input.value = index === -1 ? "" : String(index);
  const problem = problemOf(id, input);
  return { element: h("div", {}, input, problem.line), input, read, check: () => problem.say(null), say: problem.say, refuse: problem.refuse };
}

function toggleControl({ id, label, value, by, changed }) {
  const state = h("span", {});
  const clear = small("Clear", label, {
    class: "btn-quiet",
    onclick() {
      input.checked = false;
      show(undefined);
      problem.say(null);
      changed(undefined);
      input.focus();
    },
  });
  function show(now) {
    state.replaceChildren(now === undefined ? "Not set" : choiceLabel(now));
    clear.hidden = now === undefined;
  }
  const input = h("input", {
    type: "checkbox",
    id,
    checked: value === true,
    "aria-describedby": described(id, by),
    onchange() {
      show(input.checked);
      problem.say(null);
      changed(input.checked);
    },
  });
  const problem = problemOf(id, input);
  show(value);
  return { element: h("div", {}, h("div", { class: "switch" }, h("label", { class: "toggle" }, input, state), clear), problem.line), input, check: () => problem.say(null), say: problem.say, refuse: problem.refuse };
}

/** Items in their own order: known ones, and On and Off, are chosen, others typed. */
function listControl({ id, label, schema, value, by, changed }) {
  const { type, enum: choices = type === "boolean" ? [true, false] : undefined } = schema.items;
  // No list until something is added or removed: that is not the same as an empty one.
  let items = Array.isArray(value) ? value : undefined;
  const list = h("ul", { class: "chips", "aria-label": label });
  const draft = (choices ? choiceControl : textControl)({ id, schema: { type, enum: choices }, by, none: "Choose an item", changed: (typed) => changed(typed === undefined ? items : UNREADABLE) });
  const { input } = draft;
  const problem = problemOf(`${id}-list`, input);
  function put(next) {
    items = next;
    draw();
    problem.say(null);
    changed(draft.read() === undefined ? items : UNREADABLE);
  }
  function draw() {
    // Items can repeat, so each is removed by its place.
    list.replaceChildren(...(items ?? []).map((item, at) => h("li", {}, h("span", {}, choiceLabel(item, choices)), h("button", { type: "button", class: "chip-remove", "aria-label": `Remove ${choiceLabel(item, choices)}`, onclick: () => (put(items.filter((_, index) => index !== at)), input.focus()) }, icon("close")))));
    list.hidden = !items?.length;
  }
  function add() {
    const item = draft.read();
    if (item === undefined || item === UNREADABLE) return draft.say(item === undefined ? (choices ? "Choose a value to add." : "Enter a value to add.") : problemWith({ type }, item));
    input.value = "";
    draft.say(null);
    put([...(items ?? []), item]);
    return input.focus();
  }
  // In a form, Enter would save instead.
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || choices) return;
    event.preventDefault();
    add();
  });
  draw();
  return {
    element: h("div", { role: "group", "aria-labelledby": `${id}-label` }, list, h("label", { for: id }, "Add an item"), h("div", { class: "adder" }, draft.element, small([icon("add"), "Add"], `to ${label}`, { onclick: add })), problem.line),
    input,
    isGroup: true,
    check: () => (draft.read() === undefined ? problem.say(problemWith(schema, items)) : draft.say("Choose Add, or leave this empty.")),
    say: problem.say,
    refuse: problem.refuse,
  };
}

/** What the rows of an editor share: adding one, removing one, and what they hold together. */
function rowsControl({ id, label, by, add: [adds, one], makeRow, start, read, changed, whyNot = () => null }) {
  const rows = [];
  let count = 0;
  const list = h("div", { class: "setting-rows" });
  function update() {
    problem.say(null);
    changed(read(rows));
  }
  function append(value) {
    count += 1;
    const row = makeRow(value, `${id}-${count}`, update, rows);
    row.element.append(
      small([icon("close"), one], row.name, {
        onclick() {
          rows.splice(rows.indexOf(row), 1);
          row.element.remove();
          rows.forEach((other, index) => other.number?.(index + 1));
          update();
          button.focus();
        },
      }),
    );
    rows.push(row);
    list.append(row.element);
    row.number?.(rows.length);
    return row;
  }
  // A row that nobody has filled in counts, so that it is neither saved nor lost without a word.
  const button = small([icon("add"), adds], `to ${label}`, { id, "aria-describedby": `${id}-problem`, onclick: () => (append().input.focus(), update()) });
  const problem = problemOf(id, button, true);
  for (const value of start) append(value);
  return {
    element: h("div", { role: "group", "aria-labelledby": `${id}-label`, "aria-describedby": by }, list, button, problem.line),
    input: button,
    isGroup: true,
    check: () => rows.map((row) => row.check()).find(Boolean) ?? problem.say(whyNot(read(rows))),
    say: problem.say,
    refuse: problem.refuse,
  };
}

/** Text that belongs to a name, as rows of two inputs. */
function entriesControl({ id, label, by, schema: { entries }, value, changed }) {
  const text = { type: "string", format: entries.value.format };
  return rowsControl({
    id,
    label,
    by,
    add: ["Add an entry", "Remove"],
    start: isRecord(value) ? Object.entries(value) : [],
    changed,
    read(rows) {
      const names = rows.map(({ entry }) => entry[0]);
      if (names.includes("") || new Set(names).size < names.length) return UNREADABLE;
      return Object.fromEntries(rows.map(({ entry }) => entry));
    },
    makeRow(start = ["", ""], rowId, update, rows) {
      /** What the row holds. An input changes it only once somebody types, so that the rest is sent back as it was. */
      const entry = [...start];
      const name = h("span", {});
      const isTaken = () => rows.some((other) => other !== row && other.entry[0] === entry[0]);
      const rename = () => name.replaceChildren(`${entry[0] || "new entry"} from ${label}`);
      const row = {
        entry,
        name,
        key: textControl({
          id: `${rowId}-key`,
          schema: { type: "string" },
          value: start[0],
          whyNot: () => (entry[0] === "" ? `Enter a value for “${entries.key.title}”.` : isTaken() ? "Use a different name. This one is already in the list." : null),
          changed: (now = "") => ((entry[0] = now.trim()), rename(), update()),
        }),
        // Text without a form may be empty. Any other needs what the Controller accepts.
        text: textControl({ id: `${rowId}-value`, schema: text, value: start[1], whyNot: (now = "") => problemWith(text, now), changed: (now = "") => ((entry[1] = now), update()) }),
        check: () => row.key.check() ?? row.text.check(),
      };
      rename();
      row.input = row.key.input;
      row.element = h("div", { class: "entry" }, h("div", {}, h("label", { for: `${rowId}-key` }, entries.key.title), row.key.element), h("div", {}, h("label", { for: `${rowId}-value` }, entries.value.title), row.text.element));
      return row;
    },
  });
}

/** A list whose items have members, as a group of inputs for each item. */
function groupsControl({ id, label, by, schema, value, changed }) {
  const members = Object.entries(schema.items.properties);
  const isEmpty = (item) => Object.keys(item).length === 0;
  return rowsControl({
    id,
    label,
    by,
    add: ["Add an item", "Remove item"],
    start: Array.isArray(value) ? value : [],
    changed,
    read: (rows) => (rows.some(({ item }) => Object.values(item).includes(UNREADABLE)) ? UNREADABLE : rows.map(({ item }) => ({ ...item }))),
    whyNot: (items) => problemWith(schema, items),
    makeRow(start, rowId, update) {
      const item = { ...start };
      const title = h("legend", {});
      const controls = members.map(([member, rules]) => {
        const memberId = `${rowId}-${member}`;
        const hint = hintOf(rules);
        const control = settingControl({
          id: memberId,
          label: rules.title ?? member,
          schema: rules,
          value: Object.hasOwn(item, member) ? item[member] : undefined,
          by: hint && `${memberId}-hint`,
          changed(next) {
            if (next === undefined) delete item[member];
            else item[member] = next;
            update();
          },
        });
        return { ...control, element: h("div", {}, h("label", { for: memberId }, rules.title ?? member), control.element, hint && h("span", { class: "hint", id: `${memberId}-hint` }, hint)) };
      });
      return {
        item,
        input: controls[0].input,
        element: h("fieldset", { class: "group" }, title, h("div", { class: "members" }, controls.map(({ element }) => element))),
        name: `from ${label}`,
        number: (number) => title.replaceChildren(`Item ${number}`),
        check: () => (isEmpty(item) && !(start && isEmpty(start)) ? controls[0].say("An item that says nothing is not saved. Fill it in, or remove it.") : controls.map((control) => control.check()).find(Boolean)),
      };
    },
  });
}

/** The one kind without a form: a setting whose plugin does not say what is in it. */
function jsonControl({ id, schema, value, by, changed }) {
  const isList = schema.type === "array";
  const read = () => {
    if (input.value.trim() === "") return undefined;
    try {
      const parsed = JSON.parse(input.value);
      return (isList ? Array.isArray(parsed) : isRecord(parsed)) ? parsed : UNREADABLE;
    } catch {
      return UNREADABLE;
    }
  };
  const check = () => {
    const now = read();
    return problem.check(now === UNREADABLE ? (isList ? "Enter a JSON array, such as [\"one\", \"two\"]." : "Enter a JSON object, such as { \"name\": \"value\" }.") : problemWith(schema, now));
  };
  const text = value === undefined ? "" : JSON.stringify(value, null, 2);
  const input = h("textarea", {
    id,
    class: "code-input",
    rows: String(Math.min(Math.max(text.split("\n").length, 4), 16)),
    autocomplete: "off",
    spellcheck: "false",
    "aria-describedby": described(id, by),
    oninput() {
      problem.typed();
      if (input.getAttribute("aria-invalid")) check();
      changed(read());
    },
    onblur: check,
  });
  input.value = text;
  const problem = problemOf(id, input);
  return { element: h("div", {}, input, problem.line), input, check, say: problem.say, refuse: problem.refuse };
}

function kindOf({ type, enum: choices, entries, items }) {
  if (choices) return choiceControl;
  if (type === "boolean") return toggleControl;
  if (isScalar(type)) return textControl;
  if (entries) return entriesControl;
  if (type === "array" && (items?.enum || items?.type === "boolean" || isScalar(items?.type))) return listControl;
  if (type === "array" && Object.keys(items?.properties ?? {}).length > 0) return groupsControl;
  return jsonControl;
}

const MANY = [listControl, entriesControl, groupsControl];
/** Whether a setting needs the whole width for its control. */
export const isWide = (schema) => schema.format === "multiline" || [...MANY, jsonControl].includes(kindOf(schema));
/** Whether a setting holds several values, and has to say when it holds none. */
export const isMany = (schema) => MANY.includes(kindOf(schema));

/**
 * The control for a setting. Its label is the element `<id>-label`, and `by` names what else describes it.
 * `changed` gets what it holds now: a value, undefined for none, or `UNREADABLE`.
 *
 * Answers its `element`, the `input` that takes the focus, `isGroup` when it has several, `check`, which
 * says what is wrong and answers the first input that is, `say`, which says something of the whole, and
 * `refuse`, which does it for the Controller.
 */
export const settingControl = (options) => kindOf(options.schema)(options);
