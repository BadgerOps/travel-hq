import type { ChecklistItem } from "../api/types.js";

export type PackingTemplate = {
  id: string;
  name: string;
  items: readonly string[];
};

export const PACKING_TEMPLATES: readonly PackingTemplate[] = [
  {
    id: "essentials",
    name: "Essentials",
    items: [
      "Pack passports & IDs",
      "Phone chargers & power bank",
      "Medications & prescriptions",
      "Confirm flight check-in",
      "Download offline maps & boarding passes",
      "Travel insurance details",
    ],
  },
  {
    id: "international",
    name: "International",
    items: [
      "Check passport expiration (6+ months)",
      "Verify visa or entry requirements",
      "Notify bank of travel dates",
      "Pack universal power adapter",
      "Set up international eSIM or roaming",
    ],
  },
  {
    id: "beach",
    name: "Beach",
    items: [
      "Reef-safe sunscreen",
      "Swimsuits & cover-ups",
      "Sunglasses & sun hat",
      "Beach towels & sandals",
      "Waterproof phone pouch",
    ],
  },
  {
    id: "cold-weather",
    name: "Cold Weather",
    items: [
      "Insulated winter coat",
      "Thermal base layers",
      "Warm hat, gloves & scarf",
      "Waterproof boots",
      "Lip balm & moisturizer",
    ],
  },
];

/**
 * Returns template labels not already present in `existingItems` (matched by
 * trimmed lowercase label), preserving template order and deduplicating within
 * the template itself.
 */
export function missingTemplateLabels(
  template: PackingTemplate,
  existingItems: readonly Pick<ChecklistItem, "label">[],
): string[] {
  const seen = new Set(existingItems.map((item) => item.label.trim().toLowerCase()));
  const result: string[] = [];
  for (const raw of template.items) {
    const label = raw.trim();
    const key = label.toLowerCase();
    if (!label || seen.has(key)) continue;
    seen.add(key);
    result.push(label);
  }
  return result;
}
