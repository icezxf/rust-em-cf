import 'package:flutter/material.dart';

// ---------------------------------------------------------------------------
// 设计 token（深色，运营/管理工具方向：低饱和底色 + 单一冷青强调色 + 克制的描边）
// ---------------------------------------------------------------------------
// 深海军蓝层次（不用近纯黑：底 → 卡片 → 内嵌块逐级提亮，靠明度差和细描边分层）
const kBg = Color(0xFF0D141F);
const kBgTop = Color(0xFF16283C); // 页面顶部环境光
const kPanel = Color(0xFF172131);
const kPanel2 = Color(0xFF1F2C3F);
const kBorder = Color(0xFF2A384B);
const kBorderStrong = Color(0xFF3D4F67);
const kAccent = Color(0xFF52C7F8);
const kAccentInk = Color(0xFF03141D); // 强调色上的深色文字
const kInk = Color(0xFFE8EFF9);
const kInk2 = Color(0xFFBDCBDB);
const kMuted = Color(0xFF8D9CB1);
const kDanger = Color(0xFFFF7B7B);
const kOk = Color(0xFF58D6A5);
const kWarn = Color(0xFFF2B45C);

/// 页面背景：顶部一层淡淡的蓝光向下收进底色，避免整屏死黑。
const kPageGradient = LinearGradient(
  begin: Alignment.topCenter,
  end: Alignment.bottomCenter,
  colors: [kBgTop, kBg],
  stops: [0.0, 0.55],
);

// 设置模块各自的图标色相（参考网页端的 --mod-* 一组，每个模块只用一处色）
const kModBlue = Color(0xFF6FA8FF);
const kModGreen = Color(0xFF58D6A5);
const kModOrange = Color(0xFFF5A65B);
const kModIndigo = Color(0xFF9B8CFF);
const kModPink = Color(0xFFF472B6);
const kModCyan = Color(0xFF57D3E0);
const kModAmber = Color(0xFFF2C15C);

ThemeData buildTheme() {
  final scheme = ColorScheme.fromSeed(
    seedColor: kAccent,
    brightness: Brightness.dark,
  ).copyWith(
    primary: kAccent,
    onPrimary: kAccentInk,
    secondary: kAccent,
    surface: kPanel,
    onSurface: kInk,
    onSurfaceVariant: kMuted,
    outline: kBorder,
    outlineVariant: kBorder,
    error: kDanger,
  );
  final base = ThemeData(
    brightness: Brightness.dark,
    useMaterial3: true,
    scaffoldBackgroundColor: kBg,
    colorScheme: scheme,
  );
  final text = base.textTheme.apply(bodyColor: kInk, displayColor: kInk).copyWith(
        bodyLarge: const TextStyle(fontSize: 16, height: 1.45, color: kInk),
        bodyMedium: const TextStyle(fontSize: 14.5, height: 1.45, color: kInk),
        bodySmall: const TextStyle(fontSize: 13.5, height: 1.4, color: kMuted),
        titleLarge: const TextStyle(
            fontSize: 22, fontWeight: FontWeight.w800, letterSpacing: -0.2, color: kInk),
        titleMedium:
            const TextStyle(fontSize: 16, fontWeight: FontWeight.w700, color: kInk),
        titleSmall:
            const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700, color: kInk),
        labelLarge: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w700),
        labelMedium:
            const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: kInk2),
        labelSmall: const TextStyle(fontSize: 12.5, color: kMuted),
      );

  OutlineInputBorder inputBorder([Color color = kBorderStrong, double width = 1]) =>
      OutlineInputBorder(
        borderRadius: BorderRadius.circular(12),
        borderSide: BorderSide(color: color, width: width),
      );

  return base.copyWith(
    textTheme: text,
    appBarTheme: const AppBarTheme(
      backgroundColor: kBg,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      scrolledUnderElevation: 0,
      centerTitle: false,
      titleTextStyle: TextStyle(fontSize: 18, fontWeight: FontWeight.w700, color: kInk),
      iconTheme: IconThemeData(color: kInk),
    ),
    cardTheme: const CardThemeData(
      color: kPanel,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      margin: EdgeInsets.zero,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.all(Radius.circular(16)),
        side: BorderSide(color: kBorder),
      ),
    ),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: kPanel2,
      isDense: true,
      hintStyle: const TextStyle(fontSize: 14.5, color: kMuted),
      prefixIconColor: kMuted,
      suffixIconColor: kMuted,
      contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
      border: inputBorder(),
      enabledBorder: inputBorder(),
      disabledBorder: inputBorder(kBorder),
      focusedBorder: inputBorder(kAccent, 1.4),
      errorBorder: inputBorder(kDanger),
      focusedErrorBorder: inputBorder(kDanger, 1.4),
      labelStyle: const TextStyle(color: kMuted, fontSize: 14.5),
      floatingLabelStyle: const TextStyle(color: kAccent, fontSize: 14.5),
      helperStyle: const TextStyle(color: kMuted, fontSize: 12.5),
      helperMaxLines: 2,
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        backgroundColor: kAccent,
        foregroundColor: kAccentInk,
        disabledBackgroundColor: kPanel2,
        disabledForegroundColor: kMuted,
        minimumSize: const Size(0, 44),
        padding: const EdgeInsets.symmetric(horizontal: 18),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        textStyle: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w700),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        foregroundColor: kInk,
        side: const BorderSide(color: kBorderStrong),
        minimumSize: const Size(0, 44),
        padding: const EdgeInsets.symmetric(horizontal: 16),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
        textStyle: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600),
      ),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(
        foregroundColor: kAccent,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
        textStyle: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600),
      ),
    ),
    popupMenuTheme: PopupMenuThemeData(
      color: kPanel2,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: const BorderSide(color: kBorder),
      ),
      textStyle: const TextStyle(fontSize: 14.5, color: kInk),
    ),
    dialogTheme: DialogThemeData(
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(20),
        side: const BorderSide(color: kBorder),
      ),
      titleTextStyle:
          const TextStyle(fontSize: 17, fontWeight: FontWeight.w700, color: kInk),
      contentTextStyle: const TextStyle(fontSize: 14.5, color: kInk2),
    ),
    bottomSheetTheme: const BottomSheetThemeData(
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
        side: BorderSide(color: kBorder),
      ),
    ),
    snackBarTheme: SnackBarThemeData(
      behavior: SnackBarBehavior.floating,
      backgroundColor: kPanel2,
      contentTextStyle:
          const TextStyle(color: kInk, fontSize: 14.5, fontWeight: FontWeight.w500),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: const BorderSide(color: kBorder),
      ),
      insetPadding: const EdgeInsets.fromLTRB(16, 0, 16, 76),
    ),
    dividerTheme: const DividerThemeData(color: kBorder, space: 1, thickness: 1),
    progressIndicatorTheme:
        const ProgressIndicatorThemeData(color: kAccent),
    switchTheme: SwitchThemeData(
      thumbColor: WidgetStateProperty.resolveWith(
        (s) => s.contains(WidgetState.selected) ? kAccentInk : const Color(0xFF9AA7B8),
      ),
      trackColor: WidgetStateProperty.resolveWith(
        (s) => s.contains(WidgetState.selected) ? kAccent : kPanel2,
      ),
      trackOutlineColor: WidgetStateProperty.resolveWith(
        (s) => s.contains(WidgetState.selected) ? kAccent : kBorder,
      ),
    ),
    checkboxTheme: CheckboxThemeData(
      fillColor: WidgetStateProperty.resolveWith(
        (s) => s.contains(WidgetState.selected) ? kAccent : Colors.transparent,
      ),
      checkColor: const WidgetStatePropertyAll(kAccentInk),
      side: const BorderSide(color: kMuted, width: 1.4),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(4)),
    ),
    navigationBarTheme: NavigationBarThemeData(
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      height: 64,
      indicatorColor: kAccent.withValues(alpha: 0.14),
      indicatorShape:
          RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
      labelBehavior: NavigationDestinationLabelBehavior.alwaysShow,
      labelTextStyle: WidgetStateProperty.resolveWith(
        (s) => TextStyle(
          fontSize: 12.5,
          fontWeight: s.contains(WidgetState.selected) ? FontWeight.w700 : FontWeight.w500,
          color: s.contains(WidgetState.selected) ? kAccent : kMuted,
        ),
      ),
      iconTheme: WidgetStateProperty.resolveWith(
        (s) => IconThemeData(
          size: 23,
          color: s.contains(WidgetState.selected) ? kAccent : kMuted,
        ),
      ),
    ),
    tooltipTheme: TooltipThemeData(
      decoration: BoxDecoration(
        color: kPanel2,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: kBorder),
      ),
      textStyle: const TextStyle(fontSize: 13.5, color: kInk),
    ),
    listTileTheme: const ListTileThemeData(
      textColor: kInk,
      iconColor: kMuted,
      dense: true,
    ),
  );
}
