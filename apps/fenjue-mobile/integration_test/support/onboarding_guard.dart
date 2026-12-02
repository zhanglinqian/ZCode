import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:webview_flutter/webview_flutter.dart';

/// 只记录隔离验收中的错误分类和数量，不导出发现的配置项或原生桥能力。
Future<void> expectNoMigrationOnboarding(
  WebViewWidget view,
  String phase,
) async {
  final controller = view.platform.params.controller;
  final present = (await controller.runJavaScriptReturningResult(
    '!!document.querySelector("[data-testid=onboarding-migration-dialog]")',
  )).toString();
  if (present == 'true') {
    final diagnostic = await controller.runJavaScriptReturningResult(r'''
      JSON.stringify((()=>{
        const node=document.querySelector('[data-testid=onboarding-migration-dialog]');
        const key=Object.keys(node).find(k=>k.startsWith('__reactFiber$'));
        let fiber=node[key];
        for(let depth=0;fiber&&depth<60;depth++,fiber=fiber.return){
          let hook=fiber.memoizedState;
          for(let index=0;hook&&index<80;index++,hook=hook.next){
            const state=hook.memoizedState;
            if(state&&typeof state==='object'&&'open' in state&&'discovery' in state&&'selectedKeys' in state){
              const error=String(state.error??'').split(' ').map(part=>part.startsWith('http')||part.startsWith('/')||part.includes(String.fromCharCode(92))?'<location>':part.length>80?'<value>':part).join(' ');
              return {open:state.open,loading:state.loading,agents:state.discovery?.agents?.length??null,error:error.slice(0,240)};
            }
          }
        }
        return {stateFound:false};
      })())
    ''');
    debugPrint('ANDROID_E2E_ONBOARDING_ERROR: $phase $diagnostic');
  }
  expect(
    present,
    'false',
    reason: 'Transport recovery must not open migration onboarding ($phase)',
  );
}
