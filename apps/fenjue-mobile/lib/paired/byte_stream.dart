import 'dart:io';
import 'dart:typed_data';

abstract interface class DeviceByteStream {
  Stream<Uint8List> get input;
  void write(List<int> bytes);
  Future<void> close();
}

class LanByteStream implements DeviceByteStream {
  final Socket _socket;
  LanByteStream._(this._socket);
  static Future<LanByteStream> connect(String host, int port) async {
    final socket = await Socket.connect(
      host,
      port,
      timeout: const Duration(milliseconds: 1500),
    );
    socket.setOption(SocketOption.tcpNoDelay, true);
    return LanByteStream._(socket);
  }

  @override
  Stream<Uint8List> get input => _socket;
  @override
  void write(List<int> bytes) => _socket.add(bytes);
  @override
  Future<void> close() async {
    _socket.destroy();
  }
}
