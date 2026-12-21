export type MetadataFieldStatus = "disabled" | "missing";

export function getMetadataFieldStatus(
  fields: ReadonlyMap<string, { enabled?: boolean }> | undefined,
  fieldId: string,
): MetadataFieldStatus | undefined {
  // An unavailable dictionary is not evidence of a deleted field.
  if (!fields) return undefined;
  const field = fields.get(fieldId);
  if (!field) return "missing";
  if (field.enabled === false) return "disabled";
}
