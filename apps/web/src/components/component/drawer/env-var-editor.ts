export interface ResolveEffectiveRefComponentArgs {
  refComponent: string;
  otherComponents: readonly { name: string }[];
}

/**
 * Derive the effective component reference target from the current selection
 * and available sibling components, falling back to the first available
 * component when the selection is empty or no longer present.
 */
function resolveEffectiveRefComponent({
  refComponent,
  otherComponents,
}: ResolveEffectiveRefComponentArgs): string {
  if (refComponent && otherComponents.some((c) => c.name === refComponent)) {
    return refComponent;
  }
  return otherComponents[0]?.name ?? "";
}

export const envVarEditor = { resolveEffectiveRefComponent };
