import 'package:flutter/services.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:fenjue_mobile/main.dart';
import 'package:fenjue_mobile/update/platform.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  testWidgets('更新入口复用原生安装事实，非法安装路径不打开安装器', (tester) async {
    final info = await UpdatePlatform().installed();
    expect(info.versionCode, greaterThan(0));
    expect(info.apkPath, endsWith('.apk'));
    await expectLater(
      UpdatePlatform().install('/sdcard/not-an-update.apk'),
      throwsA(isA<PlatformException>()),
    );
    await tester.pumpWidget(const FenJueApp());
    await tester.pump(const Duration(seconds: 1));
    await tester.tap(find.byTooltip('应用更新'));
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('接受提前收到预览版更新'), findsOneWidget);
    expect(find.text('应用更新'), findsOneWidget);
    expect(find.byKey(const Key('update-status')), findsOneWidget);
  });
}
