export interface ModelOption {
  id: string;
  label: string;
}

export function filterModels(models: readonly ModelOption[], query: string): ModelOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...models];
  return models.filter((m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q));
}

// A saved value outside the catalog is kept as typed and flagged.
export function describeModel(models: readonly ModelOption[], value: string | undefined): { text: string; inCatalog: boolean } {
  if (!value) return { text: "", inCatalog: true };
  const hit = models.find((m) => m.id === value);
  return hit ? { text: hit.label, inCatalog: true } : { text: value, inCatalog: false };
}

// The model the typed text names, by id first, then by id or label in any case.
export function exactModel(models: readonly ModelOption[], query: string): ModelOption | undefined {
  const q = query.trim();
  const lower = q.toLowerCase();
  return (
    models.find((m) => m.id === q) ??
    models.find((m) => m.id.toLowerCase() === lower || m.label.toLowerCase() === lower)
  );
}

// Offered when the typed text does not name a catalog model.
export function customCandidate(models: readonly ModelOption[], query: string): string | null {
  const q = query.trim();
  return q && !exactModel(models, q) ? q : null;
}

// What typed text stands for when no suggestion was picked.
export function commitText(models: readonly ModelOption[], query: string): string {
  return exactModel(models, query)?.id ?? query.trim();
}

export interface ModelChoice {
  key: string;
  label: string;
  hint?: string;
  value: string | undefined;
}

const modelChoice = (m: ModelOption): ModelChoice => ({
  key: `model:${m.id}`,
  label: m.label,
  hint: m.id === m.label ? undefined : m.id,
  value: m.id,
});

// While searching, the first entry is what the typed text stands for.
export function pickerChoices(models: readonly ModelOption[], query: string, value: string | undefined): ModelChoice[] {
  if (!query.trim()) {
    const kept = value && !models.some((m) => m.id === value) ? [{ key: "custom", label: `Keep "${value}"`, value }] : [];
    return [{ key: "default", label: "Provider default", value: undefined }, ...kept, ...models.map(modelChoice)];
  }
  const exact = exactModel(models, query);
  const rest = filterModels(models, query).filter((m) => m !== exact);
  const custom = customCandidate(models, query);
  const first = exact ? modelChoice(exact) : { key: "custom", label: `Use "${custom}" as model id`, value: custom! };
  return [first, ...rest.map(modelChoice)];
}

export function initialChoice(choices: readonly ModelChoice[], value: string | undefined): number {
  return Math.max(0, choices.findIndex((c) => c.value === value));
}
