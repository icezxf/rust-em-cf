import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';

import '../api.dart';
import '../main.dart';
import '../ui.dart';
import 'package:qr_flutter/qr_flutter.dart';

import 'scrape_page.dart' show DirBrowser;

const _driverKeys = {
  'v115': '115',
  'v139': '移动云盘 139',
  'openlist': 'OpenList',
};

String _expiryBadge(dynamic expiresAt) {
  if (expiresAt == null) return '';
  int? sec;
  if (expiresAt is num) sec = expiresAt.toInt();
  if (sec == null || sec <= 0) return '';
  final dt = DateTime.fromMillisecondsSinceEpoch(sec > 100000000000 ? sec : sec * 1000);
  return '有效期至 ${dt.year}-${dt.month.toString().padLeft(2, '0')}-${dt.day.toString().padLeft(2, '0')}';
}

/// 账号密钥（管理员接口，明文；显式点开才展示）。
Future<void> _showCredentials(BuildContext context, ApiClient api, String driver, String name) async {
  final data = await guard(
    context,
    () => api.get('/api/drive/accounts', query: {'driver': driver}),
    loading: '正在读取密钥…',
    failPrefix: '读取失败：',
  );
  if (data == null || !context.mounted) return;
  final items = ((data is Map ? data['Items'] : null) as List?) ?? const [];
  Map? found;
  for (final it in items) {
    if (it is Map && it['name']?.toString() == name) {
      found = it;
      break;
    }
  }
  if (found == null) {
    if (context.mounted) toast(context, '没有找到该账号的凭据', error: true);
    return;
  }
  String pretty = '';
  try {
    final raw = found['credentials']?.toString() ?? '';
    pretty = const JsonEncoder.withIndent('  ').convert(jsonDecode(raw));
  } catch (_) {
    pretty = found['credentials']?.toString() ?? '';
  }
  if (!context.mounted) return;
  await showDialog<void>(
    context: context,
    builder: (ctx) => AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      title: Text('凭据 · $name', style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
      content: SizedBox(
        width: 420,
        height: 280,
        child: SingleChildScrollView(
          child: SelectableText(pretty, style: const TextStyle(fontSize: 13.5, fontFamily: 'monospace')),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () {
            copyText(ctx, pretty, label: '凭据已复制');
          },
          child: const Text('复制'),
        ),
        FilledButton(onPressed: () => Navigator.of(ctx).pop(), child: const Text('关闭')),
      ],
    ),
  );
}

Future<bool> _renameAccount(BuildContext context, ApiClient api, String driver, String from) async {
  final to = await promptDialog(context, title: '账号改名', label: '新名称', initial: from);
  if (to == null || to.trim().isEmpty || to.trim() == from) return false;
  final res = await guard(
    context,
    () => api.post('/api/drive/accounts', body: {'driver': driver, 'from': from, 'to': to.trim()}),
    loading: '正在改名…',
    failPrefix: '改名失败：',
  );
  if (res == null) return false;
  if (res is Map && res['error'] != null) {
    if (context.mounted) toast(context, res['error'].toString(), error: true);
    return false;
  }
  if (context.mounted) toast(context, '已改名');
  return true;
}

Future<bool> _deleteAccount(BuildContext context, ApiClient api, String driver, String name) async {
  final ok = await confirmDialog(context,
      title: '删除账号', message: '确定删除账号「$name」？凭据会被清除。', confirmLabel: '删除', danger: true);
  if (!ok) return false;
  final res = await guard(
    context,
    () => api.delete('/api/drive/accounts', query: {'driver': driver, 'name': name}),
    loading: '正在删除…',
    failPrefix: '删除失败：',
  );
  if (res != null && context.mounted) toast(context, '已删除账号');
  return res != null;
}

class QrPollResult {
  const QrPollResult(this.state, [this.message = '']);
  final String state; // waiting / success / expired / failed
  final String message;
}

/// 扫码授权弹窗：展示二维码并轮询授权状态。
class QrDialog extends StatefulWidget {
  const QrDialog({
    super.key,
    required this.title,
    required this.code,
    required this.poll,
    this.interval = const Duration(seconds: 3),
    this.maxPolls = 60,
    this.copyCode = true,
  });

  final String title;
  final String code;
  final Future<QrPollResult> Function() poll;
  final Duration interval;
  final int maxPolls;
  final bool copyCode;

  @override
  State<QrDialog> createState() => _QrDialogState();
}

class _QrDialogState extends State<QrDialog> {
  Timer? _timer;
  bool _busy = false;
  int _polls = 0;
  String _state = 'waiting';
  String _message = '';
  bool _done = false;

  @override
  void initState() {
    super.initState();
    _start();
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  void _start() {
    _timer?.cancel();
    _polls = 0;
    _state = 'waiting';
    _message = '正在获取二维码…';
    _done = false;
    _timer = Timer.periodic(widget.interval, (_) => _tick());
    // 首轮稍快一点。
    Timer(const Duration(milliseconds: 1200), () {
      if (mounted) _tick();
    });
  }

  Future<void> _tick() async {
    if (_busy || _done || !mounted) return;
    _busy = true;
    try {
      final res = await widget.poll();
      if (!mounted) return;
      _polls++;
      if (res.state == 'success') {
        _done = true;
        _timer?.cancel();
        setState(() {
          _state = 'success';
          _message = res.message.isEmpty ? '授权成功' : res.message;
        });
        await Future<void>.delayed(const Duration(milliseconds: 900));
        if (mounted) Navigator.of(context).pop(true);
        return;
      }
      if (res.state == 'expired' || res.state == 'failed') {
        _done = true;
        _timer?.cancel();
        setState(() {
          _state = res.state;
          _message = res.message.isEmpty ? (res.state == 'expired' ? '二维码已过期' : '授权失败') : res.message;
        });
        return;
      }
      setState(() {
        _state = 'waiting';
        _message = res.message.isEmpty ? '请用手机 App 扫码并确认…' : res.message;
      });
      if (_polls >= widget.maxPolls) {
        _done = true;
        _timer?.cancel();
        setState(() {
          _state = 'expired';
          _message = '等待超时，请重新获取二维码';
        });
      }
    } catch (e) {
      if (!mounted) return;
      _done = true;
      _timer?.cancel();
      setState(() {
        _state = 'failed';
        _message = e.toString();
      });
    } finally {
      _busy = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final Color color = switch (_state) {
      'success' => kOk,
      'expired' => kWarn,
      'failed' => kDanger,
      _ => kAccent,
    };
    return AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      titlePadding: const EdgeInsets.fromLTRB(20, 16, 12, 0),
      title: Row(
        children: [
          Expanded(
            child: Text(widget.title,
                overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
          ),
          IconButton(onPressed: () => Navigator.of(context).pop(false), icon: const Icon(Icons.close)),
        ],
      ),
      content: SizedBox(
        width: 320,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Container(
              padding: const EdgeInsets.all(10),
              decoration: BoxDecoration(color: Colors.white, borderRadius: BorderRadius.circular(12)),
              child: _QrImage(code: widget.code),
            ),
            const SizedBox(height: 12),
            Text(_message, textAlign: TextAlign.center, style: TextStyle(fontSize: 14.5, color: color)),
            const SizedBox(height: 10),
            Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: [
                if (widget.copyCode)
                  OutlinedButton.icon(
                    onPressed: () => copyText(context, widget.code, label: '已复制'),
                    icon: const Icon(Icons.copy, size: 15),
                    label: const Text('复制内容'),
                  ),
                if (_state == 'expired' || _state == 'failed') ...[
                  const SizedBox(width: 8),
                  FilledButton(onPressed: _start, child: const Text('重试')),
                ],
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _QrImage extends StatelessWidget {
  const _QrImage({required this.code});

  final String code;

  @override
  Widget build(BuildContext context) {
    return QrImageView(
      data: code,
      size: 200,
      backgroundColor: Colors.white,
      padding: EdgeInsets.zero,
    );
  }
}

// ---------------------------------------------------------------------------
// 网盘驱动面板
// ---------------------------------------------------------------------------
class DrivesPanel extends StatefulWidget {
  const DrivesPanel({super.key, required this.api});

  final ApiClient api;

  @override
  State<DrivesPanel> createState() => _DrivesPanelState();
}

class _DrivesPanelState extends State<DrivesPanel> {
  bool _loading = true;
  String _error = '';

  bool _odConfigured = false;
  String _odUser = '';
  String _odTenant = '';
  String _odClientId = '';
  String _odSecret = '';

  List<Map<String, dynamic>> _v115 = [];
  List<Map<String, dynamic>> _d139 = [];
  List<Map<String, dynamic>> _openlist = [];

  ApiClient get api => widget.api;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = '';
    });
    final errors = <String>[];
    try {
      final root = await api.get('/api/library-root');
      if (root is Map) {
        _odConfigured = root['onedriveConfigured'] == true;
        _odUser = (root['onedriveUser'] ?? '').toString();
        _odTenant = (root['onedriveTenant'] ?? '').toString();
        _odClientId = (root['onedriveClientId'] ?? '').toString();
        _odSecret = (root['onedriveClientSecret'] ?? '').toString();
      }
    } catch (e) {
      errors.add('媒体根：$e');
    }
    try {
      final s = await api.get('/api/115/status');
      final map = s is Map ? s : const {};
      _v115 = ((map['accounts'] as List?) ?? const []).whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    } catch (e) {
      errors.add('115 账号：$e');
    }
    try {
      final d = await api.get('/api/drive/accounts', query: {'driver': '139'});
      final map = d is Map ? d : const {};
      _d139 = ((map['Items'] as List?) ?? const []).whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    } catch (e) {
      errors.add('139 账号：$e');
    }
    try {
      final o = await api.get('/api/drive/openlist/accounts');
      final map = o is Map ? o : const {};
      _openlist = ((map['Items'] as List?) ?? const []).whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    } catch (e) {
      errors.add('OpenList 账号：$e');
    }
    if (!mounted) return;
    setState(() {
      _loading = false;
      _error = errors.join('；');
    });
  }

  Future<void> _editOneDrive() async {
    final res = await showDialog<Map<String, String>>(
      context: context,
      builder: (_) => _OneDriveDialog(
        api: api,
        tenant: _odTenant,
        clientId: _odClientId,
        clientSecret: _odSecret,
        user: _odUser,
      ),
    );
    if (res == null) return;
    if ((res['tenant'] ?? '').isEmpty || (res['clientId'] ?? '').isEmpty || (res['user'] ?? '').isEmpty) {
      if (mounted) toast(context, '租户 / Client ID / 邮箱 必填', error: true);
      return;
    }
    final saved = await guard(
      context,
      () => api.post('/api/onedrive/credentials', body: {
        'tenant': res['tenant'],
        'clientId': res['clientId'],
        'clientSecret': res['clientSecret'],
        'user': res['user'],
      }),
      loading: '正在保存…',
      failPrefix: '保存失败：',
    );
    if (saved != null && mounted) {
      toast(context, '凭据已保存');
      _load();
    }
  }

  Future<void> _add115([String prefill = '']) async {
    List<(String, String)> apps = const [];
    try {
      final data = await api.get('/api/115/apps');
      final map = data is Map ? data : const {};
      apps = ((map['apps'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => (e['id'].toString(), e['name']?.toString() ?? e['id'].toString()))
          .toList();
    } catch (_) {
      apps = const [('100197303', 'OpenList'), ('100197847', 'MoviePilot-115'), ('100195313', 'CloudDrive'), ('100195125', '媒体播放器')];
    }
    if (!mounted) return;
    final accountCtrl = TextEditingController(text: prefill);
    var account = prefill;
    var appId = apps.isNotEmpty ? apps.first.$1 : '100197303';
    final go = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setS) {
          return AlertDialog(
      scrollable: true,
            backgroundColor: kPanel,
            title: const Text('115 扫码授权', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
            content: SizedBox(
              width: 380,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  TextField(
                    controller: accountCtrl,
                    onChanged: (v) => account = v,
                    decoration: const InputDecoration(labelText: '账号名（必填）', hintText: '用于区分多个 115 账号'),
                  ),
                  const SizedBox(height: 10),
                  DropdownButtonFormField<String>(
                    key: ValueKey(appId),
                    initialValue: appId,
                    decoration: const InputDecoration(labelText: '115 开放平台应用'),
                    items: apps.map((a) => DropdownMenuItem(value: a.$1, child: Text('${a.$2}（${a.$1}）', style: const TextStyle(fontSize: 13.5)))).toList(),
                    onChanged: (v) => setS(() => appId = v ?? appId),
                  ),
                  const SizedBox(height: 8),
                  const Text('选一个你在 115 开放平台创建的应用扫码；应用需具备文件读取/直链权限。',
                      style: TextStyle(fontSize: 12.5, color: kMuted)),
                ],
              ),
            ),
            actions: [
              TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('取消')),
              FilledButton(onPressed: () => Navigator.of(ctx).pop(true), child: const Text('获取二维码')),
            ],
          );
        },
      ),
    );
    if (go != true) return;
    final clean = account.replaceAll(RegExp(r'[^a-zA-Z0-9_-]'), '');
    if (clean.isEmpty) {
      if (mounted) toast(context, '请填写账号名（不要留空）', error: true);
      return;
    }
    final start = await guard(
      context,
      () => api.post('/api/115/auth/start', body: {'app_id': appId, 'account': clean}),
      loading: '正在获取二维码…',
      failPrefix: '获取二维码失败：',
    );
    if (start is! Map || !mounted) return;
    final qr = (start['qrcode'] ?? '').toString();
    if (qr.isEmpty) {
      toast(context, '后端未返回二维码内容', error: true);
      return;
    }
    final ok = await showDialog<bool>(
      context: context,
      builder: (_) => QrDialog(
        title: '115 扫码授权 · $clean',
        code: qr,
        maxPolls: 60,
        poll: () async {
          final p = await api.get('/api/115/auth/poll');
          final map = p is Map ? p : const {};
          final status = (map['status'] as num?)?.toInt();
          if (status == 2 || map['ok'] == true) {
            return const QrPollResult('success', '授权成功');
          }
          if (status == 5) return const QrPollResult('expired', '二维码已过期，请重新获取');
          if (status == 1 || map['pending'] == true) {
            final err = (map['error'] ?? '').toString();
            final pendingMsg = err.isNotEmpty ? err : (map['message'] ?? '').toString();
            return QrPollResult('waiting', pendingMsg.isEmpty ? '等待扫码并在手机上确认…' : pendingMsg);
          }
          final err = (map['error'] ?? '').toString();
          return QrPollResult('failed', err.isEmpty ? '授权失败' : err);
        },
      ),
    );
    if (ok == true && mounted) {
      toast(context, '账号「$clean」授权成功');
      _load();
    }
  }

  Future<void> _refresh115(String name) async {
    final res = await guard(
      context,
      () => api.post('/api/115/refresh', query: {'account': name, 'force': '1'},
          timeout: const Duration(seconds: 150), bodyErrorIsFailure: false),
      loading: '正在刷新授权…',
      failPrefix: '刷新失败：',
    );
    if (res is Map && mounted) {
      if (res['ok'] == true) {
        toast(context, '令牌已刷新');
        _load();
      } else {
        toast(context, '刷新失败 —— 请扫码重新授权', error: true);
        await _add115(name);
      }
    }
  }

  Future<void> _add139() async {
    final name = await promptDialog(context, title: '139 扫码授权', label: '账号名（必填）', hint: '例如：主账号');
    if (name == null) return;
    final clean = name.replaceAll(RegExp(r'[^a-zA-Z0-9_-]'), '');
    if (clean.isEmpty) {
      if (mounted) toast(context, '请填写账号名', error: true);
      return;
    }
    final start = await guard(
      context,
      () => api.post('/api/drive/139/qr/start'),
      loading: '正在获取二维码…',
      failPrefix: '获取二维码失败：',
    );
    if (start is! Map || !mounted) return;
    final token = (start['token'] ?? '').toString();
    final qrUrl = (start['qrUrl'] ?? start['qr'] ?? start['qrcode'] ?? start['url'] ?? '').toString();
    if (qrUrl.isEmpty || token.isEmpty) {
      toast(context, '后端未返回二维码地址或会话 token', error: true);
      return;
    }
    final ok = await showDialog<bool>(
      context: context,
      builder: (_) => QrDialog(
        title: '139 扫码授权 · $clean',
        code: qrUrl,
        maxPolls: 80,
        poll: () async {
          final p = await api.get('/api/drive/139/qr/poll', query: {'token': token, 'account': clean});
          final map = p is Map ? p : const {};
          if (map['saved'] == true || map['status'] == 'success') {
            return const QrPollResult('success', '账号已授权');
          }
          if (map['status'] == 'expired') return const QrPollResult('expired', '二维码已过期，请重新获取');
          if (map['status'] == 'failed') {
            return QrPollResult('failed', (map['message'] ?? '登录失败').toString());
          }
          return QrPollResult('waiting', (map['message'] ?? '').toString());
        },
      ),
    );
    if (ok == true && mounted) {
      toast(context, '账号「$clean」已授权');
      _load();
    }
  }

  Future<void> _refresh139() async {
    final res = await guard(
      context,
      () => api.post('/api/drive/139/refresh', timeout: const Duration(seconds: 150)),
      loading: '正在刷新授权…',
      failPrefix: '刷新失败：',
    );
    if (res is Map && mounted) {
      if (res['ok'] == true) {
        toast(context, '令牌已刷新');
        _load();
      } else {
        toast(context, '刷新失败，请重新扫码授权', error: true);
        await _add139();
      }
    }
  }

  Future<void> _openlistEdit([Map<String, dynamic>? item]) async {
    final editing = item != null;
    final res = await showDialog<Map<String, String>>(
      context: context,
      builder: (_) => _OpenListDialog(item: item),
    );
    if (res == null) return;
    if ((res['name'] ?? '').isEmpty || (res['address'] ?? '').isEmpty || (res['username'] ?? '').isEmpty || (res['password'] ?? '').isEmpty) {
      if (mounted) toast(context, '四项都要填；编辑时密码也需重新输入', error: true);
      return;
    }
    if (!RegExp(r'^https?://').hasMatch(res['address']!)) {
      if (mounted) toast(context, '地址必须以 http:// 或 https:// 开头', error: true);
      return;
    }
    final body = <String, dynamic>{
      if (editing) 'id': item['id'],
      'name': res['name'],
      'address': res['address'],
      'username': res['username'],
      'password': res['password'],
    };
    final ok = await guard(
      context,
      () => api.post('/api/drive/openlist/accounts', body: body),
      loading: '正在保存…',
      failPrefix: '保存失败：',
    );
    if (ok != null && mounted) {
      toast(context, editing ? '实例已保存' : '实例已添加');
      _load();
    }
  }

  Future<void> _openlistDelete(Map<String, dynamic> item) async {
    final ok = await confirmDialog(context,
        title: '删除 OpenList 实例',
        message: '删除这个实例？它下面的同步目录也会一并移除。',
        confirmLabel: '删除',
        danger: true);
    if (!ok) return;
    final res = await guard(
      context,
      () => api.delete('/api/drive/openlist/accounts', query: {'id': item['id'].toString()}),
      loading: '正在删除…',
      failPrefix: '删除失败：',
    );
    if (res != null && mounted) {
      toast(context, '已删除实例');
      _load();
    }
  }

  Future<void> _accountMenu(String driver, String name, {bool canRefresh = true}) async {
    final action = await showModalBottomSheet<String>(
      context: context,
      backgroundColor: kPanel,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(title: Text('账号 · $name', style: const TextStyle(fontWeight: FontWeight.w700))),
            const Divider(),
            if (canRefresh)
              ListTile(
                leading: const Icon(Icons.refresh),
                title: const Text('刷新授权'),
                onTap: () => Navigator.of(ctx).pop('refresh'),
              ),
            ListTile(
              leading: const Icon(Icons.key_outlined),
              title: const Text('查看密钥'),
              onTap: () => Navigator.of(ctx).pop('creds'),
            ),
            ListTile(
              leading: const Icon(Icons.drive_file_rename_outline),
              title: const Text('改名'),
              onTap: () => Navigator.of(ctx).pop('rename'),
            ),
            ListTile(
              leading: const Icon(Icons.delete_outline),
              title: const Text('删除'),
              onTap: () => Navigator.of(ctx).pop('delete'),
            ),
            const SizedBox(height: 6),
          ],
        ),
      ),
    );
    if (action == null || !mounted) return;
    switch (action) {
      case 'creds':
        await _showCredentials(context, api, driver, name);
        break;
      case 'rename':
        if (await _renameAccount(context, api, driver, name) && mounted) {
          _load();
        }
        break;
      case 'delete':
        if (await _deleteAccount(context, api, driver, name) && mounted) {
          _load();
        }
        break;
      case 'refresh':
        if (driver == '115') {
          await _refresh115(name);
        } else if (driver == '139') {
          await _refresh139();
        }
        break;
    }
  }

  Widget _accountRow({
    required String driver,
    required String name,
    String sub = '',
    String badge = '',
    bool canRefresh = true,
    VoidCallback? onTap,
  }) {
    return RowCard(
      child: TileBtn(
        padding: const EdgeInsets.fromLTRB(10, 5, 4, 5),
        leading: const Icon(Icons.cloud_outlined, size: 18, color: kMuted),
        title: name,
        sub: sub,
        badge: badge.isEmpty ? null : badge,
        onTap: onTap,
        trailing: IconButton(
          tooltip: '更多',
          onPressed: () => _accountMenu(driver, name, canRefresh: canRefresh),
          icon: const Icon(Icons.more_vert, size: 20, color: kMuted),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return SettingsCard(
      title: '网盘驱动',
      accent: kModBlue,
      icon: Icons.cloud_outlined,
      child: _loading
          ? const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator()))
          : Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (_error.isNotEmpty) ...[NoticeCard(_error, tone: 'warn'), const SizedBox(height: 8)],
        // OneDrive（只有一份凭据：一行显示状态，编辑/测试在弹窗里）
        RowCard(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(10, 2, 2, 2),
            child: Row(
              children: [
                const Icon(Icons.cloud_circle, size: 18, color: kMuted),
                const SizedBox(width: 8),
                const Text('OneDrive', style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700)),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(_odConfigured ? (_odUser.isEmpty ? '已配置' : _odUser) : '未配置',
                      maxLines: 1, overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 13.5, color: _odConfigured ? kOk : kMuted)),
                ),
                HeaderButton('编辑', onPressed: _editOneDrive, primary: true),
              ],
            ),
          ),
        ),
        const Divider(height: 14),
        // 115
        Row(
          children: [
            const Expanded(child: Text('115 云盘', style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700))),
            TextButton.icon(
              onPressed: () => _add115(),
              icon: const Icon(Icons.add, size: 16),
              label: const Text('添加'),
            ),
          ],
        ),
        if (_v115.isEmpty)
          const Padding(
            padding: EdgeInsets.only(bottom: 6),
            child: Text('还没有账号，点「+ 添加」扫码授权', style: TextStyle(fontSize: 13.5, color: kMuted)),
          )
        else
          for (final a in _v115)
            _accountRow(
              driver: '115',
              name: (a['name'] ?? '').toString(),
              badge: a['valid'] == true ? '有效' : '未授权',
              sub: [
                if ((a['uid'] ?? '').toString().isNotEmpty) 'UID ${a['uid'].toString().length > 10 ? '${a['uid'].toString().substring(0, 10)}…' : a['uid']}',
                _expiryBadge(a['expires_at']),
              ].where((e) => e.isNotEmpty).join(' · '),
            ),
        const Divider(height: 22),
        // 139
        Row(
          children: [
            const Expanded(child: Text('移动云盘 139', style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700))),
            TextButton.icon(
              onPressed: _add139,
              icon: const Icon(Icons.add, size: 16),
              label: const Text('添加'),
            ),
          ],
        ),
        if (_d139.isEmpty)
          const Padding(
            padding: EdgeInsets.only(bottom: 6),
            child: Text('还没有账号，点「+ 添加」扫码授权', style: TextStyle(fontSize: 13.5, color: kMuted)),
          )
        else
          for (final a in _d139)
            _accountRow(
              driver: '139',
              name: (a['name'] ?? '').toString(),
              sub: (a['meta'] ?? '').toString(),
              badge: '已授权',
            ),
        const Divider(height: 22),
        // OpenList
        Row(
          children: [
            const Expanded(child: Text('OpenList', style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700))),
            TextButton.icon(
              onPressed: () => _openlistEdit(),
              icon: const Icon(Icons.add, size: 16),
              label: const Text('添加'),
            ),
          ],
        ),
        if (_openlist.isEmpty)
          const Padding(
            padding: EdgeInsets.only(bottom: 6),
            child: Text('还没有 OpenList 实例', style: TextStyle(fontSize: 13.5, color: kMuted)),
          )
        else
          for (final a in _openlist)
            RowCard(
              child: TileBtn(
                padding: const EdgeInsets.fromLTRB(10, 5, 4, 5),
                leading: const Icon(Icons.storage_outlined, size: 18, color: kMuted),
                title: (a['name'] ?? '').toString(),
                sub: (a['address'] ?? '').toString(),
                trailing: PopupMenuButton<String>(
                  icon: const Icon(Icons.more_vert, size: 20, color: kMuted),
                  onSelected: (v) {
                    if (v == 'edit') _openlistEdit(a);
                    if (v == 'delete') _openlistDelete(a);
                  },
                  itemBuilder: (_) => const [
                    PopupMenuItem(value: 'edit', child: Text('编辑')),
                    PopupMenuItem(value: 'delete', child: Text('删除')),
                  ],
                ),
              ),
            ),
      ],
    ),
    );
  }
}

class _OneDriveDialog extends StatefulWidget {
  const _OneDriveDialog({
    required this.api,
    required this.tenant,
    required this.clientId,
    required this.clientSecret,
    required this.user,
  });

  final ApiClient api;
  final String tenant;
  final String clientId;
  final String clientSecret;
  final String user;

  @override
  State<_OneDriveDialog> createState() => _OneDriveDialogState();
}

class _OneDriveDialogState extends State<_OneDriveDialog> {
  late final TextEditingController _tenant;
  late final TextEditingController _clientId;
  late final TextEditingController _secret;
  late final TextEditingController _user;

  @override
  void initState() {
    super.initState();
    _tenant = TextEditingController(text: widget.tenant);
    _clientId = TextEditingController(text: widget.clientId);
    _secret = TextEditingController(text: widget.clientSecret);
    _user = TextEditingController(text: widget.user);
  }

  @override
  void dispose() {
    _tenant.dispose();
    _clientId.dispose();
    _secret.dispose();
    _user.dispose();
    super.dispose();
  }

  bool _testing = false;

  Future<void> _test() async {
    if (_testing) return;
    setState(() => _testing = true);
    try {
      final res = await widget.api.post('/api/onedrive/test', timeout: const Duration(seconds: 40));
      if (!mounted) return;
      if (res is Map && res['ok'] == true) {
        toast(context, 'OneDrive 连接正常（${res['freeGb'] ?? '?'}/${res['totalGb'] ?? '?'} GB 可用）');
      } else {
        final err = res is Map ? (res['error'] ?? '未知错误') : res;
        toast(context, '连接失败：$err', error: true);
      }
    } catch (e) {
      if (mounted) toast(context, '测试失败：$e', error: true);
    } finally {
      if (mounted) setState(() => _testing = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      title: const Text('OneDrive 凭据', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
      content: SizedBox(
        width: 420,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(controller: _tenant, decoration: const InputDecoration(labelText: '租户（tenant）')),
              const SizedBox(height: 10),
              TextField(controller: _clientId, decoration: const InputDecoration(labelText: 'Client ID')),
              const SizedBox(height: 10),
              TextField(
                controller: _secret,
                obscureText: true,
                decoration: const InputDecoration(labelText: 'Client Secret', helperText: '留空表示不修改'),
              ),
              const SizedBox(height: 10),
              TextField(controller: _user, decoration: const InputDecoration(labelText: '邮箱 / 用户')),
              const SizedBox(height: 8),
              const Text('在 Azure 应用注册里创建应用并授予 Files.ReadWrite.All、offline_access 权限。',
                  style: TextStyle(fontSize: 12.5, color: kMuted)),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(onPressed: _testing ? null : _test, child: Text(_testing ? '测试中…' : '测试连接')),
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('取消')),
        FilledButton(
          onPressed: () => Navigator.of(context).pop({
            'tenant': _tenant.text.trim(),
            'clientId': _clientId.text.trim(),
            'clientSecret': _secret.text.trim(),
            'user': _user.text.trim(),
          }),
          child: const Text('保存'),
        ),
      ],
    );
  }
}

class _OpenListDialog extends StatefulWidget {
  const _OpenListDialog({this.item});

  final Map<String, dynamic>? item;

  @override
  State<_OpenListDialog> createState() => _OpenListDialogState();
}

class _OpenListDialogState extends State<_OpenListDialog> {
  late final TextEditingController _name;
  late final TextEditingController _address;
  late final TextEditingController _username;
  late final TextEditingController _password;

  @override
  void initState() {
    super.initState();
    final it = widget.item ?? const {};
    _name = TextEditingController(text: (it['name'] ?? '').toString());
    _address = TextEditingController(text: (it['address'] ?? '').toString());
    _username = TextEditingController(text: (it['username'] ?? '').toString());
    _password = TextEditingController(text: '');
  }

  @override
  void dispose() {
    _name.dispose();
    _address.dispose();
    _username.dispose();
    _password.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      title: Text(widget.item == null ? '添加 OpenList 实例' : '编辑 OpenList 实例',
          style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
      content: SizedBox(
        width: 420,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(controller: _name, decoration: const InputDecoration(labelText: '名称')),
              const SizedBox(height: 10),
              TextField(controller: _address, decoration: const InputDecoration(labelText: '地址', hintText: 'https://alist.example.com')),
              const SizedBox(height: 10),
              TextField(controller: _username, decoration: const InputDecoration(labelText: '用户名')),
              const SizedBox(height: 10),
              TextField(
                controller: _password,
                obscureText: true,
                decoration: InputDecoration(
                  labelText: '密码',
                  helperText: widget.item == null ? '密码必填' : '编辑时密码也需重新输入',
                ),
              ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('取消')),
        FilledButton(
          onPressed: () => Navigator.of(context).pop({
            'name': _name.text.trim(),
            'address': _address.text.trim(),
            'username': _username.text.trim(),
            'password': _password.text,
          }),
          child: const Text('保存'),
        ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// 同步面板
// ---------------------------------------------------------------------------
class SyncPanel extends StatefulWidget {
  const SyncPanel({super.key, required this.api});

  final ApiClient api;

  @override
  State<SyncPanel> createState() => _SyncPanelState();
}

class _SyncPanelState extends State<SyncPanel> {
  bool _loading = true;
  String _error = '';

  // 媒体根
  String _rootBackend = 'repo';
  String _root = '';

  // 同步目录：driverKey -> list of {name, dirs}
  Map<String, List<Map<String, dynamic>>> _saved = {};
  Map<String, dynamic> _accounts = {};
  List<Map<String, dynamic>> _drivers = [];

  // 通知同步
  String _notifyToken = '';
  String _notifyUrl = '';

  ApiClient get api => widget.api;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = '';
    });
    final errors = <String>[];
    try {
      final root = await api.get('/api/library-root');
      if (root is Map) {
        _rootBackend = (root['backend'] ?? 'repo').toString();
        _root = (root['root'] ?? '').toString();
      }
    } catch (e) {
      errors.add('媒体根：$e');
    }
    try {
      final data = await api.get('/api/sync-dirs');
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      final savedRaw = map['saved'];
      final saved = <String, List<Map<String, dynamic>>>{};
      if (savedRaw is Map) {
        for (final e in savedRaw.entries) {
          final list = e.value is List ? e.value as List : const [];
          saved[e.key.toString()] = list
              .whereType<Map>()
              .map((x) => {
                    'name': (x['name'] ?? '').toString(),
                    'dirs': ((x['dirs'] as List?) ?? const []).map((d) => d.toString()).toList(),
                  })
              .toList();
        }
      }
      _saved = saved;
      _accounts = map['accounts'] is Map ? Map<String, dynamic>.from(map['accounts'] as Map) : {};
      _drivers = ((map['drivers'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => Map<String, dynamic>.from(e))
          .toList();
    } catch (e) {
      errors.add('同步目录：$e');
    }
    try {
      final n = await api.get('/api/notify/token');
      if (n is Map) {
        _notifyToken = (n['token'] ?? '').toString();
        _notifyUrl = (n['url'] ?? '').toString();
      }
    } catch (e) {
      errors.add('通知 token：$e');
    }
    if (!mounted) return;
    setState(() {
      _loading = false;
      _error = errors.join('；');
    });
  }

  Future<void> _saveSyncDirs() async {
    final body = <String, dynamic>{};
    for (final e in _saved.entries) {
      body[e.key] = e.value;
    }
    final res = await guard(
      context,
      () => api.post('/api/sync-dirs', body: body),
      loading: '正在保存同步目录…',
      failPrefix: '保存失败：',
    );
    if (res is Map && mounted) {
      final err = (res['error'] ?? '').toString();
      if (err.isNotEmpty) {
        toast(context, '保存失败：$err', error: true);
      } else {
        toast(context, '已保存同步目录');
        _load();
      }
    }
  }

  Future<void> _editRoot() async {
    var backend = _rootBackend;
    var root = _root;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setS) => AlertDialog(
      scrollable: true,
          backgroundColor: kPanel,
          title: const Text('媒体库根', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
          content: SizedBox(
            width: 420,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                DropdownButtonFormField<String>(
                  initialValue: backend,
                  decoration: const InputDecoration(labelText: '位置'),
                  items: const [
                    DropdownMenuItem(value: 'onedrive', child: Text('OneDrive')),
                    DropdownMenuItem(value: '139', child: Text('移动云盘 139')),
                    DropdownMenuItem(value: 'openlist', child: Text('OpenList')),
                    if ('repo' == 'repo') DropdownMenuItem(value: 'repo', child: Text('仓库根目录（旧配置）')),
                  ],
                  onChanged: (v) => backend = v ?? backend,
                ),
                const SizedBox(height: 10),
                TextFormField(
                  initialValue: root,
                  decoration: const InputDecoration(labelText: '目录路径', hintText: '如 strm'),
                  onChanged: (v) => root = v,
                ),
                const SizedBox(height: 8),
                Align(
                  alignment: Alignment.centerLeft,
                  child: OutlinedButton.icon(
                    onPressed: () async {
                      final picked = await showDialog<String>(
                        context: ctx,
                        builder: (_) => RootBrowser(api: api, driver: backend),
                      );
                      if (picked != null) {
                        setS(() => root = picked);
                      }
                    },
                    icon: const Icon(Icons.folder_open, size: 16),
                    label: const Text('选择目录'),
                  ),
                ),
                const SizedBox(height: 6),
                const Text('仓库目录已不再是可选媒体库根（旧配置仍可读取，保存会被拒绝）。请选 OneDrive / 139 / OpenList。',
                    style: TextStyle(fontSize: 12.5, color: kMuted)),
              ],
            ),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('取消')),
            FilledButton(onPressed: () => Navigator.of(ctx).pop(true), child: const Text('保存')),
          ],
        ),
      ),
    );
    if (ok != true) return;
    final res = await guard(
      context,
      () => api.post('/api/library-root', body: {'backend': backend, 'root': root}),
      loading: '正在保存…',
      failPrefix: '保存失败：',
    );
    if (res != null && mounted) {
      toast(context, '已保存根目录：$root');
      _load();
    }
  }

  Future<void> _addAccount() async {
    // 已授权账号里没在列表中的
    final options = <(String, String, String)>[]; // driverKey, name, meta
    for (final d in _drivers) {
      if (d['syncer'] != true) continue;
      final key = d['key'].toString();
      final list = (_accounts[key] as List?) ?? const [];
      final existing = (_saved[key] ?? const []).map((e) => e['name']).toSet();
      for (final a in list.whereType<Map>()) {
        final name = (a['name'] ?? '').toString();
        if (name.isEmpty || existing.contains(name)) continue;
        options.add((key, name, (a['meta'] ?? '').toString()));
      }
    }
    if (!mounted) return;
    if (options.isEmpty) {
      final anyAccount = _accounts.values.any((v) => v is List && v.isNotEmpty);
      await showDialog<void>(
        context: context,
        builder: (ctx) => AlertDialog(
      scrollable: true,
          backgroundColor: kPanel,
          title: const Text('添加同步账号', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
          content: Text(anyAccount ? '所有已授权的账号都已经在同步目录里了。' : '还没有已授权的网盘账号。先去「网盘驱动」里授权：115 / 移动云盘 139 / OpenList。',
              style: const TextStyle(fontSize: 14.5)),
          actions: [FilledButton(onPressed: () => Navigator.of(ctx).pop(), child: const Text('知道了'))],
        ),
      );
      return;
    }
    final picked = await showDialog<(String, String, String)>(
      context: context,
      builder: (ctx) => SimpleDialog(
        backgroundColor: kPanel,
        title: const Text('添加同步账号', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
        children: [
          for (final o in options)
            SimpleDialogOption(
              onPressed: () => Navigator.of(ctx).pop(o),
              child: Text('${_driverKeys[o.$1] ?? o.$1} · ${o.$2}${o.$3.isEmpty ? '' : '（${o.$3}）'}', style: const TextStyle(fontSize: 14.5)),
            ),
          SimpleDialogOption(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('取消', style: TextStyle(color: kMuted)),
          ),
        ],
      ),
    );
    if (picked == null) return;
    setState(() {
      _saved.putIfAbsent(picked.$1, () => []).add({'name': picked.$2, 'dirs': <String>[]});
    });
  }

  Future<void> _copyNotifyUrl() async {
    await copyText(context, _notifyUrl, label: '已复制');
  }

  Future<void> _regenToken() async {
    final ok = await confirmDialog(context,
        title: '重新生成 Token',
        message: '旧 token 立刻失效，bili-sync-up 的 Headers 要改成新的。继续？',
        confirmLabel: '重新生成');
    if (!ok) return;
    final res = await guard(
      context,
      () => api.post('/api/notify/token'),
      loading: '正在生成…',
      failPrefix: '生成失败：',
    );
    if (res is Map && mounted) {
      setState(() {
        _notifyToken = (res['token'] ?? '').toString();
        _notifyUrl = (res['url'] ?? '').toString();
      });
      toast(context, '已生成新 token');
    }
  }

  @override
  Widget build(BuildContext context) {
    return SettingsCard(
      title: '同步',
      accent: kModGreen,
      icon: Icons.sync,
      actions: [
        HeaderButton('增量同步',
            onPressed: () => triggerAction(context, api, 'sync-incremental', okMessage: '已触发增量同步'),
            primary: true),
        PopupMenuButton<String>(
          tooltip: '更多',
          padding: EdgeInsets.zero,
          onSelected: (v) {
            if (v == 'full') {
              triggerAction(context, api, 'sync-full',
                  confirmTitle: '重建映射', confirmMessage: '重建 115 目录映射？不会重新下载文件。', okMessage: '已触发重建映射');
            } else if (v == 'force') {
              triggerAction(context, api, 'sync-force',
                  confirmTitle: '强制重下', confirmMessage: '会覆盖镜像中已存在的文件，确定继续？', okMessage: '已触发强制重下');
            } else if (v == 'reload') {
              _load();
            }
          },
          itemBuilder: (_) => const [
            PopupMenuItem(value: 'full', child: Text('重建映射')),
            PopupMenuItem(value: 'force', child: Text('强制重下')),
            PopupMenuItem(value: 'reload', child: Text('刷新')),
          ],
          child: const Padding(
            padding: EdgeInsets.symmetric(horizontal: 8, vertical: 6),
            child: Text('更多⋯', style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: kInk2)),
          ),
        ),
      ],
      child: _loading
          ? const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator()))
          : Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (_error.isNotEmpty) ...[NoticeCard(_error, tone: 'warn'), const SizedBox(height: 8)],
        // 媒体根（一行）
        Panel(
          color: kPanel2,
          padding: const EdgeInsets.fromLTRB(10, 4, 4, 4),
          child: Row(
            children: [
              const Text('媒体根', style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700)),
              const SizedBox(width: 8),
              Expanded(
                child: Text('${_backendLabel(_rootBackend)} / ${_root.isEmpty ? '(未设置)' : _root}',
                    maxLines: 1, overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 13.5, color: kMuted)),
              ),
              HeaderButton('修改', onPressed: _editRoot, primary: true),
            ],
          ),
        ),
        const SizedBox(height: 12),
        // 同步目录
        Row(
          children: [
            const Expanded(child: Text('同步目录', style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700))),
            TextButton.icon(
              onPressed: _addAccount,
              icon: const Icon(Icons.add, size: 16),
              label: const Text('添加账号'),
            ),
            const SizedBox(width: 4),
            FilledButton(
              onPressed: _saveSyncDirs,
              style: FilledButton.styleFrom(visualDensity: VisualDensity.compact),
              child: const Text('保存'),
            ),
          ],
        ),
        const SizedBox(height: 4),
        Builder(builder: (context) {
          final syncerKeys = _drivers.where((d) => d['syncer'] == true).map((d) => d['key'].toString()).toList();
          final shownKeys = syncerKeys.where((k) => (_saved[k] ?? const []).isNotEmpty).toList();
          if (shownKeys.isEmpty) {
            return const Padding(
              padding: EdgeInsets.symmetric(vertical: 8),
              child: Text('还没有同步账号：点「添加账号」从网盘驱动里选一个已授权的账号。',
                  style: TextStyle(fontSize: 13.5, color: kMuted)),
            );
          }
          final children = <Widget>[];
          for (final key in shownKeys) {
            final entries = _saved[key] ?? [];
            for (var i = 0; i < entries.length; i++) {
              final entry = entries[i];
              final dirs = ((entry['dirs'] as List?) ?? const []).cast<String>();
              children.add(Panel(
                color: kPanel2,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Text('${_driverKeys[key] ?? key} · ${entry['name']}',
                            style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700)),
                        const Spacer(),
                        IconButton(
                          tooltip: '移除账号',
                          visualDensity: VisualDensity.compact,
                          onPressed: () => setState(() => entries.removeAt(i)),
                          icon: const Icon(Icons.close, size: 16, color: kMuted),
                        ),
                      ],
                    ),
                    if (dirs.isEmpty)
                      const Padding(
                        padding: EdgeInsets.only(bottom: 6),
                        child: Text('未选目录 → 不同步', style: TextStyle(fontSize: 13.5, color: kMuted)),
                      )
                    else
                      Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        children: [
                          for (final d in dirs)
                            InputChip(
                              label: Text(d, style: const TextStyle(fontSize: 12.5)),
                              backgroundColor: kPanel2,
                              onDeleted: () => setState(() => dirs.remove(d)),
                            ),
                        ],
                      ),
                    const SizedBox(height: 6),
                    Align(
                      alignment: Alignment.centerLeft,
                      child: TextButton.icon(
                        onPressed: () async {
                          // 选择目录并添加到该账号
                          final meta = _drivers.firstWhere((d) => d['key'] == key, orElse: () => const {'driver': ''});
                          final driver = (meta['driver'] ?? '').toString();
                          if (driver.isEmpty) return;
                          final picked = await showDialog<String>(
                            context: context,
                            builder: (_) => DirBrowser(api: api, driver: driver, account: entry['name'].toString()),
                          );
                          if (picked == null) return;
                          final clean = picked.replaceAll(RegExp(r'^/+'), '').replaceAll(RegExp(r'/+$'), '');
                          if (clean.isEmpty) {
                            if (context.mounted) toast(context, '请先进入要同步的目录', error: true);
                            return;
                          }
                          setState(() {
                            final list = (entry['dirs'] as List).cast<String>();
                            if (!list.contains(clean)) list.add(clean);
                          });
                        },
                        icon: const Icon(Icons.add, size: 16),
                        label: const Text('添加目录'),
                      ),
                    ),
                  ],
                ),
              ));
            }
          }
          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (var i = 0; i < children.length; i++)
                Padding(padding: const EdgeInsets.only(bottom: 8), child: children[i]),
            ],
          );
        }),
        const Divider(height: 24),
        // 通知同步
        Row(
          children: [
            const Expanded(child: Text('通知同步（bili-sync-up → 139）', style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700))),
            TextButton(onPressed: _regenToken, child: const Text('重新生成')),
          ],
        ),
        const SizedBox(height: 4),
        const Text('bili-sync-up 的「推送通知」选 Webhook：URL 填下方地址，自定义 Headers 填 {"X-CI-Token":"<Token>"}。任意通知都会触发一次 139 增量同步（115 不动）。',
            style: TextStyle(fontSize: 12.5, color: kMuted)),
        const SizedBox(height: 8),
        Panel(
          color: kPanel2,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const Text('Webhook URL', style: TextStyle(fontSize: 12.5, color: kMuted)),
              const SizedBox(height: 2),
              SelectableText(_notifyUrl, style: const TextStyle(fontSize: 13.5)),
              const SizedBox(height: 8),
              Row(
                children: [
                  const Text('Token', style: TextStyle(fontSize: 12.5, color: kMuted)),
                  const SizedBox(width: 8),
                  Expanded(
                    child: SelectableText(
                      _notifyToken.isEmpty ? '(未生成)' : '${_notifyToken.substring(0, 6)}…${_notifyToken.substring(_notifyToken.length - 4)}',
                      style: const TextStyle(fontSize: 13.5),
                    ),
                  ),
                  TextButton(onPressed: () => copyText(context, _notifyToken, label: 'Token 已复制'), child: const Text('复制 Token')),
                  TextButton(onPressed: _copyNotifyUrl, child: const Text('复制 URL')),
                ],
              ),
            ],
          ),
        ),
        const SizedBox(height: 4),
      ],
    ),
    );
  }

  String _backendLabel(String backend) => switch (backend) {
        'onedrive' => 'OneDrive',
        '139' => '139 云盘',
        'openlist' => 'OpenList',
        'repo' => '仓库根目录',
        _ => backend,
      };
}

/// 媒体库根目录浏览器（/api/library-root/browse）。
class RootBrowser extends StatefulWidget {
  const RootBrowser({super.key, required this.api, required this.driver, this.abs, this.startPath = ''});

  final ApiClient api;
  final String driver;

  /// 显式指定是否用盘内绝对路径（媒体库选目录：显式驱动=true、继承全局=false）；
  /// 为空时沿用媒体根的老规则（139/OpenList 用相对路径）。
  final bool? abs;
  final String startPath;

  @override
  State<RootBrowser> createState() => RootBrowserState();
}

class RootBrowserState extends State<RootBrowser> {
  bool _loading = true;
  String _error = '';
  String _path = '';
  List<Map<String, dynamic>> _entries = [];
  int _abs = 1;

  @override
  void initState() {
    super.initState();
    _path = widget.startPath;
    if (widget.abs != null) {
      _abs = widget.abs! ? 1 : 0;
    } else if (widget.driver == 'openlist' || widget.driver == '139') {
      _abs = 0;
    }
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = '';
    });
    try {
      final data = await widget.api.get('/api/library-root/browse', query: {
        'driver': widget.driver,
        'path': _path,
        if (_abs == 1) 'abs': '1',
      }, timeout: const Duration(seconds: 45));
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      if (!mounted) return;
      setState(() {
        _entries = ((map['entries'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .where((e) => e['isDir'] != false)
            .toList();
        if ((map['path'] ?? '').toString().isNotEmpty) _path = map['path'].toString();
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = e.toString();
      });
    }
  }

  Future<void> _up() async {
    if (_path.isEmpty || _path == '/' || _path == '.') return;
    final parts = _path.split('/').where((e) => e.isNotEmpty).toList();
    if (parts.isNotEmpty) parts.removeLast();
    _path = parts.join('/');
    await _load();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      titlePadding: const EdgeInsets.fromLTRB(20, 16, 12, 0),
      title: Row(
        children: [
          const Expanded(child: Text('选择目录', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700))),
          IconButton(onPressed: () => Navigator.of(context).pop(), icon: const Icon(Icons.close)),
        ],
      ),
      contentPadding: const EdgeInsets.fromLTRB(16, 6, 16, 0),
      content: SizedBox(
        width: 420,
        height: 420,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                IconButton(tooltip: '上一级', onPressed: _up, icon: const Icon(Icons.arrow_upward, size: 20)),
                Expanded(
                  child: Text(_path.isEmpty || _path == '.' ? '/' : _path,
                      maxLines: 1, overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 13.5, color: kMuted)),
                ),
                TextButton(
                  onPressed: () => Navigator.of(context).pop(_path),
                  child: const Text('选择此目录'),
                ),
              ],
            ),
            const Divider(),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _error.isNotEmpty
                      ? EmptyHint('加载失败：$_error', action: FilledButton(onPressed: _load, child: const Text('重试')))
                      : _entries.isEmpty
                          ? const EmptyHint('这里没有子目录', icon: Icons.folder_open)
                          : ListView.builder(
                              itemCount: _entries.length,
                              itemBuilder: (ctx, i) {
                                final e = _entries[i];
                                return ListTile(
                                  dense: true,
                                  leading: const Icon(Icons.folder, size: 20, color: kWarn),
                                  title: Text(e['name']?.toString() ?? '', style: const TextStyle(fontSize: 14.5)),
                                  trailing: const Icon(Icons.chevron_right, size: 18, color: kMuted),
                                  onTap: () {
                                    _path = (e['path'] ?? _path).toString();
                                    _load();
                                  },
                                );
                              },
                            ),
            ),
          ],
        ),
      ),
    );
  }
}
