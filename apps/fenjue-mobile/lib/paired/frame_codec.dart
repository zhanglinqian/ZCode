import 'dart:convert';
import 'dart:typed_data';

/// 桌面协议：四字节大端长度，随后是 UTF-8 JSON。
const maxFrameBytes = 25 * 1024 * 1024;

Uint8List encodeFrame(Object? value) {
  final body = utf8.encode(jsonEncode(value));
  if (body.length > maxFrameBytes) {
    throw const FormatException('paired-device.frame.tooLarge');
  }
  final frame = Uint8List(4 + body.length);
  ByteData.sublistView(frame).setUint32(0, body.length, Endian.big);
  frame.setRange(4, frame.length, body);
  return frame;
}

/// 分块复制进当前帧，避免 TCP 分片到达时反复复制完整待解码缓冲。
class FrameDecoder {
  final void Function(Object? frame) onFrame;
  final Uint8List _header = Uint8List(4);
  int _headerUsed = 0;
  Uint8List? _body;
  int _bodyUsed = 0;
  bool _failed = false;

  FrameDecoder(this.onFrame);

  void push(List<int> chunk) {
    if (_failed) throw StateError('paired-device.frame.decoderClosed');
    var offset = 0;
    try {
      while (offset < chunk.length) {
        if (_body == null) {
          final count = (4 - _headerUsed).clamp(0, chunk.length - offset);
          _header.setRange(_headerUsed, _headerUsed + count, chunk, offset);
          _headerUsed += count;
          offset += count;
          if (_headerUsed != 4) continue;
          final length = ByteData.sublistView(_header).getUint32(0, Endian.big);
          if (length == 0 || length > maxFrameBytes) {
            throw const FormatException('paired-device.frame.invalidLength');
          }
          _body = Uint8List(length);
        }
        final body = _body!;
        final count = (body.length - _bodyUsed).clamp(0, chunk.length - offset);
        body.setRange(_bodyUsed, _bodyUsed + count, chunk, offset);
        _bodyUsed += count;
        offset += count;
        if (_bodyUsed == body.length) {
          final value = jsonDecode(utf8.decode(body));
          _body = null;
          _bodyUsed = 0;
          _headerUsed = 0;
          onFrame(value);
        }
      }
    } catch (_) {
      // 解码失败后禁止接收后续帧，防止攻击者让流重新对齐后继续执行请求。
      _failed = true;
      _body = null;
      rethrow;
    }
  }
}
