import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'api.dart';

import 'main.dart';

void toast(BuildContext context, String msg, {bool error = false}) {
  final messenger = ScaffoldMessenger.maybeOf(context);
  if (messenger == null) return;
  messenger
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(
      content: Text(msg),
      backgroundColor: error ? const Color(0xFF3A1A20) : null,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: BorderSide(color: error ? kDanger.withValues(alpha: 0.45) : kBorder),
      ),
      duration: Duration(seconds: error ? 5 : 3),
    ));
}

Future<bool> confirmDialog(
  BuildContext context, {
  required String title,
  required String message,
  String confirmLabel = '确定',
  bool danger = false,
}) async {
  final res = await showDialog<bool>(
    context: context,
    builder: (ctx) => AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      title: Text(title, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
      content: Text(message, style: const TextStyle(color: kInk2)),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(ctx).pop(false),
          child: const Text('取消'),
        ),
        FilledButton(
          style: danger
              ? FilledButton.styleFrom(backgroundColor: kDanger, foregroundColor: Colors.white)
              : null,
          onPressed: () => Navigator.of(ctx).pop(true),
          child: Text(confirmLabel),
        ),
      ],
    ),
  );
  return res == true;
}

/// 简单单行输入弹窗。
Future<String?> promptDialog(
  BuildContext context, {
  required String title,
  String label = '',
  String initial = '',
  String hint = '',
  String confirmLabel = '确定',
  bool obscure = false,
  TextInputType? keyboardType,
}) async {
  final controller = TextEditingController(text: initial);
  final res = await showDialog<String>(
    context: context,
    builder: (ctx) => AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      title: Text(title, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
      content: SizedBox(
        width: 360,
        child: TextField(
          controller: controller,
          autofocus: true,
          obscureText: obscure,
          keyboardType: keyboardType,
          decoration: InputDecoration(labelText: label, hintText: hint),
          onSubmitted: (v) => Navigator.of(ctx).pop(v),
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(ctx).pop(), child: const Text('取消')),
        FilledButton(onPressed: () => Navigator.of(ctx).pop(controller.text), child: Text(confirmLabel)),
      ],
    ),
  );
  controller.dispose();
  return res;
}

/// 通用“信息/错误提示”小卡片。
class NoticeCard extends StatelessWidget {
  const NoticeCard(this.message, {super.key, this.tone = 'info'});

  final String message;
  final String tone;

  @override
  Widget build(BuildContext context) {
    final color = switch (tone) {
      'error' => kDanger,
      'ok' => kOk,
      'warn' => kWarn,
      _ => kAccent,
    };
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: color.withValues(alpha: 0.35)),
      ),
      child: Text(message, style: TextStyle(color: color, fontSize: 14.5)),
    );
  }
}

class EmptyHint extends StatelessWidget {
  const EmptyHint(this.text, {super.key, this.icon = Icons.inbox_outlined, this.action});

  final String text;
  final IconData icon;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              width: 56,
              height: 56,
              decoration: BoxDecoration(
                color: kPanel2,
                shape: BoxShape.circle,
                border: Border.all(color: kBorder),
              ),
              child: Icon(icon, size: 26, color: kMuted),
            ),
            const SizedBox(height: 12),
            Text(text, textAlign: TextAlign.center, style: const TextStyle(color: kMuted, fontSize: 13.5)),
            if (action != null) ...[const SizedBox(height: 14), action!],
          ],
        ),
      ),
    );
  }
}

/// 卡片内的独立条目容器：浅一级底色 + 细描边，让条目之间界限清楚。
class RowCard extends StatelessWidget {
  const RowCard({super.key, required this.child, this.padding = EdgeInsets.zero, this.margin = const EdgeInsets.only(bottom: 6)});

  final Widget child;
  final EdgeInsetsGeometry padding;
  final EdgeInsetsGeometry margin;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: margin,
      child: Material(
        color: kPanel2,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(12),
          side: const BorderSide(color: kBorder),
        ),
        clipBehavior: Clip.antiAlias,
        child: Padding(padding: padding, child: child),
      ),
    );
  }
}

/// 页面背景包装：应用统一的顶部微光 + 深蓝底色。
class PageBackground extends StatelessWidget {
  const PageBackground({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    return DecoratedBox(
      decoration: const BoxDecoration(gradient: kPageGradient),
      child: child,
    );
  }
}

class Panel extends StatelessWidget {
  const Panel({super.key, required this.child, this.padding = const EdgeInsets.all(12), this.color = kPanel});

  final Widget child;
  final EdgeInsetsGeometry padding;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: padding,
      decoration: BoxDecoration(
        color: color,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: kBorder),
      ),
      child: child,
    );
  }
}

class SectionTitle extends StatelessWidget {
  const SectionTitle(this.title, {super.key, this.sub, this.trailing});

  final String title;
  final String? sub;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(2, 16, 2, 8),
      child: Row(
        children: [
          Container(
            width: 3,
            height: 14,
            margin: const EdgeInsets.only(right: 8),
            decoration: BoxDecoration(
              color: kAccent,
              borderRadius: BorderRadius.circular(2),
            ),
          ),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(title, style: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w700, color: kInk)),
                if (sub != null) ...[
                  const SizedBox(height: 2),
                  Text(sub!, style: const TextStyle(fontSize: 13.5, color: kMuted)),
                ],
              ],
            ),
          ),
          if (trailing != null) trailing!,
        ],
      ),
    );
  }
}

/// 可点击的小标签（筛选/属性）。
class Chip2 extends StatelessWidget {
  const Chip2(this.label, {super.key, this.selected = false, this.onTap, this.icon});

  final String label;
  final bool selected;
  final VoidCallback? onTap;
  final IconData? icon;

  @override
  Widget build(BuildContext context) {
    final bg = selected ? kAccent.withValues(alpha: 0.16) : kPanel2;
    final fg = selected ? kAccent : kInk2;
    return Material(
      color: bg,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(999),
        side: BorderSide(color: selected ? kAccent.withValues(alpha: 0.5) : kBorderStrong),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(999),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6.5),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (icon != null) ...[Icon(icon, size: 15, color: fg), const SizedBox(width: 5)],
              Text(label,
                  style: TextStyle(
                    fontSize: 13.5,
                    height: 1.2,
                    color: fg,
                    fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
                  )),
            ],
          ),
        ),
      ),
    );
  }
}

/// 列表项（设置页/文件浏览通用）。
class TileBtn extends StatelessWidget {
  const TileBtn({
    super.key,
    required this.title,
    this.sub,
    this.leading,
    this.trailing,
    this.onTap,
    this.badge,
    this.padding = const EdgeInsets.symmetric(horizontal: 8, vertical: 10),
  });

  final String title;
  final String? sub;
  final Widget? leading;
  final Widget? trailing;
  final VoidCallback? onTap;
  final String? badge;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(10),
      child: Padding(
        padding: padding,
        child: Row(
          children: [
            if (leading != null) ...[leading!, const SizedBox(width: 10)],
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Flexible(
                        child: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis,
                            style: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w600)),
                      ),
                      if (badge != null) ...[const SizedBox(width: 6), _Badge(badge!)],
                    ],
                  ),
                  if (sub != null && sub!.isNotEmpty) ...[
                    const SizedBox(height: 2),
                    Text(sub!, maxLines: 2, overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 13.5, color: kMuted)),
                  ],
                ],
              ),
            ),
            if (trailing != null) trailing!,
          ],
        ),
      ),
    );
  }
}

class _Badge extends StatelessWidget {
  const _Badge(this.text);
  final String text;
  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(
        color: kAccent.withValues(alpha: 0.14),
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: kAccent.withValues(alpha: 0.28)),
      ),
      child: Text(text,
          style: const TextStyle(
            fontSize: 12, height: 1.2, fontWeight: FontWeight.w600, color: kAccent)),
    );
  }
}

/// 让 `Future` 执行期间显示 loading 提示并在完成后关闭；失败 toast 并返回 null。
Future<T?> guard<T>(
  BuildContext context,
  Future<T> Function() action, {
  String? loading,
  String? failPrefix,
}) async {
  NavigatorState? nav;
  DialogRoute<void>? route;
  if (loading != null) {
    nav = Navigator.of(context, rootNavigator: true);
    route = DialogRoute<void>(
      context: context,
      barrierDismissible: false,
      barrierColor: Colors.black54,
      builder: (_) => PopScope(
        canPop: false,
        child: AlertDialog(
      scrollable: true,
          backgroundColor: kPanel,
          content: Row(
            children: [
              const SizedBox(width: 22, height: 22, child: CircularProgressIndicator(strokeWidth: 2)),
              const SizedBox(width: 16),
              Expanded(child: Text(loading)),
            ],
          ),
        ),
      ),
    );
    unawaited(nav.push(route));
  }
  void closeDialog() {
    final r = route;
    if (r == null) return;
    route = null;
    try {
      if (nav != null && r.isActive) {
        nav.removeRoute(r);
      }
    } catch (_) {
      // 页面已经销毁，路由随之清理。
    }
  }

  try {
    return await action();
  } catch (e) {
    closeDialog();
    if (context.mounted) {
      toast(context, '${failPrefix ?? ''}${e.toString()}', error: true);
    }
    return null;
  } finally {
    closeDialog();
  }
}

Future<void> copyText(BuildContext context, String text, {String label = '已复制'}) async {
  await Clipboard.setData(ClipboardData(text: text));
  if (context.mounted) toast(context, label);
}

/// 触发 Actions 动作（POST /api/trigger）。
Future<void> triggerAction(
  BuildContext context,
  ApiClient api,
  String action, {
  String? confirmTitle,
  String? confirmMessage,
  String okMessage = '',
}) async {
  if (confirmTitle != null) {
    final ok = await confirmDialog(context,
        title: confirmTitle, message: confirmMessage ?? '', confirmLabel: '继续');
    if (!ok) return;
  }
  final res = await guard(
    context,
    () => api.post('/api/trigger', body: {'action': action}, bodyErrorIsFailure: true),
    loading: '正在触发…',
    failPrefix: '触发失败：',
  );
  if (res != null && context.mounted) {
    toast(context, okMessage.isNotEmpty ? okMessage : '已触发：$action');
  }
}

/// 设置页卡片：头部固定一行（图标 + 标题 + 操作 + 展开箭头），内容可折叠也可平铺。
class SettingsCard extends StatefulWidget {
  const SettingsCard({
    super.key,
    required this.title,
    required this.icon,
    required this.child,
    this.actions = const [],
    this.initiallyExpanded = false,
    this.expandable = true,
    this.accent = kAccent,
  });

  final String title;
  final IconData icon;
  final Widget child;
  final List<Widget> actions;
  final bool initiallyExpanded;
  final bool expandable;
  final Color accent;

  @override
  State<SettingsCard> createState() => _SettingsCardState();
}

class _SettingsCardState extends State<SettingsCard> {
  late bool _open = widget.initiallyExpanded;

  @override
  Widget build(BuildContext context) {
    final open = !widget.expandable || _open;
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Container(
        decoration: BoxDecoration(
          color: kPanel,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: kBorder),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            InkWell(
              borderRadius: BorderRadius.circular(16),
              onTap: widget.expandable ? () => setState(() => _open = !_open) : null,
              child: Padding(
                padding: EdgeInsets.fromLTRB(12, 9, 8, widget.expandable ? (open ? 4 : 9) : 2),
                child: Row(
                  children: [
                    Container(
                      width: 26,
                      height: 26,
                      decoration: BoxDecoration(
                        color: widget.accent.withValues(alpha: 0.14),
                        borderRadius: BorderRadius.circular(8),
                      ),
                      child: Icon(widget.icon, size: 15, color: widget.accent),
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(widget.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w700, color: kInk)),
                    ),
                    ...widget.actions,
                    if (widget.expandable)
                      Icon(_open ? Icons.expand_less : Icons.expand_more, size: 20, color: kMuted),
                  ],
                ),
              ),
            ),
            if (open)
              Padding(
                padding: const EdgeInsets.fromLTRB(12, 2, 12, 10),
                child: widget.child,
              ),
          ],
        ),
      ),
    );
  }
}

/// 设置卡片头部的小按钮（一行放下多个）。
class HeaderButton extends StatelessWidget {
  const HeaderButton(this.label, {super.key, this.onPressed, this.danger = false, this.primary = false});

  final String label;
  final VoidCallback? onPressed;
  final bool danger;
  final bool primary;

  @override
  Widget build(BuildContext context) {
    final color = danger
        ? kDanger
        : primary
            ? kAccent
            : kInk2;
    return TextButton(
      onPressed: onPressed,
      style: TextButton.styleFrom(
        foregroundColor: color,
        disabledForegroundColor: kMuted,
        minimumSize: const Size(0, 36),
        padding: const EdgeInsets.symmetric(horizontal: 9),
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        visualDensity: VisualDensity.compact,
        textStyle: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
      ),
      child: Text(label),
    );
  }
}
