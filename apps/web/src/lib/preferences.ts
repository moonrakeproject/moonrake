import { useCallback, useSyncExternalStore } from "react";
import { useMe } from "./auth";
import {
  defaultPreferenceStorage,
  EMPTY_PREFS,
  preferences,
  subscribePreferenceListeners,
  type UserHidePreferences,
} from "./preferences-store";

export {
  type LoadPreferencesArgs,
  preferences,
  type ResetPreferencesArgs,
  type SavePreferencesArgs,
  type StorageLike,
  type ToggleComponentTypePreferenceArgs,
  type TogglePanelPreferenceArgs,
  type UserHidePreferences,
} from "./preferences-store";

const snapshotCache = new Map<
  string,
  { raw: string | null; value: UserHidePreferences }
>();

function readCachedSnapshot(user: string): UserHidePreferences {
  if (!user) return EMPTY_PREFS;
  const store = defaultPreferenceStorage();
  if (!store) return EMPTY_PREFS;
  let raw: string | null;
  try {
    raw = store.getItem(preferences.storageKey(user));
  } catch {
    return EMPTY_PREFS;
  }
  const cached = snapshotCache.get(user);
  if (cached && cached.raw === raw) {
    return cached.value;
  }
  const value = preferences.load({ user, storage: store });
  snapshotCache.set(user, { raw, value });
  return value;
}

function subscribePreferences(
  user: string,
  onStoreChange: () => void,
): () => void {
  const unsubscribe = subscribePreferenceListeners(onStoreChange);
  const onStorage = (event: StorageEvent) => {
    if (
      !user ||
      event.key === preferences.storageKey(user) ||
      event.key === null
    ) {
      onStoreChange();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    unsubscribe();
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function useUserPreferences() {
  const me = useMe();
  const user = me?.user ?? "";

  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribePreferences(user, onStoreChange),
    [user],
  );
  const getSnapshot = useCallback(() => readCachedSnapshot(user), [user]);
  const prefs = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_PREFS);

  const isPanelHidden = useCallback(
    (plugin: string, panelId: string) =>
      prefs.hiddenPanels.includes(preferences.panelKey(plugin, panelId)),
    [prefs.hiddenPanels],
  );

  const isComponentTypeHidden = useCallback(
    (plugin: string, componentType: string) =>
      prefs.hiddenComponentTypes.includes(
        preferences.componentTypeKey(plugin, componentType),
      ),
    [prefs.hiddenComponentTypes],
  );

  const handleTogglePanel = useCallback(
    (plugin: string, panelId: string) => {
      if (!user) return;
      preferences.togglePanel({ user, plugin, panelId });
    },
    [user],
  );

  const handleToggleComponentType = useCallback(
    (plugin: string, componentType: string) => {
      if (!user) return;
      preferences.toggleComponentType({ user, plugin, componentType });
    },
    [user],
  );

  const handleResetPanels = useCallback(() => {
    if (!user) return;
    preferences.resetPanels({ user });
  }, [user]);

  const handleResetComponentTypes = useCallback(() => {
    if (!user) return;
    preferences.resetComponentTypes({ user });
  }, [user]);

  const handleResetAll = useCallback(() => {
    if (!user) return;
    preferences.resetAll({ user });
  }, [user]);

  return {
    user,
    hiddenPanels: prefs.hiddenPanels,
    hiddenComponentTypes: prefs.hiddenComponentTypes,
    isPanelHidden,
    isComponentTypeHidden,
    togglePanel: handleTogglePanel,
    toggleComponentType: handleToggleComponentType,
    resetPanels: handleResetPanels,
    resetComponentTypes: handleResetComponentTypes,
    resetAll: handleResetAll,
  };
}
