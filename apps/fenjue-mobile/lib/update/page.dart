import 'package:flutter/material.dart';
import 'controller.dart';

class UpdatePage extends StatelessWidget {
  final UpdateController controller;
  const UpdatePage({super.key, required this.controller});
  String mb(int bytes) => '${(bytes / 1048576).toStringAsFixed(1)} MB';
  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('应用更新')),
    body: ListenableBuilder(
      listenable: controller,
      builder: (context, _) => ListView(
        padding: const EdgeInsets.all(20),
        children: [
          const Icon(Icons.system_update_outlined, size: 48),
          const SizedBox(height: 20),
          Text(
            '焚诀 ${controller.installed?.versionName ?? ""}',
            style: Theme.of(context).textTheme.titleLarge,
          ),
          const SizedBox(height: 12),
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            title: const Text('接受提前收到预览版更新'),
            value: controller.preview,
            onChanged: controller.canSwitch ? controller.setPreview : null,
          ),
          Text(controller.message, key: const Key('update-status')),
          if (controller.manifest != null)
            Text(
              '新版本 ${controller.manifest!.version} · ${mb(controller.manifest!.size)}',
            ),
          const SizedBox(height: 16),
          if (controller.busy) const LinearProgressIndicator(),
          if (controller.phase == UpdatePhase.downloading ||
              controller.phase == UpdatePhase.ready)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 12),
              child: Text(
                '已复用 ${mb(controller.stats.reused)} · 本次下载 ${mb(controller.stats.downloaded)}${controller.stats.fullFallback ? "（整包回退）" : ""}',
                key: const Key('update-transfer'),
              ),
            ),
          const Text('优先复用已安装应用的数据，仅下载变化部分。安装前会校验更新包，并由系统确认覆盖安装；配对数据保留。'),
          const SizedBox(height: 24),
          if (controller.phase == UpdatePhase.available)
            FilledButton.icon(
              key: const Key('update-download'),
              onPressed: controller.busy ? null : controller.download,
              icon: const Icon(Icons.download),
              label: const Text('下载更新'),
            ),
          if (controller.phase == UpdatePhase.ready)
            FilledButton.icon(
              key: const Key('update-install'),
              onPressed: controller.busy || controller.installing
                  ? null
                  : controller.install,
              icon: const Icon(Icons.install_mobile),
              label: const Text('继续安装'),
            ),
          if (!controller.busy && controller.phase != UpdatePhase.ready)
            OutlinedButton(
              key: const Key('update-check'),
              onPressed: controller.check,
              child: const Text('检查更新'),
            ),
        ],
      ),
    ),
  );
}
