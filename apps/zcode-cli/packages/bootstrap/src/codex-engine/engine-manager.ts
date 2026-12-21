interface EngineAdapter<T> {
  status(): Promise<T>;
  committed(generation: number, key: string): Promise<boolean>;
  apply(generation: number, key: string): Promise<void>;
}

export function createEngineManager<T>(adapters: Record<string, EngineAdapter<T>>) {
  const pending = new Map<string, Promise<T>>();
  function get(id: string) {
    if (!Object.hasOwn(adapters, id)) throw Error("Unknown engine");
    return adapters[id]!;
  }
  async function execute(adapter: EngineAdapter<T>, generation: number, key: string) {
    if (!(await adapter.committed(generation, key))) {
      try {
        await adapter.apply(generation, key);
      } catch (error) {
        // 另一个窗口可能已发布相同请求，只有当前代次的回执可证明成功。
        if (!(await adapter.committed(generation, key))) throw error;
      }
    }
    return adapter.status();
  }
  return {
    list: () => Object.keys(adapters),
    status: (id: string) => get(id).status(),
    change(id: string, generation: number, key: string, scope = "") {
      const token = JSON.stringify([scope, id, generation, key]);
      const active = pending.get(token);
      if (active) return active;
      const task = execute(get(id), generation, key).finally(() => pending.delete(token));
      pending.set(token, task);
      return task;
    },
  };
}
