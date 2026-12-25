import 'package:flutter/material.dart';

/// 一条已建立连接的承载（docs/paired-devices/p2p-nat-traversal.md §6）。
enum DeviceTransport { lan, p2p, relay }

String deviceTransportLabel(DeviceTransport transport) => switch (transport) {
  DeviceTransport.lan => '局域网直连',
  DeviceTransport.p2p => 'P2P 直连',
  DeviceTransport.relay => '经中继',
};

/// 会话实际使用的承载；只在相应 ByteStream 完成设备 hello 后报告。
DeviceTransport sessionTransport({
  required bool usedLan,
  bool usedP2p = false,
}) => usedLan
    ? DeviceTransport.lan
    : usedP2p
    ? DeviceTransport.p2p
    : DeviceTransport.relay;

/// 三种方式沿用同一对端点：LAN 是直线，P2P 是交叉弧线，中继在中间增加转发节点。
/// 它是「方式」不是「状态」，所以用中性色（默认前景色），不用成功/警告色。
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
      case DeviceTransport.p2p:
        final small = RRect.fromRectAndRadius(
          const Rect.fromLTWH(0, 0, 5, 6),
          Radius.circular(1.5),
        );
        canvas.drawRRect(small.shift(const Offset(1, 9)), paint);
        canvas.drawRRect(small.shift(const Offset(18, 9)), paint);
        canvas.drawLine(const Offset(6, 12), const Offset(8, 12), paint);
        canvas.drawLine(const Offset(16, 12), const Offset(18, 12), paint);
        canvas.drawArc(
          const Rect.fromLTWH(7.5, 6.5, 9, 6),
          0.2,
          2.5,
          false,
          paint,
        );
        canvas.drawArc(
          const Rect.fromLTWH(7.5, 11.5, 9, 6),
          3.3,
          2.5,
          false,
          paint,
        );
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
