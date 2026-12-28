// Rules for a setting's value that the Controller shares with the settings fields it serves.
/** Checked email and URI formats, or a taller control for unrestricted multiline text. */
export type StringFormat = "email" | "uri" | "multiline";

export const FORMAT_RULES: Readonly<Partial<Record<StringFormat, { readonly pattern: RegExp; readonly name: string }>>> = {
  email: { pattern: /^[^\s@]+@[^\s@]+$/u, name: "an email address" },
  uri: { pattern: /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/u, name: "an address with its scheme, such as https://example.com" },
};

/** The expression a whole value has to match. */
export const wholeValue = (pattern: string): RegExp => new RegExp(`^(?:${pattern})$`, "u");

/** Whether a form counts a value as not filled in. */
export const isEmptyValue = (value: unknown): boolean => value === undefined || value === null || value === "" || (typeof value === "object" && Object.keys(value).length === 0);
