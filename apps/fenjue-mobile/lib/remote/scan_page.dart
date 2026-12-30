import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';
import 'package:getwidget/getwidget.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import '../paired/pairing_code.dart';
import '../theme.dart';

class PairingScanPage extends StatefulWidget {
  const PairingScanPage({super.key});
  @override
  State<PairingScanPage> createState() => _PairingScanPageState();
}

class _PairingScanPageState extends State<PairingScanPage> {
  final _scanner = MobileScannerController(formats: [BarcodeFormat.qrCode]);
  final _imagePicker = ImagePicker();
  bool _accepted = false;
  bool _selectingImage = false;
  String? _error;

  @override
  void dispose() {
    _scanner.dispose();
    super.dispose();
  }

  Future<void> _selectFromGallery() async {
    if (_accepted || _selectingImage) return;
    setState(() {
      _selectingImage = true;
      _error = null;
    });

    try {
      // 原入口只识别实时相机画面，已保存的二维码图片无法提交；静态分析复用同一解码器，选图期间停相机避免并发占用。
      await _scanner.stop();
      final image = await _imagePicker.pickImage(source: ImageSource.gallery);
      if (!mounted || image == null) return;

      final capture = await _scanner.analyzeImage(
        image.path,
        formats: [BarcodeFormat.qrCode],
      );
      if (!mounted) return;

      final codes = <String>{};
      for (final barcode in capture?.barcodes ?? const <Barcode>[]) {
        final raw = barcode.rawValue;
        if (raw == null) continue;
        try {
          PairingCode.parse(raw);
          codes.add(raw);
        } on FormatException {
          // 相册图片可能包含其它二维码；只统计通过配对协议和有效期校验的码。
        }
      }

      if (codes.length != 1) {
        setState(
          () => _error = codes.isEmpty
              ? '图片中没有有效的电脑配对码，请选择清晰且未过期的二维码'
              : '图片中包含多个有效配对码，请每次只选择一张码图',
        );
        return;
      }

      _accepted = true;
      Navigator.of(context).pop(codes.single);
    } catch (_) {
      if (mounted) setState(() => _error = '无法读取这张图片，请换一张清晰的二维码图片');
    } finally {
      if (mounted) {
        if (!_accepted) {
          try {
            await _scanner.start();
          } catch (_) {
            if (mounted) {
              setState(() => _error = '相机未能恢复，请返回后重新打开扫码页面');
            }
          }
        }
        if (mounted) setState(() => _selectingImage = false);
      }
    }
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
        Align(
          alignment: Alignment.bottomCenter,
          child: SafeArea(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  if (_error != null)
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
                      child: Text(_error!),
                    ),
                  if (_error != null) const SizedBox(height: 10),
                  GFButton(
                    onPressed: _selectingImage ? null : _selectFromGallery,
                    icon: _selectingImage
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.photo_library_outlined, size: 18),
                    text: _selectingImage ? '正在识别…' : '从相册选择二维码',
                    shape: GFButtonShape.pills,
                    color: Theme.of(context).colorScheme.primary,
                    blockButton: true,
                  ),
                ],
              ),
            ),
          ),
        ),
      ],
    ),
  );
}
