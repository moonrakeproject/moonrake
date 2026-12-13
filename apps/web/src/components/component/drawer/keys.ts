export interface SettingsTabKeyArgs {
  component: {
    name: string;
    status?: {
      observedGeneration?: number;
    };
  };
  stagedVersionKey: string;
}

/** Build the React key for SettingsTab so local form state resets on spec updates. */
function settingsTab({
  component,
  stagedVersionKey,
}: SettingsTabKeyArgs): string {
  return `${component.name}-${component.status?.observedGeneration ?? 0}-${stagedVersionKey}`;
}

export const drawerKeys = { settingsTab };
