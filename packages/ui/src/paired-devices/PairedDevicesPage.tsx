import { useCallback, useEffect, useState } from "react";
import { Server } from "lucide-react";
import type { PairedDeviceRecord } from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import {
  PairedDevicesDialog,
  pairedDeviceHostId,
  pairedDeviceTarget,
} from "@/paired-devices/PairedDevicesDialog.js";

/** readTree 里与登记相关的最小投影；roots 原样传给 addEntry（缓存校验要求一个 primary root）。 */
type ProjectRow = {
  id: string;
  name: string;
  rootPath: string;
  roots: { rootPath: string; position: number; isPrimary: boolean }[];
};

/** 已配对设备页（docs/paired-devices §3.6）：控制端的本地视图，不持有任何业务状态。
 * 连接与「添加到项目列表」与 SSH 远程主机同一条路径（saveHost/connectHost + readTree/addEntry），
 * 添加后项目进入左侧「项目」分组，任务与对话的事实源始终是对端 Host。 */
export function PairedDevicesPage() {
  const { intl } = useZCodeIntl();
  const platform = useOptionalPlatform();
  const services = useServices();
  const supported = Boolean(platform?.listPairedDevices);
  const projectService = services.projectService;
  const remoteProjectService = services.remoteProjectService;
  const [devices, setDevices] = useState<PairedDeviceRecord[] | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [busyDeviceId, setBusyDeviceId] = useState<string | null>(null);
  const [connectedIds, setConnectedIds] = useState<ReadonlySet<string>>(new Set());
  const [projectsByDevice, setProjectsByDevice] = useState<Record<string, ProjectRow[]>>({});
  const [readingId, setReadingId] = useState<string | null>(null);
  const [readErrorByDevice, setReadErrorByDevice] = useState<Record<string, string>>({});
  const [addedKeys, setAddedKeys] = useState<ReadonlySet<string>>(new Set());
  const [addingKey, setAddingKey] = useState<string | null>(null);

  /** 已登记到左侧项目列表的项目：以本机的入口记录为准，刷新页面不会丢。 */
  const refreshAddedProjects = useCallback(async () => {
    if (!remoteProjectService) return;
    const directory = await remoteProjectService.readDirectory();
    const added = new Set<string>();
    for (const entry of directory.entries) {
      const device = devices?.find((item) => pairedDeviceHostId(item) === entry.hostId);
      if (device && entry.projectId) added.add(`${device.deviceId}:${entry.projectId}`);
    }
    setAddedKeys(added);
  }, [remoteProjectService, devices]);

  useEffect(() => {
    let active = true;
    void platform
      ?.listPairedDevices?.()
      .then((list) => {
        if (active) setDevices(list);
      })
      .catch(() => {
        if (active) setDevices([]);
      });
    return () => {
      active = false;
    };
  }, [platform]);

  /** 连接成功后列出对端的项目；与 RemoteProjectList 的 readTree({ hostId }) 同一调用。 */
  const loadProjects = useCallback(
    async (device: PairedDeviceRecord) => {
      if (!projectService) return;
      const hostId = pairedDeviceHostId(device);
      setReadingId(device.deviceId);
      setReadErrorByDevice((current) => ({ ...current, [device.deviceId]: "" }));
      try {
        const tree = await projectService.readTree({ hostId });
        // readTree({hostId}) 已经路由到那一台主机，返回的就是它的项目树。
        // 不能按 hostId 过滤：对端的项目带的是它自己的主机 id（配对设备侧是 "local"），
        // 过滤会把它们全部丢掉（2026-11-29 真机：设备页恒显示「没有已有项目」）。
        const rows = tree.projects
          .filter((project) => !project.deleted)
          .map((project) => ({
            id: project.id,
            name: project.name,
            rootPath: project.roots.map((root) => root.rootPath).join(", "),
            roots: project.roots.map((root) => ({
              rootPath: root.rootPath,
              position: root.position,
              isPrimary: root.isPrimary,
            })),
          }));
        setProjectsByDevice((current) => ({ ...current, [device.deviceId]: rows }));
      } catch (error) {
        setReadErrorByDevice((current) => ({
          ...current,
          [device.deviceId]: error instanceof Error ? error.message : String(error),
        }));
        setProjectsByDevice((current) => ({ ...current, [device.deviceId]: [] }));
      } finally {
        setReadingId(null);
      }
    },
    [projectService],
  );

  const handleConnect = useCallback(
    async (device: PairedDeviceRecord) => {
      if (!remoteProjectService) return;
      const target = pairedDeviceTarget(device);
      if (!target) {
        toast(intl.formatMessage({ id: "pairedDevices.noEndpoint" }), { variant: "warning" });
        return;
      }
      setBusyDeviceId(device.deviceId);
      try {
        await remoteProjectService.saveHost({ id: pairedDeviceHostId(device), target });
        await remoteProjectService.connectHost(pairedDeviceHostId(device));
        setConnectedIds((current) => new Set(current).add(device.deviceId));
        await loadProjects(device);
        await refreshAddedProjects();
      } catch (error) {
        toast(
          intl.formatMessage(
            { id: "pairedDevices.connect.failed" },
            { error: error instanceof Error ? error.message : String(error) },
          ),
          { variant: "warning" },
        );
      } finally {
        setBusyDeviceId(null);
      }
    },
    [remoteProjectService, intl, loadProjects, refreshAddedProjects],
  );

  /** 与 RemoteProjectList.add 同一条登记路径：本机只存入口缓存，事实源在对端 Host。 */
  const handleAddToSidebar = useCallback(
    async (device: PairedDeviceRecord, project: ProjectRow) => {
      if (!remoteProjectService) return;
      const key = `${device.deviceId}:${project.id}`;
      setAddingKey(key);
      try {
        const directory = await remoteProjectService.readDirectory();
        const hostId = pairedDeviceHostId(device);
        if (!directory.hosts.some((item) => item.id === hostId))
          throw new Error("remote-project.host-removed");
        await remoteProjectService.addEntry({
          hostId,
          project: { projectId: project.id, name: project.name, roots: project.roots },
        });
        setAddedKeys((current) => new Set(current).add(key));
        toast(
          intl.formatMessage({ id: "pairedDevices.page.addSuccess" }, { name: project.name }),
          { variant: "success" },
        );
      } catch (error) {
        toast(
          intl.formatMessage(
            { id: "pairedDevices.page.addFailed" },
            { error: error instanceof Error ? error.message : String(error) },
          ),
          { variant: "warning" },
        );
      } finally {
        setAddingKey(null);
      }
    },
    [remoteProjectService, intl],
  );

  if (!supported) {
    return (
      <p className="text-ui-sm text-foreground-subtle" data-testid="paired-devices-page-root">
        {intl.formatMessage({ id: "pairedDevices.page.onlyDesktop" })}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-4" data-testid="paired-devices-page-root">
      <div className="flex items-center justify-between gap-2">
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "pairedDevices.description" })}
        </p>
        <Button variant="secondary" size="sm" onClick={() => setDialogOpen(true)}>
          {intl.formatMessage({ id: "pairedDevices.page.pairNew" })}
        </Button>
      </div>
      {devices === null ? (
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "common.loading" })}
        </p>
      ) : devices.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage({ id: "pairedDevices.page.empty" })}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {devices.map((device) => {
            const rows = projectsByDevice[device.deviceId];
            const readError = readErrorByDevice[device.deviceId];
            const addedForDevice = rows?.filter((project) =>
              addedKeys.has(`${device.deviceId}:${project.id}`),
            ).length ?? 0;
            const expanded = connectedIds.has(device.deviceId);
            return (
              <section
                key={device.deviceId}
                className="rounded-lg border border-border p-4"
                data-testid="paired-devices-page-device"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <Server className="size-4 shrink-0 text-foreground-subtle" />
                    <span className="min-w-0 truncate font-medium">{device.displayName}</span>
                    <span className="shrink-0 text-ui-sm text-foreground-subtle">
                      {device.platform}
                    </span>
                    {device.lanEndpoint ? null : (
                      <span className="shrink-0 text-ui-sm text-foreground-subtle">
                        {intl.formatMessage({ id: "pairedDevices.viaRelay" })}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busyDeviceId !== null}
                      data-testid="paired-devices-page-connect"
                      onClick={() => void handleConnect(device)}
                    >
                      {busyDeviceId === device.deviceId
                        ? intl.formatMessage({ id: "common.loading" })
                        : intl.formatMessage({ id: "pairedDevices.connect" })}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setDialogOpen(true)}>
                      {intl.formatMessage({ id: "pairedDevices.manage" })}
                    </Button>
                  </div>
                </div>
                {expanded ? (
                  <div className="mt-3 flex flex-col gap-2">
                    <p className="text-ui-sm font-medium text-foreground-subtle">
                      {intl.formatMessage(
                        { id: "pairedDevices.page.projects" },
                        { name: device.displayName },
                      )}
                    </p>
                    {readingId === device.deviceId ? (
                      <p className="text-ui-sm text-foreground-subtle">
                        {intl.formatMessage({ id: "common.loading" })}
                      </p>
                    ) : readError ? (
                      <p role="alert" className="text-ui-sm text-destructive">
                        {intl.formatMessage(
                          { id: "pairedDevices.page.projectsFailed" },
                          { error: readError },
                        )}
                      </p>
                    ) : rows && rows.length === 0 ? (
                      <p className="text-ui-sm text-foreground-subtle">
                        {intl.formatMessage({ id: "project.noExistingProjects" })}
                      </p>
                    ) : (
                      rows?.map((project) => {
                        const key = `${device.deviceId}:${project.id}`;
                        return (
                          <div
                            key={project.id}
                            className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2"
                            data-testid="paired-devices-page-project"
                          >
                            <span className="min-w-0">
                              <span className="block truncate">{project.name}</span>
                              <span className="block truncate font-mono text-ui-sm text-foreground-subtle">
                                {project.rootPath}
                              </span>
                            </span>
                            {addedKeys.has(key) ? (
                              <span className="shrink-0 text-ui-sm text-foreground-subtle">
                                {intl.formatMessage({ id: "pairedDevices.page.added" })}
                              </span>
                            ) : (
                              <Button
                                variant="secondary"
                                size="sm"
                                className="shrink-0"
                                disabled={addingKey !== null}
                                data-testid="paired-devices-page-add"
                                onClick={() => void handleAddToSidebar(device, project)}
                              >
                                {intl.formatMessage({ id: "pairedDevices.page.addToSidebar" })}
                              </Button>
                            )}
                          </div>
                        );
                      })
                    )}
                    {addedForDevice > 0 ? (
                      <p className="text-ui-sm text-foreground-subtle">
                        {intl.formatMessage(
                          { id: "pairedDevices.page.addedHint" },
                          { count: addedForDevice },
                        )}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </section>
            );
          })}
        </div>
      )}
      <PairedDevicesDialog open={dialogOpen} onOpenChange={setDialogOpen} />
    </div>
  );
}
