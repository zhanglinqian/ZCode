import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { CodexModelCatalog } from "@zcode/shared/zcode-protocol-v4";

const codexFallback = "gpt-6.1-sol";
const emptyPreferences: ModelPreferences = { custom: [], hidden: [] };
const skipSubscribe = () => () => {};
const inactiveSnapshot = () => null;

export type EngineModelPreferenceScope = "codex" | "dsh" | "workbuddy" | "minimax";
export type EngineModelPreferenceModel = {
  id: string;
  name?: string;
  displayName?: string;
  reasoningEfforts?: readonly string[];
  defaultReasoningEffort?: string;
};

type ModelPreferences = { custom: string[]; hidden: string[]; preferred?: string };

function preferenceKey(scope: EngineModelPreferenceScope) {
  return `fenjue.${scope}.model-preferences.v1`;
}

function read(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function subscribeTo(key: string, listener: () => void) {
  const reload = (event: StorageEvent) => {
    if (!event.key || event.key === key) listener();
  };
  window.addEventListener("storage", reload);
  window.addEventListener(key, listener);
  return () => {
    window.removeEventListener("storage", reload);
    window.removeEventListener(key, listener);
  };
}

function validId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/u.test(id);
}

function parse(raw: string | null): ModelPreferences {
  if (!raw) return emptyPreferences;
  try {
    const value = JSON.parse(raw);
    const custom = value.custom === undefined ? [] : value.custom;
    if (
      Array.isArray(custom) &&
      custom.every(validId) &&
      Array.isArray(value.hidden) &&
      value.hidden.every((id: unknown) => typeof id === "string") &&
      (value.preferred === undefined || typeof value.preferred === "string")
    )
      return { custom, hidden: value.hidden, preferred: value.preferred };
  } catch {
    return emptyPreferences;
  }
  return emptyPreferences;
}

/** 四种执行引擎共用本机模型偏好规则；Codex 继续保留原 storage key。 */
export function useEngineModelPreferences<T extends EngineModelPreferenceModel>(
  scope: EngineModelPreferenceScope,
  sourceModels: readonly T[] | undefined,
  fallbackDefault: string | undefined,
  local: boolean,
  allowCustom = false,
) {
  const key = preferenceKey(scope);
  const subscribe = useCallback(
    (listener: () => void) => (local ? subscribeTo(key, listener) : skipSubscribe()),
    [key, local],
  );
  const getSnapshot = useCallback(() => (local ? read(key) : null), [key, local]);
  const raw = useSyncExternalStore(subscribe, getSnapshot, inactiveSnapshot);

  return useMemo(() => {
    const prefs = parse(raw);
    const list = sourceModels ?? [];
    const models = new Map(list.map((model) => [model.id, model]));
    const official = new Set(models.keys());
    if (allowCustom) {
      for (const id of prefs.custom) if (!models.has(id)) models.set(id, { id } as T);
    }
    const hidden = new Set(prefs.hidden);
    const visible = [...models.values()].filter((model) => !hidden.has(model.id));
    const preferred = prefs.preferred;
    const defaultId = !local
      ? fallbackDefault
      : preferred &&
          !hidden.has(preferred) &&
          (models.has(preferred) || (allowCustom && sourceModels === undefined))
        ? preferred
        : fallbackDefault &&
            !hidden.has(fallbackDefault) &&
            (models.has(fallbackDefault) || (allowCustom && sourceModels === undefined))
          ? fallbackDefault
          : visible[0]?.id;

    function save(next: ModelPreferences) {
      try {
        if (!local || raw !== read(key)) return false;
        localStorage.setItem(key, JSON.stringify(next));
        window.dispatchEvent(new Event(key));
        return true;
      } catch {
        return false;
      }
    }

    function canAdd(id: string) {
      return allowCustom && validId(id) && !models.has(id);
    }

    return {
      models: [...models.values()],
      visible,
      hidden,
      preferred,
      defaultId,
      custom: new Set(allowCustom ? prefs.custom : []),
      canAdd,
      add: (id: string) =>
        canAdd(id) &&
        save({
          ...prefs,
          custom: [...prefs.custom, id],
          hidden: prefs.hidden.filter((item) => item !== id),
        }),
      select: (id?: string) =>
        (id === undefined || (models.has(id) && !hidden.has(id))) &&
        save({ ...prefs, preferred: id }),
      toggle(id: string) {
        if (hidden.has(id))
          return save({ ...prefs, hidden: prefs.hidden.filter((item) => item !== id) });
        return (
          visible.length > 1 &&
          save({
            ...prefs,
            hidden: [...prefs.hidden, id],
            preferred: preferred === id ? undefined : preferred,
          })
        );
      },
      remove(id: string) {
        if (official.has(id))
          return save({ ...prefs, custom: prefs.custom.filter((item) => item !== id) });
        return save({
          custom: prefs.custom.filter((item) => item !== id),
          hidden: prefs.hidden.filter((item) => item !== id),
          preferred: preferred === id ? undefined : preferred,
        });
      },
    };
  }, [allowCustom, fallbackDefault, key, local, raw, sourceModels]);
}

export function useCodexModelPreferences(
  catalog: CodexModelCatalog | null | undefined,
  local = true,
) {
  return useEngineModelPreferences("codex", catalog?.models, codexFallback, local, true);
}

export function useLocalEngineModelPreferences(
  scope: Exclude<EngineModelPreferenceScope, "codex">,
  models: readonly EngineModelPreferenceModel[] | undefined,
  fallbackDefault?: string,
  local = true,
) {
  return useEngineModelPreferences(scope, models, fallbackDefault, local);
}
