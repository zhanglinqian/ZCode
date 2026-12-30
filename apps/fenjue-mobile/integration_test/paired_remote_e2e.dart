// 真实Android设备端到端验收；测试码由隔离桌面生成，不写入正式App入口。
import 'package:flutter/material.dart';
import 'package:getwidget/getwidget.dart';
import 'dart:convert';
import 'dart:io';
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:webview_flutter/webview_flutter.dart';
import 'package:fenjue_mobile/main.dart' as app;
import 'package:fenjue_mobile/paired/pairing_code.dart';
import 'package:fenjue_mobile/paired/device_store.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'support/onboarding_guard.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();
  const failoverOnly = bool.fromEnvironment('FENJUE_E2E_FAILOVER_ONLY');
  const reconcileOnly = bool.fromEnvironment('FENJUE_E2E_RECONCILE_ONLY');
  const stabilityOnly = bool.fromEnvironment('FENJUE_E2E_STABILITY_ONLY');
  const storageOnly = bool.fromEnvironment('FENJUE_E2E_STORAGE_ONLY');
  const networkOnly = bool.fromEnvironment('FENJUE_E2E_NETWORK_ONLY');
  const revokeOnly = bool.fromEnvironment('FENJUE_E2E_REVOKE_ONLY');
  const relayOnly = bool.fromEnvironment('FENJUE_E2E_RELAY_ONLY');
  const attachmentOnly = bool.fromEnvironment('FENJUE_E2E_ATTACHMENT_ONLY');
  final scenario = attachmentOnly
      ? 'Android paired composer photo and file attachments'
      : failoverOnly
      ? 'Android LAN to WSS failover task send and approval'
      : reconcileOnly
      ? 'Android accepted input with lost ACK and snapshot reconciliation'
      : stabilityOnly
      ? 'Android 10-minute idle connection followed by task and approval'
      : storageOnly
      ? 'Android WebView origin and local storage continuity'
      : networkOnly
      ? 'Android silent packet loss and recovery'
      : revokeOnly
      ? 'Android paired device revocation'
      : 'Android paired task send and approval';
  testWidgets('${relayOnly ? 'WSS relay: ' : ''}$scenario', (tester) async {
    const code = String.fromEnvironment('FENJUE_E2E_PAIRING_CODE');
    expect(
      () => PairingCode.parse(code),
      returnsNormally,
      reason: 'Provide a valid isolated ZP2 or ZP3 pairing code',
    );
    app.main();
    Future<void> waitFor(bool Function() ready, int seconds) async {
      final deadline = DateTime.now().add(Duration(seconds: seconds));
      while (!ready()) {
        if (DateTime.now().isAfter(deadline)) {
          debugPrint(
            'ANDROID_E2E_PAIR_FAILED: ${find.text("配对未完成，请检查网络、配对码和电脑端批准结果").evaluate().isNotEmpty}',
          );
          fail('Android UI state timed out');
        }
        await tester.pump();
        await Future<void>.delayed(const Duration(milliseconds: 200));
      }
    }

    await waitFor(() => find.byType(TextField).evaluate().length == 2, 30);
    expect(find.text('中继地址'), findsNothing);
    await waitFor(
      () =>
          tester
              .widget<GFButton>(find.byKey(const Key('pair-submit')))
              .onPressed !=
          null,
      30,
    );
    await tester.enterText(find.byType(TextField).at(0), 'Android E2E');
    if (relayOnly || failoverOnly) {
      expect(
        app.mobileRelayUrl,
        const String.fromEnvironment('FENJUE_E2E_RELAY_URL'),
        reason: 'Isolated desktop must use the built-in mobile relay',
      );
    }
    await tester.enterText(find.byType(TextField).at(1), code);
    await tester.ensureVisible(find.text('配对电脑'));
    await tester.tap(find.text('配对电脑'));
    await waitFor(() => find.text('配对已保存').evaluate().isNotEmpty, 80);
    if (relayOnly) {
      final records = await PairedDeviceStore(
        const FlutterSecureStorage(),
      ).list();
      expect(records, hasLength(1));
      expect(
        records.single['lanEndpoint'],
        isNull,
        reason: 'Relay session must not have a LAN fallback',
      );
    }
    if (failoverOnly) {
      final records = await PairedDeviceStore(
        const FlutterSecureStorage(),
      ).list();
      expect(
        records.single['lanEndpoint'],
        isNotNull,
        reason: 'Failover must begin with a real LAN pairing',
      );
    }
    expect(find.byType(ListTile), findsWidgets);
    await tester.ensureVisible(find.byType(ListTile).first);
    await tester.tap(find.byType(ListTile).first);
    await waitFor(() => find.byType(WebViewWidget).evaluate().isNotEmpty, 30);
    final view = tester.widget<WebViewWidget>(find.byType(WebViewWidget));
    var loaded = false;
    final deadline = DateTime.now().add(const Duration(seconds: 90));
    while (!loaded && DateTime.now().isBefore(deadline)) {
      await tester.pump();
      await Future<void>.delayed(const Duration(seconds: 1));
      final text = await view.platform.params.controller
          .runJavaScriptReturningResult('document.body.innerText');
      loaded =
          text.toString().contains('新建任务') ||
          text.toString().contains('New task');
    }
    expect(
      loaded,
      isTrue,
      reason: 'Embedded Web must reach task home, not splash/login',
    );
    final controller = view.platform.params.controller;
    await expectNoMigrationOnboarding(view, 'initial-home');
    if (stabilityOnly) {
      await controller.runJavaScript(
        "window.__idleClosed=0;window.__idleReady=0;window.addEventListener('fenjue-native',e=>{if(e.detail.type==='closed')window.__idleClosed++;if(e.detail.type==='ready')window.__idleReady++;});",
      );
      final watch = Stopwatch()..start();
      var lastReport = 0;
      while (watch.elapsed.inSeconds < 600) {
        await tester.pump();
        await Future<void>.delayed(const Duration(seconds: 1));
        final elapsed = watch.elapsed.inSeconds;
        if (elapsed - lastReport < 30) continue;
        expect(
          (await controller.runJavaScriptReturningResult(
            'window.__idleClosed === 0 && window.__idleReady === 0 && /新建任务|New task/.test(document.body.innerText)',
          )).toString(),
          'true',
          reason:
              'Idle connection must retain target home without reconnecting',
        );
        lastReport = elapsed;
        debugPrint('ANDROID_E2E_IDLE: ${elapsed}s without native reconnect');
      }
      expect(watch.elapsed.inSeconds, greaterThanOrEqualTo(600));
    }
    if (storageOnly) {
      Future<void> openComposer(WebViewWidget widget) async {
        final web = widget.platform.params.controller;
        final until = DateTime.now().add(const Duration(seconds: 90));
        var clicked = false;
        while (DateTime.now().isBefore(until)) {
          await tester.pump();
          await Future<void>.delayed(const Duration(seconds: 1));
          if ((await web.runJavaScriptReturningResult(
                '!!document.querySelector("[data-testid=v4-composer-input][contenteditable=true]")',
              )).toString() ==
              'true') {
            return;
          }
          if (!clicked) {
            clicked =
                (await web.runJavaScriptReturningResult(
                  "(() => {const b=document.querySelector('button[aria-label=新建任务]'); if(!b)return false; const r=b.getBoundingClientRect(); if(!b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)))throw Error('New task button obstructed'); b.click();return true;})() ",
                )).toString() ==
                'true';
          }
        }
        fail('Stored draft must open an editable composer');
      }

      await openComposer(view);
      await controller.runJavaScript(
        "document.querySelector('[data-testid=v4-composer-input]').focus();document.execCommand('insertText',false,'E2E_UNSENT_DRAFT');",
      );
      var persisted = false;
      final persistUntil = DateTime.now().add(const Duration(seconds: 10));
      while (!persisted && DateTime.now().isBefore(persistUntil)) {
        await tester.pump();
        await Future<void>.delayed(const Duration(milliseconds: 200));
        persisted =
            (await controller.runJavaScriptReturningResult(
              "Object.keys(localStorage).some(k=>localStorage.getItem(k)?.includes('E2E_UNSENT_DRAFT'))",
            )).toString() ==
            'true';
      }
      expect(
        persisted,
        isTrue,
        reason: 'Draft must actually persist before closing',
      );
      final origin = await controller.runJavaScriptReturningResult(
        'location.origin',
      );
      expect(
        (await controller.runJavaScriptReturningResult(
          'location.hostname === ${jsonEncode('${PairingCode.parse(code).deviceId}.localhost')}',
        )).toString(),
        'true',
        reason: 'Each target must own a distinct storage host',
      );
      await controller.runJavaScript(
        "localStorage.setItem('fenjue-e2e-storage', 'retained')",
      );
      await tester.pageBack();
      await tester.pump();
      // 路由退出动画仍保留旧platform view；必须等它卸载，否则会误读原控制器而假通过。
      await waitFor(() => find.byType(WebViewWidget).evaluate().isEmpty, 20);
      await waitFor(() => find.byType(ListTile).evaluate().isNotEmpty, 20);
      await tester.ensureVisible(find.byType(ListTile).first);
      await tester.tap(find.byType(ListTile).first);
      await waitFor(() => find.byType(WebViewWidget).evaluate().isNotEmpty, 30);
      final reopenedWidget = tester.widget<WebViewWidget>(
        find.byType(WebViewWidget),
      );
      final reopened = reopenedWidget.platform.params.controller;
      expect(
        identical(reopened, controller),
        isFalse,
        reason: 'Reopen must use a new WebView controller',
      );
      final until = DateTime.now().add(const Duration(seconds: 90));
      var ready = false;
      while (!ready && DateTime.now().isBefore(until)) {
        await tester.pump();
        await Future<void>.delayed(const Duration(seconds: 1));
        ready =
            (await reopened.runJavaScriptReturningResult(
              'document.readyState === "complete" && location.origin !== "null" && location.protocol === "http:"',
            )).toString() ==
            'true';
      }
      expect(
        ready,
        isTrue,
        reason: 'Reopened WebView must load owned local assets',
      );
      expect(
        await reopened.runJavaScriptReturningResult('location.origin'),
        origin,
        reason: 'Closing and reopening must preserve the Web storage origin',
      );
      expect(
        (await reopened.runJavaScriptReturningResult(
          "localStorage.getItem('fenjue-e2e-storage') === 'retained'",
        )).toString(),
        'true',
        reason: 'Web draft storage must survive closing a session page',
      );
      await openComposer(reopenedWidget);
      expect(
        (await reopened.runJavaScriptReturningResult(
          "document.querySelector('[data-testid=v4-composer-input]').innerText.includes('E2E_UNSENT_DRAFT')",
        )).toString(),
        'true',
        reason: 'Reopening target must restore unsent composer text',
      );
      await reopened.runJavaScript(
        "localStorage.removeItem('fenjue-e2e-storage')",
      );
      return;
    }
    if (networkOnly || failoverOnly) {
      Future<void> driver(String path) async {
        final client = HttpClient();
        try {
          final request = await client.postUrl(
            Uri.parse(
              '${const String.fromEnvironment('FENJUE_E2E_DRIVER_URL')}$path',
            ),
          );
          request.headers.set(
            'x-test-token',
            const String.fromEnvironment('FENJUE_E2E_DRIVER_TOKEN'),
          );
          final response = await request.close();
          expect(response.statusCode, 200);
          await response.drain<void>();
        } finally {
          client.close(force: true);
        }
      }

      final route = PairingCode.parse(code);
      String? reachable;
      for (final host in route.hosts) {
        try {
          final socket = await Socket.connect(
            host,
            route.port,
            timeout: const Duration(seconds: 2),
          );
          socket.destroy();
          reachable = host;
          break;
        } catch (_) {}
      }
      expect(
        reachable,
        isNotNull,
        reason: 'Prove target reachable before fault injection',
      );
      await controller.runJavaScript(
        '''window.__networkClosed=0;window.__networkReady=0;window.__networkClosedGenerations={};
        window.addEventListener('fenjue-native',e=>{if(e.detail.type==='closed'){window.__networkClosed++;window.__networkClosedGenerations[e.detail.generation]=(window.__networkClosedGenerations[e.detail.generation]||0)+1;}if(e.detail.type==='ready')window.__networkReady++;});''',
      );
      try {
        await driver('/network/drop');
        var blocked = false;
        try {
          final s = await Socket.connect(
            reachable!,
            route.port,
            timeout: const Duration(seconds: 2),
          );
          s.destroy();
        } catch (_) {
          blocked = true;
        }
        expect(
          blocked,
          isTrue,
          reason: 'Real target TCP packets must be blocked',
        );
        final detectionDeadline = DateTime.now().add(
          const Duration(seconds: 45),
        );
        var detected = false;
        while (!detected && DateTime.now().isBefore(detectionDeadline)) {
          await tester.pump();
          await Future<void>.delayed(const Duration(seconds: 1));
          detected =
              int.tryParse(
                (await controller.runJavaScriptReturningResult(
                  'window.__networkClosed',
                )).toString(),
              )! >
              0;
        }
        expect(
          detected,
          isTrue,
          reason: 'Silent network loss must invalidate old ready state',
        );
      } finally {
        if (!failoverOnly) await driver('/network/restore');
      }
      final recoveryDeadline = DateTime.now().add(const Duration(seconds: 90));
      var recovered = false;
      while (!recovered && DateTime.now().isBefore(recoveryDeadline)) {
        await tester.pump();
        await Future<void>.delayed(const Duration(seconds: 1));
        final state = await controller.runJavaScriptReturningResult(
          'window.__networkReady>0 && (document.body.innerText.includes("新建任务")||document.body.innerText.includes("New task"))',
        );
        recovered = state.toString() == 'true';
      }
      expect(
        recovered,
        isTrue,
        reason: 'Restore must establish fresh transport and workspace',
      );
      expect(
        (await controller.runJavaScriptReturningResult(
          'Object.values(window.__networkClosedGenerations).every(n=>n===1)',
        )).toString(),
        'true',
        reason: 'Each failed generation must close exactly once',
      );
      if (failoverOnly) {
        var stillBlocked = false;
        try {
          final socket = await Socket.connect(
            reachable!,
            route.port,
            timeout: const Duration(seconds: 2),
          );
          socket.destroy();
        } catch (_) {
          stillBlocked = true;
        }
        expect(
          stillBlocked,
          isTrue,
          reason: 'LAN must remain blocked after fresh transport recovery',
        );
        await expectNoMigrationOnboarding(view, 'failover-home');
        debugPrint(
          'ANDROID_E2E_FAILOVER: fresh target home while LAN remains blocked; continuing task/approval',
        );
      } else {
        await tester.pageBack();
        await tester.pump();
        expect(
          find.byType(ListTile),
          findsWidgets,
          reason: 'Network loss must preserve paired directory',
        );
        return;
      }
    }
    if (const bool.fromEnvironment('FENJUE_E2E_REVOKE_ONLY')) {
      final client = HttpClient();
      try {
        final request = await client.postUrl(
          Uri.parse(
            '${const String.fromEnvironment('FENJUE_E2E_DRIVER_URL')}/revoke',
          ),
        );
        request.headers.set(
          'x-test-token',
          const String.fromEnvironment('FENJUE_E2E_DRIVER_TOKEN'),
        );
        final response = await request.close();
        expect(response.statusCode, 200);
        await response.drain<void>();
      } finally {
        client.close(force: true);
      }
      await waitFor(
        () => find.text('电脑已撤销配对，请返回重新配对').evaluate().isNotEmpty,
        30,
      );
      await tester.pageBack();
      await tester.pump();
      expect(
        find.byType(ListTile),
        findsNothing,
        reason: 'Revoked target must be removed from secure directory',
      );
      return;
    }
    await controller.runJavaScript('''
      window.__mobileReadyCount = 0;
      window.__mobileClosedCount = 0;
      window.__mobileBridgeTrace = [];
      const originalStringify = JSON.stringify;
      JSON.stringify = function(value, ...args) {
        const p = value?.payload;
        if (p?.zcode_type === 'workspace-bridge-open') {
          window.__mobileBridgeTrace.push({generation:p.bridgeGeneration,recovery:!!p.recoveryId,workspace:p.workspaceKey,project:!!p.project});
        }
        return originalStringify.call(JSON, value, ...args);
      };
      window.addEventListener('fenjue-native', event => {
        if (event.detail.type === 'ready') window.__mobileReadyCount++;
        if (event.detail.type === 'closed') window.__mobileClosedCount++;
      });
    ''');
    final readyBeforeResume = int.parse(
      (await controller.runJavaScriptReturningResult(
        'window.__mobileReadyCount',
      )).toString(),
    );
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    // 长空闲后没有在途帧；paused禁用帧调度，此时pump会永远等不到帧。
    // 先投递完整恢复序列，再等待resumed下的实际绘制，不用超时绕过等待。
    expect(tester.binding.framesEnabled, isFalse);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    expect(tester.binding.framesEnabled, isTrue);
    await tester.pump();
    // 切回前台不再主动断开（docs/mobile/flutter-android-implementation.md「前后台恢复规则」）：
    // 原连接保持，只有原生心跳判定失联才会出现 closed 并重连。这里在原重连窗口内观察，
    // 断言没有新的 closed、没有新的 generation，页面仍停在任务首页。
    final settleDeadline = DateTime.now().add(const Duration(seconds: 20));
    String body = '';
    while (DateTime.now().isBefore(settleDeadline)) {
      await tester.pump();
      await Future<void>.delayed(const Duration(seconds: 1));
      body = (await controller.runJavaScriptReturningResult(
        'document.body.innerText',
      )).toString();
      if (body.contains('新建任务') || body.contains('New task')) break;
    }
    final readyAfterResume = int.parse(
      (await controller.runJavaScriptReturningResult(
        'window.__mobileReadyCount',
      )).toString(),
    );
    final closedAfterResume = int.parse(
      (await controller.runJavaScriptReturningResult(
        'window.__mobileClosedCount',
      )).toString(),
    );
    expect(
      closedAfterResume,
      0,
      reason: 'Resume must keep the existing connection: no closed event',
    );
    expect(
      readyAfterResume,
      readyBeforeResume,
      reason: 'Resume must not open a new generation while the link is alive',
    );
    expect(
      body.contains('新建任务') || body.contains('New task'),
      isTrue,
      reason: 'Resume must stay on the task home',
    );
    await expectNoMigrationOnboarding(view, 'resumed-home');
    // 隔离测试页面不含生产数据，用于后续业务交互验收定位。
    final surface = await controller.runJavaScriptReturningResult(
      'JSON.stringify({text:document.body.innerText,buttons:[...document.querySelectorAll("button")].map(b=>({text:b.innerText,label:b.getAttribute("aria-label")}))})',
    );
    debugPrint('ANDROID_E2E_SURFACE: $surface');
    await controller.runJavaScript('''
      (()=>{
        const button=document.querySelector('button[aria-label="新建任务"]');
        if(!button)throw Error('New task button missing');
        const r=button.getBoundingClientRect();
        if(!button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)))throw Error('New task button obstructed');
        button.click();
      })();
    ''');
    final editorDeadline = DateTime.now().add(const Duration(seconds: 90));
    var editorReady = false;
    while (!editorReady && DateTime.now().isBefore(editorDeadline)) {
      await tester.pump();
      await Future<void>.delayed(const Duration(seconds: 1));
      editorReady =
          (await controller.runJavaScriptReturningResult(
            '!!document.querySelector("[data-testid=v4-composer-input][contenteditable=true]")',
          )).toString() ==
          'true';
    }
    final compose = await controller.runJavaScriptReturningResult(
      'JSON.stringify({text:document.body.innerText,editors:[...document.querySelectorAll("textarea,[contenteditable=true]")].map(e=>({tag:e.tagName,placeholder:e.getAttribute("placeholder"),testid:e.getAttribute("data-testid")})),buttons:[...document.querySelectorAll("button")].map(b=>({text:b.innerText,label:b.getAttribute("aria-label"),testid:b.getAttribute("data-testid")}))})',
    );
    debugPrint('ANDROID_E2E_COMPOSER: $compose');
    debugPrint(
      'ANDROID_E2E_BRIDGES: ${await controller.runJavaScriptReturningResult('JSON.stringify(window.__mobileBridgeTrace)')}',
    );
    expect(
      editorReady,
      isTrue,
      reason: 'New task must load an editable composer',
    );
    expect(
      (await controller.runJavaScriptReturningResult(
        "(() => { const t=window.__mobileBridgeTrace; const i=t.findLastIndex(e=>e.project); return i>=0 && t.slice(i+1).every(e=>!e.recovery); })()",
      )).toString(),
      'true',
      reason: 'Old recovery must not supersede explicit draft navigation',
    );
    if (attachmentOnly) {
      await controller.runJavaScript('''
        (() => {
          const input = document.querySelector('input[type="file"]');
          const button = document.querySelector('button[data-testid="chat-attachment-button"]');
          if (!input || !button) throw Error('Composer attachment picker missing');
          window.__androidSelectedFiles = null;
          input.addEventListener('change', () => {
            window.__androidSelectedFiles = [...input.files].map(file => ({
              name: file.name,
              type: file.type,
              size: file.size,
            }));
          }, { once: true });
          button.click();
        })();
      ''');
      debugPrint(
        'ANDROID_E2E_ATTACHMENT_PICKER: select one image and one ordinary file in the Android system picker',
      );
      final pickerDeadline = DateTime.now().add(const Duration(minutes: 3));
      var pickerPaused = false;
      while (!pickerPaused && DateTime.now().isBefore(pickerDeadline)) {
        await Future<void>.delayed(const Duration(milliseconds: 250));
        final state = WidgetsBinding.instance.lifecycleState;
        pickerPaused =
            state == AppLifecycleState.paused ||
            state == AppLifecycleState.hidden;
      }
      expect(
        pickerPaused,
        isTrue,
        reason: 'Android system picker must take foreground from Flutter',
      );
      var pickerResumed = false;
      while (!pickerResumed && DateTime.now().isBefore(pickerDeadline)) {
        await Future<void>.delayed(const Duration(milliseconds: 250));
        pickerResumed =
            WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed;
      }
      expect(
        pickerResumed,
        isTrue,
        reason: 'Flutter must resume after the Android system picker closes',
      );
      var selectedFilesReady = false;
      while (!selectedFilesReady && DateTime.now().isBefore(pickerDeadline)) {
        await tester.pump();
        await Future<void>.delayed(const Duration(milliseconds: 500));
        selectedFilesReady =
            (await controller.runJavaScriptReturningResult('''
              (() => {
                const files = window.__androidSelectedFiles;
                return Array.isArray(files) && files.length === 2 &&
                  files.every(file => file.size > 0 && file.name) &&
                  files.some(file => file.type.startsWith('image/')) &&
                  files.some(file => !file.type.startsWith('image/'));
              })()
            ''')).toString() ==
            'true';
      }
      expect(
        selectedFilesReady,
        isTrue,
        reason:
            'System picker must return one image and one ordinary file to WebView',
      );
      await controller.runJavaScript('''
        const editor = document.querySelector('[data-testid="v4-composer-input"]');
        editor.focus();
        document.execCommand('insertText', false, 'E2E_FENJUE_MOBILE_SEND');
      ''');
      final sendDeadline = DateTime.now().add(const Duration(minutes: 3));
      var canSendAttachments = false;
      while (!canSendAttachments && DateTime.now().isBefore(sendDeadline)) {
        await tester.pump();
        await Future<void>.delayed(const Duration(milliseconds: 500));
        canSendAttachments =
            (await controller.runJavaScriptReturningResult(
              '!!document.querySelector("[data-testid=v4-composer-send]:not(:disabled)")',
            )).toString() ==
            'true';
      }
      expect(
        canSendAttachments,
        isTrue,
        reason: 'Both paired attachments must finish uploading before send',
      );
      await controller.runJavaScript(
        'document.querySelector("[data-testid=v4-composer-send]").click()',
      );
      final replyDeadline = DateTime.now().add(const Duration(seconds: 90));
      var sentWithAttachments = false;
      while (!sentWithAttachments && DateTime.now().isBefore(replyDeadline)) {
        await tester.pump();
        await Future<void>.delayed(const Duration(seconds: 1));
        sentWithAttachments =
            (await controller.runJavaScriptReturningResult('''
              (() => {
                const body = document.body.innerText;
                const files = window.__androidSelectedFiles ?? [];
                return body.includes('E2E_FENJUE_MOBILE_REPLY') &&
                  files.length === 2 && files.every(file => body.includes(file.name));
              })()
            ''')).toString() ==
            'true';
      }
      expect(
        sentWithAttachments,
        isTrue,
        reason:
            'Target response and both sent attachment names must appear in the session',
      );
      debugPrint(
        'ANDROID_E2E_ATTACHMENTS: image and ordinary file sent successfully',
      );
      return;
    }

    await controller.runJavaScript('''
      const editor = document.querySelector('[data-testid="v4-composer-input"]');
      editor.focus();
      // origin稳定后旧测试草稿可能保留；明确选中替换，确保本次只发送指定的验收输入。
      const range = document.createRange();
      range.selectNodeContents(editor);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.execCommand('insertText', false, 'E2E_FENJUE_MOBILE_SEND');
    ''');
    final sendDeadline = DateTime.now().add(const Duration(seconds: 30));
    var canSend = false;
    while (!canSend && DateTime.now().isBefore(sendDeadline)) {
      await tester.pump();
      await Future<void>.delayed(const Duration(milliseconds: 200));
      canSend =
          (await controller.runJavaScriptReturningResult(
            '!!document.querySelector("[data-testid=v4-composer-send]:not(:disabled)")',
          )).toString() ==
          'true';
    }
    expect(canSend, isTrue, reason: 'Input must enable the real send button');
    await controller.runJavaScript(
      'document.querySelector("[data-testid=v4-composer-send]").click()',
    );
    final replyDeadline = DateTime.now().add(const Duration(seconds: 90));
    var replied = false;
    while (!replied && DateTime.now().isBefore(replyDeadline)) {
      await tester.pump();
      await Future<void>.delayed(const Duration(seconds: 1));
      replied = (await controller.runJavaScriptReturningResult(
        'document.body.innerText',
      )).toString().contains('E2E_FENJUE_MOBILE_REPLY');
    }
    if (!replied) {
      debugPrint(
        'ANDROID_E2E_SEND_FAILURE: ${await controller.runJavaScriptReturningResult('document.body.innerText')}',
      );
    }
    expect(
      replied,
      isTrue,
      reason: 'Real Host/CLI response must return to Android',
    );
    Future<void> waitJs(String expression, String reason) async {
      final until = DateTime.now().add(const Duration(seconds: 90));
      while (DateTime.now().isBefore(until)) {
        await tester.pump();
        if ((await controller.runJavaScriptReturningResult(
              expression,
            )).toString() ==
            'true') {
          return;
        }
        await Future<void>.delayed(const Duration(milliseconds: 500));
      }
      fail(
        '$reason: ${await controller.runJavaScriptReturningResult('document.body.innerText')}',
      );
    }

    Future<Map<String, dynamic>> fixtureStatus([
      String path = '/approval-status',
    ]) async {
      final client = HttpClient();
      try {
        final request = await client.getUrl(
          Uri.parse('http://10.0.2.2:19328$path'),
        );
        final response = await request.close();
        expect(response.statusCode, 200);
        return jsonDecode(await utf8.decoder.bind(response).join())
            as Map<String, dynamic>;
      } finally {
        client.close(force: true);
      }
    }

    if (reconcileOnly) {
      Future<Map<String, dynamic>> faultDriver(String path) async {
        final client = HttpClient();
        try {
          final request = await client.postUrl(
            Uri.parse(
              '${const String.fromEnvironment('FENJUE_E2E_DRIVER_URL')}$path',
            ),
          );
          request.headers.set(
            'x-test-token',
            const String.fromEnvironment('FENJUE_E2E_DRIVER_TOKEN'),
          );
          final response = await request.close();
          expect(response.statusCode, 200);
          final body = await utf8.decoder.bind(response).join();
          return body.isEmpty ? {} : jsonDecode(body) as Map<String, dynamic>;
        } finally {
          client.close(force: true);
        }
      }

      await waitJs(
        '!!document.querySelector("[data-testid=v4-composer-input][contenteditable=true]")',
        'Existing task composer must be ready before ACK fault',
      );
      await controller.runJavaScript('''
        (()=>{
          const original = JSON.stringify;
          window.__faultClosed=0;window.__faultReady=0;window.__faultClosedGenerations={};
          window.addEventListener('fenjue-native',e=>{
            if(e.detail.type==='closed'){window.__faultClosed++;window.__faultClosedGenerations[e.detail.generation]=(window.__faultClosedGenerations[e.detail.generation]||0)+1;}
            if(e.detail.type==='ready')window.__faultReady++;
          });
          JSON.stringify=function(value,...args){
            const raw=original.call(JSON,value,...args);
            const p=value?.payload;
            if(value?.type==='send'&&p?.zcode_type==='rpc-frame'&&typeof p.dataBase64==='string'){
              const binary=atob(p.dataBase64);
              if(binary.includes('sendConversationCommandV4')&&binary.includes('sendText')&&binary.includes('E2E_FENJUE_MOBILE_RECONCILE')){
                window.__heldAdmission ??= raw;
                return '{}';
              }
            }
            return raw;
          };
          window.__restoreAdmissionHook=()=>{JSON.stringify=original;delete window.__heldAdmission;};
          window.__releaseAdmission=()=>{const raw=window.__heldAdmission;if(!raw)throw Error('Admission frame absent');window.__restoreAdmissionHook();window.FenJueNative.postMessage(raw);};
          const editor=document.querySelector('[data-testid=v4-composer-input]');
          editor.focus();const range=document.createRange();range.selectNodeContents(editor);const selected=window.getSelection();selected.removeAllRanges();selected.addRange(range);document.execCommand('insertText',false,'E2E_FENJUE_MOBILE_RECONCILE');
        })();
      ''');
      var observedDrops = 0;
      try {
        await waitJs(
          '!!document.querySelector("[data-testid=v4-composer-send]:not(:disabled)")',
          'Reconciliation input must be sendable',
        );
        await controller.runJavaScript(
          'document.querySelector("[data-testid=v4-composer-send]").click()',
        );
        await waitJs(
          '!!window.__heldAdmission',
          'Exact sendText admission frame must be held before packet loss',
        );
        await faultDriver('/network/drop-inbound');
        await controller.runJavaScript('window.__releaseAdmission()');
        final acceptedUntil = DateTime.now().add(const Duration(seconds: 60));
        var seen = false;
        while (DateTime.now().isBefore(acceptedUntil)) {
          final status = await fixtureStatus('/send-status');
          if (status['reconcileRequests'] == 1) {
            seen = true;
            break;
          }
          await tester.pump();
          await Future<void>.delayed(const Duration(milliseconds: 500));
        }
        expect(
          seen,
          isTrue,
          reason:
              'Target CLI must receive input while return packets are dropped',
        );
        expect(
          (await controller.runJavaScriptReturningResult(
            "document.body.innerText.includes('E2E_FENJUE_MOBILE_RECONCILED')",
          )).toString(),
          'false',
          reason: 'Reply must not arrive during inbound packet loss',
        );
        await waitJs(
          'window.__faultClosed>0',
          'Native liveness must detect the one-way silent loss',
        );
        observedDrops =
            ((await faultDriver('/network/status'))['droppedPackets'] as num)
                .toInt();
        expect(
          observedDrops,
          greaterThan(0),
          reason: 'Kernel packet loss must actually occur',
        );
      } finally {
        await faultDriver('/network/restore');
        await controller.runJavaScript('window.__restoreAdmissionHook?.()');
      }
      await waitJs(
        "window.__faultReady>0 && document.body.innerText.includes('E2E_FENJUE_MOBILE_RECONCILED')",
        'Reconnect snapshot must recover accepted input result',
      );
      expect(
        (await fixtureStatus('/send-status'))['reconcileRequests'],
        1,
        reason: 'Unknown ACK must not cause a second model execution',
      );
      expect(
        (await controller.runJavaScriptReturningResult(
          "document.body.innerText.split(String.fromCharCode(10)).filter(line=>line.trim()==='E2E_FENJUE_MOBILE_RECONCILE').length",
        )).toString(),
        '1',
        reason:
            'Accepted input and optimistic draft must reconcile to one user message',
      );
      expect(
        (await controller.runJavaScriptReturningResult(
          "document.body.innerText.split('E2E_FENJUE_MOBILE_RECONCILED').length-1",
        )).toString(),
        '1',
        reason: 'Recovered final reply must appear exactly once',
      );
      expect(
        (await controller.runJavaScriptReturningResult(
          'Object.values(window.__faultClosedGenerations).every(n=>n===1)',
        )).toString(),
        'true',
      );
      debugPrint(
        'ANDROID_E2E_RECONCILED: kernelDrops=$observedDrops, one input, one model execution, one reply',
      );
      return;
    }

    await waitJs(
      '!!document.querySelector("[data-testid=v4-composer-input][contenteditable=true]")',
      'Composer must return after completed input',
    );
    await controller.runJavaScript('''
      document.querySelector('[data-testid="v4-composer-input"]').focus();
      document.execCommand('insertText', false, 'E2E_FENJUE_MOBILE_APPROVAL');
    ''');
    await waitJs(
      '!!document.querySelector("[data-testid=v4-composer-send]:not(:disabled)")',
      'Approval input must be sendable',
    );
    await controller.runJavaScript(
      'document.querySelector("[data-testid=v4-composer-send]").click()',
    );
    const permissionSelector =
        '[role="listbox"][aria-label="需要权限"],[role="listbox"][aria-label="Permission required"]';
    await waitJs(
      '!!document.querySelector(${jsonEncode(permissionSelector)})',
      'Write must request approval on Android',
    );
    expect(
      (await fixtureStatus())['exists'],
      isFalse,
      reason: 'Write must not execute before approval',
    );
    await controller.runJavaScript(
      'document.querySelector(${jsonEncode(permissionSelector)})?.querySelector("button[role=option]")?.click()',
    );
    await waitJs(
      '!document.querySelector(${jsonEncode(permissionSelector)})',
      'Approval must dismiss after allowing',
    );
    await waitJs(
      'document.body.innerText.includes("E2E_FENJUE_MOBILE_APPROVED")',
      'Approved tool must return final response',
    );
    expect((await fixtureStatus())['content'], 'E2E_FENJUE_MOBILE_WRITTEN\n');
  });
}
