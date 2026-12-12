export interface SettingsMigration {
  readonly from: number;
  readonly to: number;
  readonly up: (
    settings: Record<string, unknown>,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
}

export const migrations: Record<string, readonly SettingsMigration[]> = {};
