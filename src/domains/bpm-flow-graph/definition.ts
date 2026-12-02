import type { ResourceRecord } from "../../resource/core/client.js";

/** Definition identity ignores surrounding whitespace but remains case-sensitive. */
export function definitionName(name: string): string {
  return name.trim();
}

export function sameDefinitionName(value: unknown, expected: string): boolean {
  return typeof value === "string" && definitionName(value) === definitionName(expected);
}

export function definitionsNamed(
  definitions: readonly ResourceRecord[],
  name: string
): ResourceRecord[] {
  return definitions.filter((definition) => sameDefinitionName(definition.name, name));
}
