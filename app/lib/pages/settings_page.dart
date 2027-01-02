import 'package:flutter/material.dart';
import '../api.dart';
import '../main.dart';
import '../ui.dart';
import 'settings_drives.dart';

String _two(int n) => n.toString().padLeft(2, '0');

String fmtTime(dynamic v) {
  if (v == null) return '';
  DateTime? dt;
  if (v is num) {
    final n = v.toInt();
    if (n <= 0) return '';
    dt = DateTime.fromMillisecondsSinceEpoch(n > 100000000000 ? n : n * 1000);
  } else {
    dt = DateTime.tryParse(v.toString());
  }
  if (dt == null) return v.toString();
  return '${dt.year}-${_two(dt.month)}-${_two(dt.day)} ${_two(dt.hour)}:${_two(dt.minute)}';
}

/// 相对时间（刚刚 / N 分钟前 / N 小时前 / N 天前 / 具体时间）。
String relTime(dynamic v) {
  if (v == null) return '';
  int? ms;
  if (v is num) {
    final n = v.toInt();
    if (n <= 0) return '';
    ms = n > 100000000000 ? n : n * 1000;
  } else {
    final dt = DateTime.tryParse(v.toString());
    if (dt == null) return v.toString();
    ms = dt.millisecondsSinceEpoch;
  }
  final diff = DateTime.now().millisecondsSinceEpoch - ms;
  if (diff < 0) return fmtTime(v);
  final minutes = diff ~/ 60000;
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return '$minutes 分钟前';
  final hours = minutes ~/ 60;
  if (hours < 24) return '$hours 小时前';
  final days = hours ~/ 24;
  if (days < 30) return '$days 天前';
  return fmtTime(v);
}

class FormFieldSpec {
  const FormFieldSpec(
    this.key,
    this.label, {
    this.initial = '',
    this.hint = '',
    this.obscure = false,
    this.multiline = false,
    this.keyboard,
    this.helper = '',
  });

  final String key;
  final String label;
  final String initial;
  final String hint;
  final bool obscure;
  final bool multiline;
  final TextInputType? keyboard;
  final String helper;
}

Future<Map<String, String>?> formDialog(
  BuildContext context, {
  required String title,
  required List<FormFieldSpec> fields,
  String note = '',
  String confirmLabel = '保存',
}) {
  return showDialog<Map<String, String>>(
    context: context,
    builder: (_) => _FormDialog(title: title, fields: fields, note: note, confirmLabel: confirmLabel),
  );
}

class _FormDialog extends StatefulWidget {
  const _FormDialog({
    required this.title,
    required this.fields,
    required this.note,
    required this.confirmLabel,
  });

  final String title;
  final List<FormFieldSpec> fields;
  final String note;
  final String confirmLabel;

  @override
  State<_FormDialog> createState() => _FormDialogState();
}

class _FormDialogState extends State<_FormDialog> {
  late final Map<String, TextEditingController> _ctrls;

  @override
  void initState() {
    super.initState();
    _ctrls = {
      for (final f in widget.fields) f.key: TextEditingController(text: f.initial),
    };
  }

  @override
  void dispose() {
    for (final c in _ctrls.values) {
      c.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      title: Text(widget.title, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
      contentPadding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
      content: SizedBox(
        width: 420,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (final f in widget.fields)
                Padding(
                  padding: const EdgeInsets.only(bottom: 10),
                  child: TextField(
                    controller: _ctrls[f.key],
                    obscureText: f.obscure,
                    maxLines: f.multiline ? 4 : 1,
                    keyboardType: f.keyboard,
                    autocorrect: false,
                    decoration: InputDecoration(
                      labelText: f.label,
                      hintText: f.hint.isEmpty ? null : f.hint,
                      helperText: f.helper.isEmpty ? null : f.helper,
                      helperMaxLines: 2,
                    ),
                  ),
                ),
              if (widget.note.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(bottom: 6),
                  child: Text(widget.note, style: const TextStyle(fontSize: 13.5, color: kMuted)),
                ),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('取消')),
        FilledButton(
          onPressed: () => Navigator.of(context).pop({
            for (final f in widget.fields) f.key: _ctrls[f.key]!.text.trim(),
          }),
          child: Text(widget.confirmLabel),
        ),
      ],
    );
  }
}

class SettingsPage extends StatelessWidget {
  const SettingsPage({
    super.key,
    required this.api,
    required this.username,
    required this.server,
    required this.onLogout,
    required this.onSessionLost,
  });

  final ApiClient api;
  final String username;
  final String server;
  final Future<void> Function({String? message}) onLogout;
  final Future<void> Function() onSessionLost;

  Future<void> _logout(BuildContext context) async {
    final ok = await confirmDialog(context,
        title: '退出登录', message: '退出当前管理员会话？', confirmLabel: '退出', danger: true);
    if (ok) await onLogout();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.transparent,
      body: SafeArea(
        bottom: false,
        child: ListView(
          padding: const EdgeInsets.fromLTRB(12, 8, 12, 28),
          children: [
            Panel(
              padding: const EdgeInsets.fromLTRB(12, 4, 4, 4),
              child: Row(
                children: [
                  const Icon(Icons.admin_panel_settings_outlined, color: kAccent, size: 20),
                  const SizedBox(width: 8),
                  Text(username.isEmpty ? '管理员' : username,
                      maxLines: 1, style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700)),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(server,
                        maxLines: 1, overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 12.5, color: kMuted)),
                  ),
                  HeaderButton('退出', onPressed: () => _logout(context), danger: true),
                ],
              ),
            ),
            const SizedBox(height: 8),
          _DebugPanel(api: api),
          DrivesPanel(api: api),
          SyncPanel(api: api),
          _LibrariesPanel(api: api),
          _ImagesPanel(api: api),
          _UsersPanel(api: api, me: username, onSessionLost: onSessionLost),
          _LiveTvPanel(api: api),
          _HistoryPanel(api: api),
          ],
        ),
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// 系统诊断
// ---------------------------------------------------------------------------
class _DebugPanel extends StatefulWidget {
  const _DebugPanel({required this.api});

  final ApiClient api;

  @override
  State<_DebugPanel> createState() => _DebugPanelState();
}

class _DebugPanelState extends State<_DebugPanel> {
  bool _loading = false;
  String _error = '';
  Map<String, dynamic>? _data;

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = '';
    });
    try {
      final data = await widget.api.get('/api/debug', timeout: const Duration(seconds: 60));
      if (!mounted) return;
      setState(() {
        _data = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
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

  @override
  Widget build(BuildContext context) {
    final d = _data;
    final summary = d == null ? null : d['summary'];
    final checks = ((d?['checks'] as List?) ?? const []).whereType<Map>().toList();
    final stats = d?['stats'] is Map ? d!['stats'] as Map : const {};
    final d1 = stats['d1'] is Map ? stats['d1'] as Map : const {};
    return SettingsCard(
      title: '系统诊断',
      accent: kAccent,
      icon: Icons.monitor_heart_outlined,
      expandable: false,
      actions: [
        HeaderButton(_loading ? '诊断中…' : '运行诊断', onPressed: _loading ? null : _load, primary: true),
      ],
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_error.isNotEmpty) NoticeCard(_error, tone: 'error'),
          if (summary is Map)
            Text(
              (summary['text'] ?? (summary['healthy'] == true ? '系统健康' : '发现问题')).toString(),
              style: const TextStyle(fontSize: 13.5, color: kMuted),
            ),
          if (d != null) ...[
            const SizedBox(height: 6),
            for (final c in checks)
              Padding(
                padding: const EdgeInsets.only(bottom: 4),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(c['ok'] == true ? Icons.check_circle : Icons.error,
                        size: 15, color: c['ok'] == true ? kOk : kDanger),
                    const SizedBox(width: 6),
                    Expanded(
                      child: Text.rich(
                        TextSpan(children: [
                          TextSpan(text: c['name']?.toString() ?? '', style: const TextStyle(fontWeight: FontWeight.w600)),
                          if ((c['detail'] ?? '').toString().isNotEmpty)
                            TextSpan(text: '  ${c['detail']}', style: const TextStyle(color: kMuted, fontSize: 12.5)),
                        ]),
                        style: const TextStyle(fontSize: 13.5, height: 1.35),
                      ),
                    ),
                  ],
                ),
              ),
            if (d1.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 4, bottom: 4),
                child: Text(
                  d1.entries.map((e) => '${_d1Label(e.key.toString())} ${e.value}').join(' · '),
                  style: const TextStyle(fontSize: 13.5, color: kInk2),
                ),
              ),
            Text('生成时间：${fmtTime(d['generatedAt'])}', style: const TextStyle(fontSize: 12.5, color: kMuted)),
          ],
        ],
      ),
    );
  }

  String _d1Label(String key) => switch (key) {
        'items' => '条目',
        'withPoster' => '有海报',
        'withUrl' => '有地址',
        'persons' => '人物',
        'personsWithBio' => '有简介',
        'personsWithThumb' => '有头像',
        _ => key,
      };
}

// ---------------------------------------------------------------------------
// 媒体库
// ---------------------------------------------------------------------------
class _LibrariesPanel extends StatefulWidget {
  const _LibrariesPanel({required this.api});

  final ApiClient api;

  @override
  State<_LibrariesPanel> createState() => _LibrariesPanelState();
}

class _LibrariesPanelState extends State<_LibrariesPanel> {
  bool _loading = true;
  String _error = '';
  List<Map<String, dynamic>> _libs = [];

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
    try {
      final data = await widget.api.get('/api/libraries');
      final map = data is Map ? data : const {};
      if (!mounted) return;
      setState(() {
        _libs = ((map['libraries'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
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

  Future<void> _edit([Map<String, dynamic>? lib]) async {
    final editing = lib != null;
    final dlg = await showDialog<Map<String, dynamic>>(
      context: context,
      builder: (_) => _LibraryDialog(lib: lib, api: widget.api),
    );
    if (dlg == null) return;
    final body = <String, dynamic>{
      'name': dlg['name'],
      'type': dlg['type'],
      'repoPaths': (dlg['repoPaths'] as List?)?.map((e) => e.toString()).toList() ?? <String>[],
      'driver': dlg['driver'],
      'account': dlg['account'],
      'root': dlg['root'] ?? '',
    };
    final res = await guard(
      context,
      () => editing
          ? widget.api.put('/api/libraries/${lib['id']}', body: body)
          : widget.api.post('/api/libraries', body: body),
      loading: '正在保存…',
      failPrefix: '保存失败：',
    );
    if (res != null && mounted) {
      toast(context, editing ? '媒体库已保存' : '媒体库已创建');
      _load();
    }
  }

  Future<void> _delete(Map<String, dynamic> lib) async {
    final ok = await confirmDialog(context,
        title: '删除媒体库',
        message: '确定删除媒体库「${lib['name']}」？其中的条目也会被删除。',
        confirmLabel: '删除',
        danger: true);
    if (!ok) return;
    final res = await guard(
      context,
      () => widget.api.delete('/api/libraries/${lib['id']}'),
      loading: '正在删除…',
      failPrefix: '删除失败：',
    );
    if (res != null && mounted) {
      toast(context, '已删除');
      _load();
    }
  }

  /// 媒体库一行：名称 + 类型/条数/位置 + 更多菜单。
  Widget _libRow(Map<String, dynamic> lib) {
    final meta = [
      switch (lib['type']) { 'tvshows' => '剧集', 'movies' => '电影', _ => '${lib['type']}' },
      '${lib['itemCount'] ?? 0} 条',
      if ((lib['root'] ?? '').toString().isNotEmpty) '${lib['driver'] ?? ''}/${lib['root']}',
    ].join(' · ');
    return RowCard(
      child: InkWell(
        onTap: () => _edit(lib),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          child: Row(
          children: [
            const Icon(Icons.video_library_outlined, size: 18, color: kMuted),
            const SizedBox(width: 8),
            Text(lib['name']?.toString() ?? '',
                maxLines: 1, style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600)),
            const SizedBox(width: 8),
            Expanded(
              child: Text(meta,
                  maxLines: 1, overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 12.5, color: kMuted)),
            ),
            PopupMenuButton<String>(
              icon: const Icon(Icons.more_vert, size: 20, color: kMuted),
              padding: EdgeInsets.zero,
              onSelected: (v) {
                if (v == 'edit') _edit(lib);
                if (v == 'delete') _delete(lib);
              },
                itemBuilder: (_) => const [
                  PopupMenuItem(value: 'edit', child: Text('编辑')),
                  PopupMenuItem(value: 'delete', child: Text('删除')),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return SettingsCard(
      title: '媒体库',
      accent: kModOrange,
      icon: Icons.video_library_outlined,
      actions: [
        HeaderButton('增量', onPressed: () => triggerAction(context, widget.api, 'scan-incremental', okMessage: '已触发增量扫描')),
        HeaderButton('全量', onPressed: () => triggerAction(context, widget.api, 'scan-full',
            confirmTitle: '全量扫描', confirmMessage: '重新扫描所有媒体库？可能耗时较长。', okMessage: '已触发全量扫描')),
        HeaderButton('+ 添加', onPressed: () => _edit(), primary: true),
      ],
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_error.isNotEmpty) NoticeCard(_error, tone: 'error'),
          if (_loading)
            const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator()))
          else if (_libs.isEmpty)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 6),
              child: Text('还没有媒体库', style: TextStyle(color: kMuted, fontSize: 13.5)),
            )
          else
            for (final lib in _libs) _libRow(lib),
        ],
      ),
    );
  }
}

class _LibraryDialog extends StatefulWidget {
  const _LibraryDialog({this.lib, required this.api});

  final Map<String, dynamic>? lib;
  final ApiClient api;

  @override
  State<_LibraryDialog> createState() => _LibraryDialogState();
}

/// 添加 / 编辑媒体库：类型、驱动、账号都是下拉，目录用媒体根目录浏览器多选（不再手写路径）。
class _LibraryDialogState extends State<_LibraryDialog> {
  late final TextEditingController _name;
  late String _type;
  late String _driver;
  late String _account;
  late List<String> _paths;
  List<Map<String, dynamic>> _accounts = [];
  bool _accountsLoading = false;
  String _globalBackend = 'onedrive';

  @override
  void initState() {
    super.initState();
    final l = widget.lib ?? const <String, dynamic>{};
    _name = TextEditingController(text: (l['name'] ?? '').toString());
    final t = (l['type'] ?? 'movies').toString();
    _type = (t == 'movies' || t == 'tvshows') ? t : 'movies';
    final drv = (l['driver'] ?? '').toString();
    _driver = const ['onedrive', '139', 'openlist'].contains(drv) ? drv : '';
    _account = (l['account'] ?? '').toString();
    final rawPaths = (l['repoPaths'] as List?)?.map((e) => e.toString()).toList() ??
        ((l['repoFullPath'] ?? '').toString().isNotEmpty ? [l['repoFullPath'].toString()] : <String>[]);
    _paths = rawPaths.where((e) => e.trim().isNotEmpty).toList();
    _loadGlobalBackend();
    _loadAccounts();
  }

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  Future<void> _loadGlobalBackend() async {
    try {
      final d = await widget.api.get('/api/library-root');
      if (mounted && d is Map && (d['backend'] ?? '').toString().isNotEmpty) {
        setState(() => _globalBackend = d['backend'].toString());
      }
    } catch (_) { /* 读不到时退回 onedrive */ }
  }

  Future<void> _loadAccounts() async {
    final want = _driver.isNotEmpty && _driver != 'onedrive';
    setState(() {
      _accounts = [];
      _accountsLoading = want;
    });
    if (!want) return;
    try {
      final d = await widget.api.get('/api/drive/accounts', query: {'driver': _driver});
      if (!mounted) return;
      final map = d is Map ? d : const {};
      setState(() {
        _accounts = ((map['Items'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
        _accountsLoading = false;
      });
    } catch (_) {
      if (mounted) setState(() => _accountsLoading = false);
    }
  }

  Future<void> _browse() async {
    final explicit = _driver.isNotEmpty;
    final driver = explicit ? _driver : (_globalBackend.isEmpty ? 'onedrive' : _globalBackend);
    final picked = await showDialog<String>(
      context: context,
      builder: (_) => RootBrowser(api: widget.api, driver: driver, abs: explicit ? true : false),
    );
    if (picked == null) return;
    final p = picked.trim();
    if (p.isEmpty || p == '/') {
      if (mounted) toast(context, '请先进入要选择的目录', error: true);
      return;
    }
    if (!mounted) return;
    setState(() {
      if (!_paths.contains(p)) _paths.add(p);
    });
  }

  void _submit() {
    final name = _name.text.trim();
    if (name.isEmpty) {
      toast(context, '请填写名称', error: true);
      return;
    }
    if (_paths.isEmpty) {
      toast(context, '请至少选择一个目录', error: true);
      return;
    }
    Navigator.of(context).pop(<String, dynamic>{
      'name': name,
      'type': _type,
      'repoPaths': List<String>.from(_paths),
      'driver': _driver,
      'account': _driver.isEmpty ? '' : _account,
      'root': '',
    });
  }

  @override
  Widget build(BuildContext context) {
    final accNames = _accounts.map((a) => (a['name'] ?? '').toString()).where((e) => e.isNotEmpty).toList();
    final accValue = accNames.contains(_account) ? _account : '';
    return AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      title: Text(widget.lib == null ? '添加媒体库' : '编辑媒体库',
          style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
      content: SizedBox(
        width: 420,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            TextField(
              controller: _name,
              decoration: const InputDecoration(labelText: '名称', hintText: '如 日本4K'),
            ),
            const SizedBox(height: 10),
            DropdownButtonFormField<String>(
              key: ValueKey('lib-type-$_type'),
              initialValue: _type,
              decoration: const InputDecoration(labelText: '类型'),
              items: const [
                DropdownMenuItem(value: 'movies', child: Text('电影')),
                DropdownMenuItem(value: 'tvshows', child: Text('剧集')),
              ],
              onChanged: (v) => setState(() => _type = v ?? 'movies'),
            ),
            const SizedBox(height: 10),
            DropdownButtonFormField<String>(
              key: ValueKey('lib-driver-$_driver'),
              initialValue: _driver,
              decoration: const InputDecoration(labelText: '驱动（来自「网盘驱动」）'),
              items: const [
                DropdownMenuItem(value: '', child: Text('继承全局媒体库根')),
                DropdownMenuItem(value: 'onedrive', child: Text('OneDrive')),
                DropdownMenuItem(value: '139', child: Text('移动云盘 139')),
                DropdownMenuItem(value: 'openlist', child: Text('OpenList')),
              ],
              onChanged: (v) {
                setState(() {
                  _driver = v ?? '';
                  _account = '';
                  _paths = [];
                });
                _loadAccounts();
              },
            ),
            const SizedBox(height: 10),
            DropdownButtonFormField<String>(
              key: ValueKey('lib-account-$_driver-$_account-${_accounts.length}'),
              initialValue: accValue,
              isExpanded: true,
              decoration: InputDecoration(
                labelText: '账号',
                hintText: _accountsLoading ? '正在读取账号…' : null,
              ),
              items: [
                const DropdownMenuItem(value: '', child: Text('默认 / 不适用')),
                for (final n in accNames)
                  DropdownMenuItem(
                    value: n,
                    child: Text(n, maxLines: 1, overflow: TextOverflow.ellipsis),
                  ),
              ],
              onChanged: (v) => setState(() => _account = v ?? ''),
            ),
            const SizedBox(height: 6),
            Row(
              children: [
                const Expanded(
                  child: Text('目录（可多选）', style: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600)),
                ),
                HeaderButton('＋ 添加目录', onPressed: _browse, primary: true),
              ],
            ),
            if (_paths.isEmpty)
              const Padding(
                padding: EdgeInsets.symmetric(vertical: 6),
                child: Text('还没选目录', style: TextStyle(fontSize: 13.5, color: kMuted)),
              )
            else
              Wrap(
                spacing: 6,
                runSpacing: 6,
                children: [
                  for (final p in _paths)
                    InputChip(
                      label: Text(p, style: const TextStyle(fontSize: 13.5)),
                      labelStyle: const TextStyle(color: kInk),
                      backgroundColor: kPanel2,
                      side: const BorderSide(color: kBorder),
                      onDeleted: () => setState(() => _paths.remove(p)),
                      deleteIconColor: kMuted,
                      visualDensity: VisualDensity.compact,
                    ),
                ],
              ),
            const SizedBox(height: 8),
            const Text('改动目录/驱动会清空该库已有条目，需要重新扫描。',
                style: TextStyle(fontSize: 13.5, color: kMuted)),
          ],
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('取消')),
        FilledButton(onPressed: _submit, child: Text(widget.lib == null ? '添加' : '保存')),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// 图片生成
// ---------------------------------------------------------------------------
class _ImagesPanel extends StatelessWidget {
  const _ImagesPanel({required this.api});

  final ApiClient api;

  @override
  Widget build(BuildContext context) {
    return SettingsCard(
      title: '图片生成',
      accent: kModIndigo,
      icon: Icons.image_outlined,
      expandable: false,
      actions: [
        const Padding(
          padding: EdgeInsets.only(right: 4),
          child: Text('每日 03:00 自动生成', style: TextStyle(fontSize: 12.5, color: kMuted)),
        ),
        HeaderButton('全部生成', onPressed: () => triggerAction(context, api, 'covers', okMessage: '已触发封面生成'), primary: true),
      ],
      child: const SizedBox.shrink(),
    );
  }
}

// ---------------------------------------------------------------------------
// 用户
// ---------------------------------------------------------------------------
class _UsersPanel extends StatefulWidget {
  const _UsersPanel({required this.api, required this.me, required this.onSessionLost});

  final ApiClient api;
  final String me;
  final Future<void> Function() onSessionLost;

  @override
  State<_UsersPanel> createState() => _UsersPanelState();
}

class _UsersPanelState extends State<_UsersPanel> {
  bool _loading = true;
  String _error = '';
  List<Map<String, dynamic>> _users = [];
  Map<int, String> _libNames = {};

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
    try {
      final data = await widget.api.get('/api/users');
      final libData = await widget.api.get('/api/libraries').catchError((_) => <String, dynamic>{});
      final map = data is Map ? data : const {};
      final libNames = <int, String>{};
      if (libData is Map) {
        for (final l in (libData['libraries'] as List?) ?? const []) {
          if (l is Map) libNames[(l['id'] as num).toInt()] = (l['name'] ?? '').toString();
        }
      }
      if (!mounted) return;
      setState(() {
        _libNames = libNames;
        _users = ((map['users'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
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

  Future<void> _add() async {
    final res = await formDialog(context, title: '添加用户', fields: const [
      FormFieldSpec('username', '用户名'),
      FormFieldSpec('password', '密码', obscure: true),
    ]);
    if (res == null) return;
    if ((res['username'] ?? '').isEmpty || (res['password'] ?? '').isEmpty) {
      if (mounted) toast(context, '用户名和密码都要填', error: true);
      return;
    }
    final ok = await guard(context, () => widget.api.post('/api/users', body: res),
        loading: '正在添加…', failPrefix: '添加失败：');
    if (ok != null && mounted) {
      toast(context, '用户已添加');
      _load();
    }
  }

  Future<void> _edit(Map<String, dynamic> u) async {
    final pw = await formDialog(context,
        title: '编辑用户 · ${u['username']}',
        confirmLabel: '保存',
        note: '密码留空表示不修改；修改自己的密码后需要重新登录。',
        fields: [
          FormFieldSpec('username', '用户名', initial: (u['username'] ?? '').toString()),
          const FormFieldSpec('password', '新密码（留空不改）', obscure: true),
        ]);
    if (pw == null) return;
    var value = u['enableLiveTv'] == true;
    final liveTv = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setS) {
          return AlertDialog(
      scrollable: true,
            backgroundColor: kPanel,
            title: const Text('直播权限', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
            content: SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('允许使用直播 TV', style: TextStyle(fontSize: 14.5)),
              value: value,
              onChanged: (v) {
                setS(() => value = v);
              },
            ),
            actions: [
              TextButton(onPressed: () => Navigator.of(ctx).pop(), child: const Text('取消')),
              FilledButton(onPressed: () => Navigator.of(ctx).pop(value), child: const Text('保存')),
            ],
          );
        },
      ),
    );
    if (liveTv == null) return;
    final body = <String, dynamic>{
      'username': pw['username'],
      'enableLiveTv': liveTv,
    };
    final changedPassword = (pw['password'] ?? '').isNotEmpty;
    if (changedPassword) body['password'] = pw['password'];
    final res = await guard(context, () => widget.api.post('/api/users/${u['id']}/edit', body: body),
        loading: '正在保存…', failPrefix: '保存失败：');
    if (res == null) return;
    if (changedPassword && (u['username']?.toString() == widget.me)) {
      if (!mounted) return;
      toast(context, '密码已修改，请重新登录');
      await widget.onSessionLost();
      return;
    }
    if (mounted) {
      toast(context, '用户已保存');
      _load();
    }
  }

  Future<void> _libraries(Map<String, dynamic> u) async {
    List<Map<String, dynamic>> libs = [];
    try {
      final data = await widget.api.get('/api/libraries');
      final map = data is Map ? data : const {};
      libs = ((map['libraries'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => Map<String, dynamic>.from(e))
          .toList();
    } catch (e) {
      if (mounted) toast(context, '加载媒体库失败：$e', error: true);
      return;
    }
    if (!mounted) return;
    final ids = ((u['libraryIds'] as List?) ?? const []).map((e) => (e as num).toInt()).toSet();
    final res = await showDialog<List<int>>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setS) {
          return AlertDialog(
      scrollable: true,
            backgroundColor: kPanel,
            title: Text('媒体库权限 · ${u['username']}', style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
            content: SizedBox(
              width: 360,
              child: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text('不勾选任何库 = 可以访问全部媒体库。', style: TextStyle(fontSize: 13.5, color: kMuted)),
                    const SizedBox(height: 8),
                    for (final l in libs)
                      CheckboxListTile(
                        contentPadding: EdgeInsets.zero,
                        dense: true,
                        title: Text(l['name']?.toString() ?? '', style: const TextStyle(fontSize: 14.5)),
                        value: ids.contains(l['id']),
                        onChanged: (v) => setS(() {
                          if (v == true) {
                            ids.add((l['id'] as num).toInt());
                          } else {
                            ids.remove(l['id']);
                          }
                        }),
                      ),
                  ],
                ),
              ),
            ),
            actions: [
              TextButton(onPressed: () => Navigator.of(ctx).pop(), child: const Text('取消')),
              FilledButton(onPressed: () => Navigator.of(ctx).pop(ids.toList()), child: const Text('保存')),
            ],
          );
        },
      ),
    );
    if (res == null) return;
    final ok = await guard(context, () => widget.api.post('/api/users/${u['id']}/libraries', body: {'libraryIds': res}),
        loading: '正在保存…', failPrefix: '保存失败：');
    if (ok != null && mounted) {
      toast(context, '权限已保存');
      _load();
    }
  }

  Future<void> _delete(Map<String, dynamic> u) async {
    if (u['id'] == 1) {
      toast(context, '不能删除首个管理员账号', error: true);
      return;
    }
    final ok = await confirmDialog(context,
        title: '删除用户', message: '确定删除用户「${u['username']}」？', confirmLabel: '删除', danger: true);
    if (!ok) return;
    final res = await guard(context, () => widget.api.delete('/api/users/${u['id']}'),
        loading: '正在删除…', failPrefix: '删除失败：');
    if (res != null && mounted) {
      toast(context, '已删除');
      _load();
    }
  }

  /// 每个用户一行：用户名 + 角色 + 媒体库列表。
  Widget _userRow(Map<String, dynamic> u) {
    final isAdmin = u['isAdmin'] == true;
    final ids = ((u['libraryIds'] as List?) ?? const []).map((e) => (e as num).toInt()).toList();
    final libs = ids.isEmpty
        ? '全部媒体库'
        : ids.map((i) => _libNames[i] ?? '#$i').join('、');
    return RowCard(
      child: InkWell(
        onTap: () => _edit(u),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          child: Row(
          children: [
            Icon(isAdmin ? Icons.shield_outlined : Icons.person_outline, size: 18, color: kMuted),
            const SizedBox(width: 8),
            Text(u['username']?.toString() ?? '',
                maxLines: 1, style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600)),
            const SizedBox(width: 8),
            Expanded(
              child: Text('${isAdmin ? '管理员' : '普通用户'} · $libs',
                  maxLines: 1, overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 12.5, color: kMuted)),
            ),
            PopupMenuButton<String>(
              icon: const Icon(Icons.more_vert, size: 20, color: kMuted),
              padding: EdgeInsets.zero,
              onSelected: (v) {
                if (v == 'edit') _edit(u);
                if (v == 'libs') _libraries(u);
                if (v == 'delete') _delete(u);
              },
                itemBuilder: (_) => const [
                  PopupMenuItem(value: 'edit', child: Text('编辑')),
                  PopupMenuItem(value: 'libs', child: Text('媒体库权限')),
                  PopupMenuItem(value: 'delete', child: Text('删除')),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return SettingsCard(
      title: '用户与账号',
      accent: kModPink,
      icon: Icons.manage_accounts_outlined,
      actions: [HeaderButton('+ 添加', onPressed: _add, primary: true)],
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_error.isNotEmpty) NoticeCard(_error, tone: 'error'),
          if (_loading)
            const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator()))
          else if (_users.isEmpty)
            const Padding(
              padding: EdgeInsets.symmetric(vertical: 6),
              child: Text('还没有用户', style: TextStyle(color: kMuted, fontSize: 13.5)),
            )
          else
            for (final u in _users) _userRow(u),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// 直播 TV
// ---------------------------------------------------------------------------
class _LiveTvPanel extends StatefulWidget {
  const _LiveTvPanel({required this.api});

  final ApiClient api;

  @override
  State<_LiveTvPanel> createState() => _LiveTvPanelState();
}

class _LiveTvPanelState extends State<_LiveTvPanel> {
  bool _loading = true;
  String _error = '';
  Map<String, dynamic> _data = {};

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
    try {
      final data = await widget.api.get('/api/livetv/m3u');
      if (!mounted) return;
      setState(() {
        _data = data is Map ? Map<String, dynamic>.from(data) : {};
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

  Future<void> _save(Map<String, dynamic> body, String okMsg) async {
    final res = await guard(
      context,
      () => widget.api.post('/api/livetv/m3u', body: body, timeout: const Duration(seconds: 60), bodyErrorIsFailure: true),
      loading: '正在保存…',
      failPrefix: '保存失败：',
    );
    if (res == null) return;
    if (res is Map && mounted) {
      final errors = (res['errors'] as List?) ?? const [];
      final warnings = (res['warnings'] as List?) ?? const [];
      if (errors.isNotEmpty) {
        toast(context, '$okMsg，但解析有错误：${errors.take(2).join('；')}', error: true);
      } else if (warnings.isNotEmpty) {
        toast(context, '$okMsg（${warnings.take(1).join('；')}）');
      } else {
        toast(context, okMsg);
      }
      _load();
    }
  }

  String get _subscribeUrl {
    final base = '${widget.api.server}/livetv.m3u';
    final u = (_data['subUser'] ?? '').toString();
    final p = (_data['subPass'] ?? '').toString();
    if (u.isEmpty && p.isEmpty) return base;
    final q = <String, String>{if (u.isNotEmpty) 'username': u, if (p.isNotEmpty) 'password': p};
    return '$base?${Uri(queryParameters: q).query}';
  }

  @override
  Widget build(BuildContext context) {
    return SettingsCard(
      title: '直播 TV',
      accent: kModCyan,
      icon: Icons.live_tv_outlined,
      actions: [
        Padding(
          padding: const EdgeInsets.only(right: 4),
          child: Text(
            _loading
                ? '读取中…'
                : '${_data['channels'] ?? 0} 频道 · ${_data['epgPrograms'] ?? 0} 节目',
            style: const TextStyle(fontSize: 12.5, color: kMuted),
          ),
        ),
      ],
      child: _loading
          ? const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator()))
          : _error.isNotEmpty
              ? Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    NoticeCard(_error, tone: 'error'),
                    const SizedBox(height: 8),
                    Align(alignment: Alignment.centerLeft, child: OutlinedButton(onPressed: _load, child: const Text('重试'))),
                  ],
                )
              : Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Panel(
                      color: kPanel2,
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                      child: Row(
                        children: [
                          const Text('订阅地址', style: TextStyle(fontSize: 13.5, color: kMuted)),
                          const SizedBox(width: 8),
                          Expanded(
                            child: SelectableText(_subscribeUrl,
                                maxLines: 2, style: const TextStyle(fontSize: 13.5)),
                          ),
                          IconButton(
                            tooltip: '复制订阅地址',
                            visualDensity: VisualDensity.compact,
                            onPressed: () => copyText(context, _subscribeUrl, label: '订阅地址已复制'),
                            icon: const Icon(Icons.copy, size: 16, color: kMuted),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 6),
                    RowCard(
                    child: TileBtn(
                      padding: const EdgeInsets.fromLTRB(10, 5, 4, 5),
                      title: 'M3U 直播源',
                      sub: (_data['url'] ?? '').toString().isEmpty ? '未配置' : _data['url'].toString().replaceAll('\n', ' '),
                      trailing: const Icon(Icons.edit_outlined, size: 18, color: kMuted),
                      onTap: () async {
                        final res = await showDialog<Map<String, String>>(
                          context: context,
                          builder: (_) => _MultiLineFormDialog(
                            title: 'M3U 直播源',
                            label: 'M3U 地址（多个源每行一个）',
                            initial: (_data['url'] ?? '').toString(),
                          ),
                        );
                        if (res != null) await _save({'field': 'm3u', 'url': res['value']}, '已保存并解析');
                      },
                    ),
                    ),
                    RowCard(
                    child: TileBtn(
                      padding: const EdgeInsets.fromLTRB(10, 5, 4, 5),
                      title: 'EPG 节目单',
                      sub: (_data['epgUrl'] ?? '').toString().isEmpty ? '未配置' : _data['epgUrl'].toString(),
                      trailing: const Icon(Icons.edit_outlined, size: 18, color: kMuted),
                      onTap: () async {
                        final res = await formDialog(context, title: 'EPG 节目单', fields: [
                          FormFieldSpec('epgUrl', 'EPG 地址', initial: (_data['epgUrl'] ?? '').toString(),
                              hint: 'https://example.com/epg.xml', keyboard: TextInputType.url),
                        ]);
                        if (res != null) await _save({'field': 'epg', 'epgUrl': res['epgUrl']}, '已保存并解析');
                      },
                    ),
                    ),
                    RowCard(
                    child: TileBtn(
                      padding: const EdgeInsets.fromLTRB(10, 5, 4, 5),
                      title: '订阅用户名 / 密码',
                      sub: '${(_data['subUser'] ?? '').toString().isEmpty ? '未设置' : _data['subUser']} / ${(_data['subPass'] ?? '').toString().isEmpty ? '未设置' : '********'}',
                      trailing: const Icon(Icons.edit_outlined, size: 18, color: kMuted),
                      onTap: () async {
                        final res = await formDialog(context, title: '订阅账号', fields: [
                          FormFieldSpec('subUser', '用户名', initial: (_data['subUser'] ?? '').toString()),
                          const FormFieldSpec('subPass', '密码', obscure: true),
                        ]);
                        if (res != null) {
                          await _save({'field': 'sub', 'subUser': res['subUser'], 'subPass': res['subPass']}, '已保存');
                        }
                      },
                    ),
                    ),
                    Align(
                      alignment: Alignment.centerLeft,
                      child: HeaderButton('重新读取', onPressed: _load),
                    ),
                  ],
                ),
    );
  }
}

// ---------------------------------------------------------------------------
// 播放历史
// ---------------------------------------------------------------------------
class _HistoryPanel extends StatefulWidget {
  const _HistoryPanel({required this.api});

  final ApiClient api;

  @override
  State<_HistoryPanel> createState() => _HistoryPanelState();
}

class _HistoryPanelState extends State<_HistoryPanel> {
  bool _loading = true;
  String _error = '';
  int _days = 7;
  Map<String, dynamic> _data = {};
  final Set<String> _openUsers = {};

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
    try {
      final data = await widget.api.get('/api/history', query: {'days': '$_days'});
      if (!mounted) return;
      setState(() {
        _data = data is Map ? Map<String, dynamic>.from(data) : {};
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

  /// 每个用户一个可展开行：标题=名字+次数+时长+最近时间，展开=该用户的播放记录。
  Widget _userHistory(Map<dynamic, dynamic> u, List<Map<dynamic, dynamic>> recent) {
    final name = (u['name'] ?? '').toString();
    final open = _openUsers.contains(name);
    final mine = recent.where((r) => (r['user'] ?? '').toString() == name).toList();
    return Container(
      margin: const EdgeInsets.only(bottom: 6),
      decoration: BoxDecoration(
        color: kPanel2,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: kBorder),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          InkWell(
            borderRadius: BorderRadius.circular(10),
            onTap: () => setState(() {
              if (!_openUsers.add(name)) _openUsers.remove(name);
            }),
            child: Padding(
              padding: const EdgeInsets.fromLTRB(10, 6, 6, 6),
              child: Row(
                children: [
                  const Icon(Icons.person_outline, size: 18, color: kMuted),
                  const SizedBox(width: 6),
                  Text(name, maxLines: 1, style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700)),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      '${u['plays'] ?? 0} 次 · ${u['minutes'] ?? 0} 分钟 · ${relTime(u['lastAt'])}',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12.5, color: kMuted),
                    ),
                  ),
                  Icon(open ? Icons.expand_less : Icons.expand_more, size: 20, color: kMuted),
                ],
              ),
            ),
          ),
          if (open)
            Padding(
              padding: const EdgeInsets.fromLTRB(10, 0, 10, 8),
              child: mine.isEmpty
                  ? const Text('暂无记录', style: TextStyle(fontSize: 12.5, color: kMuted))
                  : Column(
                      children: [
                        for (final r in mine) ...[
                          const Divider(height: 10),
                          Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text((r['item'] ?? '#${r['itemId']}').toString(),
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600)),
                                    const SizedBox(height: 2),
                                    Text(
                                      [
                                        '实看 ${r['minutes'] ?? 0} 分钟',
                                        '看到 ${r['positionMinutes'] ?? 0} 分',
                                        relTime(r['at']),
                                        if ([r['client'], r['device']].where((e) => e != null && e.toString().isNotEmpty).isNotEmpty)
                                          [r['client'], r['device']]
                                              .where((e) => e != null && e.toString().isNotEmpty)
                                              .join(' / '),
                                      ].join(' · '),
                                      maxLines: 2,
                                      overflow: TextOverflow.ellipsis,
                                      style: const TextStyle(fontSize: 12.5, color: kMuted),
                                    ),
                                  ],
                                ),
                              ),
                              if (r['completed'] == true)
                                const Padding(
                                  padding: EdgeInsets.only(left: 6),
                                  child: Chip2('已看完'),
                                ),
                            ],
                          ),
                        ],
                      ],
                    ),
            ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final users = ((_data['users'] as List?) ?? const []).whereType<Map>().toList();
    final recent = ((_data['recent'] as List?) ?? const []).whereType<Map>().toList();
    final total = _data['total'] is Map ? _data['total'] as Map : const {};
    return SettingsCard(
      title: '播放历史',
      accent: kModAmber,
      icon: Icons.history,
      actions: [
        HeaderButton('刷新', onPressed: _load),
      ],
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              for (final d in [1, 7, 30])
                Padding(
                  padding: const EdgeInsets.only(right: 6),
                  child: Chip2('近 $d 天', selected: _days == d, onTap: () {
                    setState(() => _days = d);
                    _load();
                  }),
                ),
              const Spacer(),
              Text('${total['plays'] ?? 0} 次 · ${total['minutes'] ?? 0} 分钟',
                  style: const TextStyle(fontSize: 12.5, color: kMuted)),
            ],
          ),
          if (_error.isNotEmpty) NoticeCard(_error, tone: 'error'),
          if (_loading)
            const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator()))
          else if (users.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Text('近 $_days 天没有播放记录',
                  textAlign: TextAlign.center, style: const TextStyle(color: kMuted, fontSize: 13.5)),
            )
          else
            for (final u in users) _userHistory(u, recent),
        ],
      ),
    );
  }
}


/// 多行输入弹窗（直播 M3U 多源）。
class _MultiLineFormDialog extends StatefulWidget {
  const _MultiLineFormDialog({required this.title, required this.label, required this.initial});

  final String title;
  final String label;
  final String initial;

  @override
  State<_MultiLineFormDialog> createState() => _MultiLineFormDialogState();
}

class _MultiLineFormDialogState extends State<_MultiLineFormDialog> {
  late final TextEditingController _ctrl = TextEditingController(text: widget.initial);

  @override
  void dispose() {
    _ctrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      title: Text(widget.title, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
      content: SizedBox(
        width: 420,
        child: TextField(
          controller: _ctrl,
          maxLines: 4,
          autocorrect: false,
          decoration: InputDecoration(labelText: widget.label, hintText: 'https://.../list.m3u'),
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('取消')),
        FilledButton(
          onPressed: () => Navigator.of(context).pop({'value': _ctrl.text.trim()}),
          child: const Text('保存'),
        ),
      ],
    );
  }
}
