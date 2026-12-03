import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@zcode/services";
import type { IPlatformService, PairedDeviceRecord } from "@zcode/shared";
import { PairedDeviceSwitcher } from "@/paired-devices/PairedDeviceSwitcher.js";
import { ProjectDeviceTaskCountsProvider } from "@/project-sidebar/device-task-counts.js";
import type { ProjectTask, ProjectTree } from "@/project-sidebar/contract.js";
import { attachTaskListRowActivity } from "@/v4/taskListRowActivity.js";
import { usePairedDeviceSwitcherStore } from "@/store/pairedDeviceSwitcherStore.js";
import { pairedDeviceHostId } from "@/paired-devices/index.js";
import { PlatformProvider } from "@/hooks/usePlatform.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { TabStoreProvider } from "@/store/TabStoreProvider.js";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import "@/styles.css";

const params = new URLSearchParams(location.search);
document.documentElement.className =
  params.get("theme") === "light" ? "light theme-zai-light" : "dark theme-zai-dark";
const macId = "a".repeat(32);
const pcId = "b".repeat(32);
const devices = [
  { deviceId: macId, displayName: "MacBook Air with a very long device name", platform: "darwin" },
  { deviceId: pcId, displayName: "ROG-9", platform: "win32" },
] as PairedDeviceRecord[];
const host = pairedDeviceHostId(devices[0]!);
const other = pairedDeviceHostId(devices[1]!);
usePairedDeviceSwitcherStore
  .getState()
  .setDevices(devices, { [macId]: "online", [pcId]: "online" });
const services = {
  broadcastService: { onMessage: () => ({ dispose() {} }) },
} as unknown as IServiceAccessor;
function task(
  taskId: string,
  hostId = host,
  phase = "running",
  extra: Partial<ProjectTask> = {},
): ProjectTask {
  return attachTaskListRowActivity(
    {
      taskId,
      hostId,
      workspacePath: "/same",
      workspaceIdentity: `${hostId}:/same`,
      projectId: null,
      pinned: false,
      archived: false,
      title: taskId,
      createdAt: 1,
      updatedAt: 1,
      status: "completed",
      ...extra,
    } as ProjectTask,
    {
      phase,
      lastActivityAt: 1,
      hasBackgroundWork: false,
    } as Parameters<typeof attachTaskListRowActivity>[1],
  );
}
function Fixture() {
  const [tasks, setTasks] = useState(() => {
    const running = task("same-id");
    const attention = attachTaskListRowActivity(task("attention"), {
      phase: "running",
      lastActivityAt: 1,
      hasBackgroundWork: true,
      pendingInteractions: { permissionCount: 2, userInputCount: 1 },
    });
    const stale = { ...task("stale"), status: "running" } as ProjectTask;
    delete (stale as unknown as Record<string, unknown>).__zcodeSessionActivity;
    return [
      running,
      running,
      task("same-id", host, "running", { workspaceIdentity: " another-identity " }),
      task("same-id", host, "running", { workspaceIdentity: "another-identity" }),
      attention,
      task("done", host, "completedSuccess", { unreadAt: 10 }),
      task("read", host, "completedSuccess"),
      task("archived", host, "running", { archived: true }),
      task("failed", host, "error", { unreadAt: 10 }),
      task("stopped", host, "completedInterrupted", { unreadAt: 10 }),
      task("deleted"),
      stale,
      attachTaskListRowActivity(task("background"), {
        phase: "completedSuccess",
        lastActivityAt: 1,
        hasBackgroundWork: true,
      }),
      task("same-id", other),
      task("local", "local"),
    ];
  });
  const [online, setOnline] = useState(new Set(["local", host, other]));
  const tree: ProjectTree = {
    projects: [],
    tasks,
    deletedTasks: [
      {
        hostId: host,
        workspacePath: "/same",
        workspaceIdentity: `${host}:/same`,
        taskId: "deleted",
      },
    ],
  };
  return (
    <>
      <button
        onClick={() =>
          setTasks((previous) =>
            previous.map((item) =>
              item.taskId === "done" ? { ...item, unreadAt: undefined } : item,
            ),
          )
        }
      >
        Read completed
      </button>
      <button
        onClick={() =>
          usePairedDeviceSwitcherStore
            .getState()
            .setDevices(devices, { [macId]: "offline", [pcId]: "online" })
        }
      >
        Disconnect
      </button>
      <button
        onClick={() =>
          usePairedDeviceSwitcherStore
            .getState()
            .setDevices(devices, { [macId]: "online", [pcId]: "online" })
        }
      >
        Reconnect
      </button>
      <button onClick={() => setOnline(new Set(["local", other]))}>Read failed</button>
      <section className="mt-4 w-72 max-w-full bg-sidebar" aria-label="Device sidebar">
        <ProjectDeviceTaskCountsProvider tree={tree} onlineHostIds={online}>
          <PairedDeviceSwitcher />
        </ProjectDeviceTaskCountsProvider>
      </section>
    </>
  );
}
createRoot(document.getElementById("root")!).render(
  <PlatformProvider
    platform={{ listPairedDevices: async () => devices } as unknown as IPlatformService}
  >
    <ServiceProvider services={services}>
      <ZCodeIntlProvider initialLocale={params.get("locale") === "en-US" ? "en-US" : "zh-CN"}>
        <TooltipProvider>
          <TabStoreProvider>
            <main className="min-h-screen bg-background p-4 text-foreground">
              <Fixture />
            </main>
          </TabStoreProvider>
        </TooltipProvider>
      </ZCodeIntlProvider>
    </ServiceProvider>
  </PlatformProvider>,
);
