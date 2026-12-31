export interface ConnectionTitle {
  readonly name: string;
  readonly title: string;
}

export function accessText(access: string, pluginId: string, connections?: readonly ConnectionTitle[]): string;
export function useLines(plugin: { readonly uses: readonly string[]; readonly pluginId: string; readonly connections?: readonly ConnectionTitle[] }): string[];
