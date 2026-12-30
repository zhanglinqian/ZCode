import 'package:flutter/material.dart';
import 'package:getwidget/getwidget.dart';
import 'controller.dart';
import '../theme.dart';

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
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      const Icon(Icons.system_update_outlined, size: 32),
                      const SizedBox(width: 12),
                      Text(
                        '焚诀 ${controller.installed?.versionName ?? ""}',
                        style: Theme.of(context).textTheme.titleMedium
                            ?.copyWith(fontWeight: FontWeight.w700),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  SwitchListTile(
                    contentPadding: EdgeInsets.zero,
                    title: const Text('接受提前收到预览版更新'),
                    value: controller.preview,
                    onChanged: controller.canSwitch
                        ? controller.setPreview
                        : null,
                  ),
                  Text(controller.message, key: const Key('update-status')),
                  if (controller.manifest != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 6),
                      child: Text(
                        '新版本 ${controller.manifest!.version} · ${mb(controller.manifest!.size)}',
                        style: TextStyle(
                          color: Theme.of(context).colorScheme.onSurfaceVariant,
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 12),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: AppColors.notice.withValues(alpha: 0.08),
              border: Border.all(
                color: AppColors.notice.withValues(alpha: 0.25),
              ),
              borderRadius: BorderRadius.circular(14),
            ),
            child: const Text(
              '优先复用已安装应用的数据，仅下载变化部分。安装前会校验更新包，并由系统确认覆盖安装；配对数据保留。',
            ),
          ),
          const SizedBox(height: 12),
          if (controller.busy)
            ClipRRect(
              borderRadius: BorderRadius.circular(3),
              child: const LinearProgressIndicator(minHeight: 4),
            ),
          if (controller.phase == UpdatePhase.downloading ||
              controller.phase == UpdatePhase.ready)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 12),
              child: Text(
                '已复用 ${mb(controller.stats.reused)} · 本次下载 ${mb(controller.stats.downloaded)}${controller.stats.fullFallback ? "（整包回退）" : ""}',
                key: const Key('update-transfer'),
              ),
            ),
          if (controller.phase == UpdatePhase.available)
            GFButton(
              key: const Key('update-download'),
              text: '下载更新',
              icon: const Icon(Icons.download, size: 18),
              onPressed: controller.busy ? null : controller.download,
              shape: GFButtonShape.pills,
              size: GFSize.SMALL,
              color: Theme.of(context).colorScheme.primary,
              blockButton: true,
            ),
          if (controller.phase == UpdatePhase.ready)
            GFButton(
              key: const Key('update-install'),
              text: '继续安装',
              icon: const Icon(Icons.install_mobile, size: 18),
              onPressed: controller.busy || controller.installing
                  ? null
                  : controller.install,
              shape: GFButtonShape.pills,
              size: GFSize.SMALL,
              color: Theme.of(context).colorScheme.primary,
              blockButton: true,
            ),
          if (!controller.busy && controller.phase != UpdatePhase.ready)
            GFButton(
              key: const Key('update-check'),
              text: '检查更新',
              onPressed: controller.check,
              type: GFButtonType.outline,
              shape: GFButtonShape.pills,
              size: GFSize.SMALL,
              color: Theme.of(context).colorScheme.primary,
              blockButton: true,
            ),
        ],
      ),
    ),
  );
}
