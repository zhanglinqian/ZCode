import 'package:flutter/material.dart';

// 移动端视觉规范，与一源客户端 UI 统一方案同一套取值：
// 浅灰页面底 + 无描边白卡（圆角 14、elevation 1、柔和阴影）+ 琥珀浅底提示卡。
abstract final class AppColors {
  static const primary = Color(0xFFD84315);
  static const pageBackground = Color(0xFFF6F7F9);
  static const card = Colors.white;
  static const notice = Color(0xFFB7791F);
}

ThemeData buildLightTheme() {
  final scheme = ColorScheme.fromSeed(
    seedColor: AppColors.primary,
    brightness: Brightness.light,
  );
  return _baseTheme(
    scheme.copyWith(primary: AppColors.primary),
    AppColors.pageBackground,
  );
}

ThemeData buildDarkTheme() {
  final scheme = ColorScheme.fromSeed(
    seedColor: AppColors.primary,
    brightness: Brightness.dark,
  );
  return _baseTheme(scheme, const Color(0xFF121212));
}

ThemeData _baseTheme(ColorScheme scheme, Color pageBackground) => ThemeData(
  useMaterial3: true,
  colorScheme: scheme,
  scaffoldBackgroundColor: pageBackground,
  appBarTheme: AppBarTheme(
    backgroundColor: scheme.brightness == Brightness.light
        ? AppColors.card
        : scheme.surface,
    surfaceTintColor: Colors.transparent,
    elevation: 0,
    scrolledUnderElevation: 0,
    centerTitle: false,
    titleTextStyle: TextStyle(
      color: scheme.onSurface,
      fontSize: 20,
      fontWeight: FontWeight.w700,
    ),
  ),
  cardTheme: CardThemeData(
    color: scheme.brightness == Brightness.light
        ? AppColors.card
        : scheme.surfaceContainerLow,
    elevation: 1,
    shadowColor: Colors.black.withValues(alpha: 0.12),
    surfaceTintColor: Colors.transparent,
    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
    margin: EdgeInsets.zero,
  ),
  filledButtonTheme: FilledButtonThemeData(
    style: FilledButton.styleFrom(
      minimumSize: const Size(48, 44),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
    ),
  ),
  outlinedButtonTheme: OutlinedButtonThemeData(
    style: OutlinedButton.styleFrom(
      minimumSize: const Size(48, 44),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
    ),
  ),
  inputDecorationTheme: InputDecorationTheme(
    filled: true,
    fillColor: scheme.brightness == Brightness.light
        ? AppColors.card
        : scheme.surfaceContainerLow,
    border: OutlineInputBorder(
      borderRadius: BorderRadius.circular(14),
      borderSide: BorderSide(color: scheme.outlineVariant),
    ),
    enabledBorder: OutlineInputBorder(
      borderRadius: BorderRadius.circular(14),
      borderSide: BorderSide(color: scheme.outlineVariant),
    ),
    focusedBorder: OutlineInputBorder(
      borderRadius: BorderRadius.circular(14),
      borderSide: BorderSide(color: scheme.primary, width: 1.5),
    ),
  ),
  chipTheme: ChipThemeData(
    backgroundColor: scheme.primary.withValues(alpha: 0.12),
    side: BorderSide.none,
    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
    labelStyle: const TextStyle(fontSize: 11, fontWeight: FontWeight.w600),
  ),
  snackBarTheme: SnackBarThemeData(
    behavior: SnackBarBehavior.floating,
    shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
  ),
  dividerTheme: DividerThemeData(
    color: scheme.outlineVariant.withValues(alpha: 0.6),
  ),
);
