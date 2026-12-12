export interface UserHidePreferences {
  readonly hiddenPanels: readonly string[];
  readonly hiddenComponentTypes: readonly string[];
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface LoadPreferencesArgs {
  user: string;
  storage?: StorageLike | null;
}

export interface SavePreferencesArgs {
  user: string;
  prefs: UserHidePreferences;
  storage?: StorageLike | null;
}

export interface TogglePanelPreferenceArgs {
  user: string;
  plugin: string;
  panelId: string;
  storage?: StorageLike | null;
}

export interface ToggleComponentTypePreferenceArgs {
  user: string;
  plugin: string;
  componentType: string;
  storage?: StorageLike | null;
}

export interface ResetPreferencesArgs {
  user: string;
  storage?: StorageLike | null;
}

export const EMPTY_PREFS: UserHidePreferences = {
  hiddenPanels: [],
  hiddenComponentTypes: [],
};

const listeners = new Set<() => void>();

export function subscribePreferenceListeners(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function defaultPreferenceStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function storageKey(user: string): string {
  return `moonrake.prefs.${user}`;
}

function panelKey(plugin: string, panelId: string): string {
  return `${plugin}/${panelId}`;
}

function componentTypeKey(plugin: string, componentType: string): string {
  return `${plugin}/${componentType}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique = new Set<string>();
  for (const item of value) {
    if (typeof item === "string" && item.trim() !== "") {
      unique.add(item);
    }
  }
  return Array.from(unique).sort();
}

function load({ user, storage }: LoadPreferencesArgs): UserHidePreferences {
  if (!user) return EMPTY_PREFS;
  const store = storage === undefined ? defaultPreferenceStorage() : storage;
  if (!store) return EMPTY_PREFS;
  try {
    const raw = store.getItem(storageKey(user));
    if (!raw) return EMPTY_PREFS;
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) return EMPTY_PREFS;
    return {
      hiddenPanels: normalizeStringList(parsed.hiddenPanels),
      hiddenComponentTypes: normalizeStringList(parsed.hiddenComponentTypes),
    };
  } catch {
    return EMPTY_PREFS;
  }
}

function save({
  user,
  prefs,
  storage,
}: SavePreferencesArgs): UserHidePreferences {
  const normalized: UserHidePreferences = {
    hiddenPanels: normalizeStringList(prefs.hiddenPanels),
    hiddenComponentTypes: normalizeStringList(prefs.hiddenComponentTypes),
  };
  if (!user) return normalized;
  const store = storage === undefined ? defaultPreferenceStorage() : storage;
  if (!store) return normalized;
  try {
    store.setItem(storageKey(user), JSON.stringify(normalized));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
  if (storage === undefined) {
    emitChange();
  }
  return normalized;
}

function toggleKey(list: readonly string[], key: string): string[] {
  if (list.includes(key)) {
    return list.filter((item) => item !== key);
  }
  return [...list, key];
}

function togglePanel({
  user,
  plugin,
  panelId,
  storage,
}: TogglePanelPreferenceArgs): UserHidePreferences {
  const current = load({ user, storage });
  const key = panelKey(plugin, panelId);
  return save({
    user,
    storage,
    prefs: {
      ...current,
      hiddenPanels: toggleKey(current.hiddenPanels, key),
    },
  });
}

function toggleComponentType({
  user,
  plugin,
  componentType,
  storage,
}: ToggleComponentTypePreferenceArgs): UserHidePreferences {
  const current = load({ user, storage });
  const key = componentTypeKey(plugin, componentType);
  return save({
    user,
    storage,
    prefs: {
      ...current,
      hiddenComponentTypes: toggleKey(current.hiddenComponentTypes, key),
    },
  });
}

function resetPanels({
  user,
  storage,
}: ResetPreferencesArgs): UserHidePreferences {
  const current = load({ user, storage });
  return save({
    user,
    storage,
    prefs: {
      ...current,
      hiddenPanels: [],
    },
  });
}

function resetComponentTypes({
  user,
  storage,
}: ResetPreferencesArgs): UserHidePreferences {
  const current = load({ user, storage });
  return save({
    user,
    storage,
    prefs: {
      ...current,
      hiddenComponentTypes: [],
    },
  });
}

function resetAll({ user, storage }: ResetPreferencesArgs): UserHidePreferences {
  return save({
    user,
    storage,
    prefs: EMPTY_PREFS,
  });
}

export const preferences = {
  storageKey,
  panelKey,
  componentTypeKey,
  load,
  save,
  togglePanel,
  toggleComponentType,
  resetPanels,
  resetComponentTypes,
  resetAll,
};
