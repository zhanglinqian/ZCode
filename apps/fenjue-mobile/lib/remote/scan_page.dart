import 'package:flutter/material.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import '../paired/pairing_code.dart';

class PairingScanPage extends StatefulWidget {
  const PairingScanPage({super.key});
  @override
  State<PairingScanPage> createState() => _PairingScanPageState();
}

class _PairingScanPageState extends State<PairingScanPage> {
  final _scanner = MobileScannerController(formats: [BarcodeFormat.qrCode]);
  bool _accepted = false;
  String? _error;
  @override
  void dispose() {
    _scanner.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('扫描电脑配对码')),
    body: Stack(
      children: [
        MobileScanner(
          controller: _scanner,
          onDetect: (capture) {
            if (_accepted) return;
            for (final barcode in capture.barcodes) {
              final raw = barcode.rawValue;
              if (raw == null) continue;
              try {
                PairingCode.parse(raw);
                _accepted = true;
                Navigator.of(context).pop(raw);
                return;
              } catch (_) {
                setState(() => _error = '请扫描电脑生成的有效配对码');
              }
            }
          },
          errorBuilder: (context, error) =>
              const Center(child: Text('无法使用相机，请检查相机权限，或返回粘贴配对码')),
        ),
        if (_error != null)
          Align(
            alignment: Alignment.bottomCenter,
            child: SafeArea(
              child: Card(
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Text(_error!),
                ),
              ),
            ),
          ),
      ],
    ),
  );
}
