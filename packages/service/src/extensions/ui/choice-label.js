/** Give a declared choice such as "on-thread-open" words without changing what the form saves. */
export function choiceLabel(value, choices) {
  if (value === undefined) return "Not set";
  if (typeof value === "boolean") return value ? "On" : "Off";
  if (typeof value !== "string") return JSON.stringify(value);
  if (!choices?.includes(value) || !/^[a-z]+(?:-[a-z]+)+$/u.test(value)) return value;
  const label = value[0].toUpperCase() + value.slice(1).replaceAll("-", " ");
  return choices.includes(label) ? value : label;
}
