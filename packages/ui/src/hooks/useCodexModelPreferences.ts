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
