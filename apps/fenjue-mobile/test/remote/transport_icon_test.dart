// 设备列表的承载标记（docs/mobile/flutter-android-implementation.md「连接方式的展示」）。
//
// 此前连接走的是局域网还是中继只在会话页的日志里。这里钉住三件事：
// - 会话承载的判定：LAN、P2P 和 relay 只在对应通道完成握手后投影；
// - 三种图形画法不同（P2P 使用交叉弧，中继有转发节点），承载或颜色变化时重绘；
// - 图标带无障碍说明，与文字标签一致。
//
// 会话页里「通道建立后调用一次 onTransport」的接线依赖 WebView 插件，单元测试驱动不了，
// 由真机验证（手机连 Mac 后列表里 Mac 应显示「局域网直连」）。
import 'package:fenjue_mobile/remote/transport_icon.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

/// 只记录用到的绘制调用；其余 Canvas 方法由 Fake 兜住。
class _RecordingCanvas extends Fake implements Canvas {
  final lines = <List<Offset>>[];
  final rects = <RRect>[];
  final circles = <Offset>[];
  final arcs = <Rect>[];
  double? scaleX;

  @override
  void scale(double sx, [double? sy]) => scaleX = sx;

  @override
  void drawLine(Offset p1, Offset p2, Paint paint) => lines.add([p1, p2]);

  @override
  void drawRRect(RRect rrect, Paint paint) => rects.add(rrect);

  @override
  void drawCircle(Offset c, double radius, Paint paint) => circles.add(c);

  @override
  void drawArc(
    Rect rect,
    double startAngle,
    double sweepAngle,
    bool useCenter,
    Paint paint,
  ) => arcs.add(rect);
}

_RecordingCanvas _paint(
  DeviceTransport transport, [
  Color color = const Color(0xff888888),
]) {
  final canvas = _RecordingCanvas();
  TransportPainter(transport, color).paint(canvas, const Size.square(18));
  return canvas;
}

void main() {
  group('会话承载的判定', () {
    test('LAN、P2P 与中继分别映射为实际承载', () {
      expect(sessionTransport(usedLan: true), DeviceTransport.lan);
      expect(
        sessionTransport(usedLan: false, usedP2p: true),
        DeviceTransport.p2p,
      );
      expect(sessionTransport(usedLan: false), DeviceTransport.relay);
    });

    test('标签与枚举一一对应', () {
      expect(deviceTransportLabel(DeviceTransport.lan), '局域网直连');
      expect(deviceTransportLabel(DeviceTransport.p2p), 'P2P 直连');
      expect(deviceTransportLabel(DeviceTransport.relay), '经中继');
    });
  });

  group('图形', () {
    test('局域网直连：两个设备节点、一条直线，没有中转节点', () {
      final canvas = _paint(DeviceTransport.lan);
      expect(canvas.rects, hasLength(2));
      expect(canvas.lines, hasLength(1));
      expect(canvas.circles, isEmpty);
      expect(canvas.arcs, isEmpty);
    });

    test('P2P：两个设备节点、两段直线与两道交叉弧，没有中转节点', () {
      final canvas = _paint(DeviceTransport.p2p);
      expect(canvas.rects, hasLength(2));
      expect(canvas.lines, hasLength(2));
      expect(canvas.circles, isEmpty);
      expect(canvas.arcs, hasLength(2));
    });

    test('经中继：两个设备节点、两段折线、一个中转节点、两道弧', () {
      final canvas = _paint(DeviceTransport.relay);
      expect(canvas.rects, hasLength(2));
      expect(canvas.lines, hasLength(2));
      expect(canvas.circles, hasLength(1));
      expect(canvas.arcs, hasLength(2));
    });

    test('按实际尺寸等比缩放（图形按 24 设计）', () {
      expect(_paint(DeviceTransport.lan).scaleX, closeTo(18 / 24, 1e-9));
    });

    test('承载或颜色变化时重绘，否则不重绘', () {
      const c1 = Color(0xff888888), c2 = Color(0xff999999);
      expect(
        TransportPainter(
          DeviceTransport.lan,
          c1,
        ).shouldRepaint(TransportPainter(DeviceTransport.relay, c1)),
        isTrue,
      );
      expect(
        TransportPainter(
          DeviceTransport.lan,
          c1,
        ).shouldRepaint(TransportPainter(DeviceTransport.lan, c2)),
        isTrue,
      );
      expect(
        TransportPainter(
          DeviceTransport.lan,
          c1,
        ).shouldRepaint(TransportPainter(DeviceTransport.lan, c1)),
        isFalse,
      );
    });
  });

  group('图标', () {
    testWidgets('带与标签一致的无障碍说明、18×18 尺寸，明暗主题下都用各自的中性色', (tester) async {
      for (final brightness in [Brightness.dark, Brightness.light]) {
        await tester.pumpWidget(
          MaterialApp(
            theme: ThemeData(brightness: brightness),
            home: const Scaffold(
              body: Center(child: TransportIcon(DeviceTransport.relay)),
            ),
          ),
        );
        // MaterialApp 切换主题有过渡动画：等动画结束再取颜色，否则拿到的是旧主题。
        await tester.pumpAndSettle();
        final handle = tester.ensureSemantics();
        expect(find.bySemanticsLabel('经中继'), findsOne);
        final paint = find.descendant(
          of: find.byType(TransportIcon),
          matching: find.byType(CustomPaint),
        );
        expect(tester.getSize(paint), const Size.square(18));
        // 画面用主题的中性前景色：暗色与亮色主题下各取各的颜色。
        final painter =
            tester.widget<CustomPaint>(paint).painter! as TransportPainter;
        final expected = ThemeData(
          brightness: brightness,
        ).colorScheme.onSurfaceVariant;
        expect(painter.color, expected);
        handle.dispose();
      }
    });
  });
}
