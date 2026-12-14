import { readFile } from "node:fs/promises";

export interface PromptTemplate {
  name: string;
  version: string;
  body: string;
}

/**
 * Prompt files start with a small header so every comment and usage record can
 * say exactly which prompt produced it:
 *
 *   ---
 *   name: review
 *   version: 1.0.0
 *   ---
 */
export function parsePrompt(text: string): PromptTemplate {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error("prompt file must start with a --- header containing name and version");
  const header = Object.fromEntries(
    match[1]!.split(/\r?\n/).map((line) => {
      const i = line.indexOf(":");
      return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
    }),
  );
  if (!header.name || !header.version) throw new Error("prompt header needs name and version");
  return { name: header.name, version: header.version, body: match[2]! };
}

export async function loadPrompt(path: string): Promise<PromptTemplate> {
  return parsePrompt(await readFile(path, "utf8"));
}

/**
 * Fills {{placeholders}}. Values that come from the pull request are untrusted:
 * the template wraps them in <untrusted> tags, and we strip anything that could
 * close those tags early.
 */
export function renderPrompt(template: PromptTemplate, vars: Record<string, string>): string {
  return template.body.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
    if (!(name in vars)) throw new Error(`prompt ${template.name} uses unknown placeholder {{${name}}}`);
    return neutralize(vars[name]!);
  });
}

export function neutralize(value: string): string {
  return value.replace(/<\/?untrusted[^>]*>/gi, "[tag removed]");
}
