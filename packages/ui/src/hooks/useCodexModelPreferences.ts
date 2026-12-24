import { useMemo, useSyncExternalStore } from "react";
import type { CodexModelCatalog } from "@zcode/shared/zcode-protocol-v4";

const key = "fenjue.codex.model-preferences.v1";
const fallback = "gpt-6.1-sol";
type Preferences = { custom: string[]; hidden: string[]; preferred?: string };
const empty: Preferences = { custom: [], hidden: [] };

function read() {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function subscribe(listener: () => void) {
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

function parse(raw: string | null): Preferences {
  if (!raw) return empty;
  try {
    const value = JSON.parse(raw);
    if (
      Array.isArray(value.custom) &&
      value.custom.every(validId) &&
      Array.isArray(value.hidden) &&
      value.hidden.every((id: unknown) => typeof id === "string") &&
      (value.preferred === undefined || typeof value.preferred === "string")
    )
      return value;
  } catch {
    return empty;
  }
  return empty;
}

const skip = () => () => {};
const inactive = () => null;
export function useCodexModelPreferences(
  catalog: CodexModelCatalog | null | undefined,
  local = true,
) {
  const raw = useSyncExternalStore(local ? subscribe : skip, local ? read : inactive, inactive);
  return useMemo(() => {
    const prefs = parse(raw);
    const models = new Map((catalog?.models ?? []).map((model) => [model.id, model]));
    const official = new Set(models.keys());
    for (const id of prefs.custom) if (!models.has(id)) models.set(id, { id });
    const hidden = new Set(prefs.hidden);
    const visible = [...models.values()].filter((model) => !hidden.has(model.id));
    const preferred = prefs.preferred;
    const defaultId = !local
      ? fallback
      : preferred && !hidden.has(preferred) && (models.has(preferred) || !catalog)
        ? preferred
        : !hidden.has(fallback) && (!catalog || models.has(fallback))
          ? fallback
          : visible[0]?.id;
    function save(next: Preferences) {
      try {
        if (!local || raw !== read()) return false;
        localStorage.setItem(key, JSON.stringify(next));
        window.dispatchEvent(new Event(key));
        return true;
      } catch {
        return false;
      }
    }
    function canAdd(id: string) {
      return validId(id) && !models.has(id);
    }
    return {
      models: [...models.values()],
      visible,
      hidden,
      preferred,
      defaultId,
      canAdd,
      custom: new Set(prefs.custom),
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
  }, [catalog, local, raw]);
}


// ── 第三方执行引擎（WorkBuddy / MiniMax Code）本机模型偏好 ─────────────────────────
// 与 Codex 同规则，但不支持自定义模型 ID（模型目录由 CLI/App 持有）。按引擎使用独立
// localStorage 键，互不影响。
export type LocalEngineModelPreference = { id: string; name?: string };

type EnginePreferences = { hidden: string[]; preferred?: string };
const emptyEnginePreferences: EnginePreferences = { hidden: [] };

function engineKey(scope: "workbuddy" | "minimax") {
  return `fenjue.${scope}.model-preferences.v1`;
}

function readEnginePreferences(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function subscribeEnginePreferences(key: string, listener: () => void) {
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

function parseEnginePreferences(raw: string | null): EnginePreferences {
  if (!raw) return emptyEnginePreferences;
  try {
    const value = JSON.parse(raw);
    if (
      Array.isArray(value.hidden) &&
      value.hidden.every((id: unknown) => typeof id === "string") &&
      (value.preferred === undefined || typeof value.preferred === "string")
    )
      return { hidden: value.hidden, preferred: value.preferred };
  } catch {
    return emptyEnginePreferences;
  }
  return emptyEnginePreferences;
}

export function useLocalEngineModelPreferences(
  scope: "workbuddy" | "minimax",
  models: readonly LocalEngineModelPreference[] | undefined,
  fallbackDefault?: string,
  local = true,
) {
  const key = engineKey(scope);
  const subscribe = useMemo(
    () => (local ? (listener: () => void) => subscribeEnginePreferences(key, listener) : skip),
    [key, local],
  );
  const getSnapshot = useMemo(
    () => (local ? () => readEnginePreferences(key) : inactive),
    [key, local],
  );
  const raw = useSyncExternalStore(subscribe, getSnapshot, inactive);
  return useMemo(() => {
    const prefs = parseEnginePreferences(raw);
    const list = models ?? [];
    const byId = new Map(list.map((model) => [model.id, model]));
    const hidden = new Set(prefs.hidden);
    const visible = list.filter((model) => !hidden.has(model.id));
    const preferred = prefs.preferred;
    const defaultId =
      preferred && !hidden.has(preferred) && byId.has(preferred)
        ? preferred
        : fallbackDefault && !hidden.has(fallbackDefault) && byId.has(fallbackDefault)
          ? fallbackDefault
          : visible[0]?.id;
    function save(next: EnginePreferences) {
      try {
        if (!local || raw !== readEnginePreferences(key)) return false;
        localStorage.setItem(key, JSON.stringify(next));
        window.dispatchEvent(new Event(key));
        return true;
      } catch {
        return false;
      }
    }
    return {
      models: list,
      visible,
      hidden,
      preferred,
      defaultId,
      select: (id?: string) =>
        (id === undefined || (byId.has(id) && !hidden.has(id))) &&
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
    };
  }, [fallbackDefault, key, local, models, raw]);
}
