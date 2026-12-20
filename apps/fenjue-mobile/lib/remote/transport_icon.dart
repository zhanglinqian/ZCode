import 'package:flutter/material.dart';

/// 一条已建立连接的承载（docs/mobile/flutter-android-implementation.md「连接方式的展示」）。
enum DeviceTransport { lan, relay }

String deviceTransportLabel(DeviceTransport transport) => switch (transport) {
  DeviceTransport.lan => '局域网直连',
  DeviceTransport.relay => '经中继',
};

/// 会话实际使用的承载：局域网候选拨号拿到通道就是局域网，回落中继就是中继。
DeviceTransport sessionTransport({required bool usedLan}) =>
    usedLan ? DeviceTransport.lan : DeviceTransport.relay;

/// 与桌面端同形的承载图标：局域网直连是两个设备节点一条直线；经中继是中间多一个中转节点、
/// 上方两道短弧。它是「方式」不是「状态」，所以用中性色（默认前景色），不用成功/警告色。
class TransportIcon extends StatelessWidget {
  final DeviceTransport transport;

  const TransportIcon(this.transport, {super.key});

  @override
  Widget build(BuildContext context) => Semantics(
    label: deviceTransportLabel(transport),
    child: ExcludeSemantics(
      child: CustomPaint(
        size: const Size.square(18),
        painter: TransportPainter(
          transport,
          Theme.of(context).colorScheme.onSurfaceVariant,
        ),
      ),
    ),
  );
}

class TransportPainter extends CustomPainter {
  final DeviceTransport transport;
  final Color color;
  TransportPainter(this.transport, this.color);

  @override
  void paint(Canvas canvas, Size size) {
    // 图形按 24×24 设计，按实际尺寸等比缩放。
    canvas.scale(size.width / 24, size.height / 24);
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 2
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    final node = RRect.fromRectAndRadius(
      const Rect.fromLTWH(0, 0, 6, 8),
      Radius.circular(1.5),
    );
    switch (transport) {
      case DeviceTransport.lan:
        canvas.drawRRect(node.shift(const Offset(2, 8)), paint);
        canvas.drawRRect(node.shift(const Offset(16, 8)), paint);
        canvas.drawLine(const Offset(8, 12), const Offset(16, 12), paint);
      case DeviceTransport.relay:
        final small = RRect.fromRectAndRadius(
          const Rect.fromLTWH(0, 0, 5, 6),
          Radius.circular(1.5),
        );
        canvas.drawRRect(small.shift(const Offset(1, 9)), paint);
        canvas.drawRRect(small.shift(const Offset(18, 9)), paint);
        canvas.drawLine(const Offset(6, 12), const Offset(10.4, 12), paint);
        canvas.drawLine(const Offset(13.6, 12), const Offset(18, 12), paint);
        canvas.drawCircle(
          const Offset(12, 13),
          1.6,
          Paint()
            ..color = color
            ..style = PaintingStyle.fill,
        );
        canvas.drawArc(
          Rect.fromCircle(center: const Offset(12, 10.5), radius: 3.5),
          -2.2,
          1.4,
          false,
          paint,
        );
        canvas.drawArc(
          Rect.fromCircle(center: const Offset(12, 10.5), radius: 6.4),
          -2.1,
          1.2,
          false,
          paint,
        );
    }
  }

  @override
  bool shouldRepaint(TransportPainter oldDelegate) =>
      oldDelegate.transport != transport || oldDelegate.color != color;
}
