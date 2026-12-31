import 'package:flutter/material.dart';
import '../api.dart';
import '../main.dart' show kAccent, kDanger, kMuted, kPanel, kPanel2;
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
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      title: Text(widget.title, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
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
                  child: Text(widget.note, style: const TextStyle(fontSize: 12, color: kMuted)),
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
      appBar: AppBar(
        title: const Text('设置'),
        actions: [
          IconButton(tooltip: '退出登录', onPressed: () => _logout(context), icon: const Icon(Icons.logout)),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 28),
        children: [
          Panel(
            child: Row(
              children: [
                const CircleAvatar(
                  radius: 20,
                  backgroundColor: kPanel2,
                  child: Icon(Icons.admin_panel_settings_outlined, color: kAccent, size: 22),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(username.isEmpty ? '管理员' : username,
                          style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700)),
                      const SizedBox(height: 2),
                      Text(server, maxLines: 1, overflow: TextOverflow.ellipsis,
                          style: const TextStyle(fontSize: 12, color: kMuted)),
                    ],
                  ),
                ),
                OutlinedButton(onPressed: () => _logout(context), child: const Text('退出')),
              ],
            ),
          ),
          const SizedBox(height: 10),
          _acc(context, '系统诊断', Icons.monitor_heart_outlined, _DebugPanel(api: api)),
          _acc(context, '媒体库', Icons.video_library_outlined, _LibrariesPanel(api: api)),
          _acc(context, '图片生成', Icons.image_outlined, _ImagesPanel(api: api)),
          _acc(context, '用户', Icons.manage_accounts_outlined, _UsersPanel(api: api, me: username, onSessionLost: onSessionLost)),
          _acc(context, '直播 TV', Icons.live_tv_outlined, _LiveTvPanel(api: api)),
          _acc(context, '播放历史', Icons.history, _HistoryPanel(api: api)),
          _acc(context, '网盘驱动', Icons.cloud_outlined, DrivesPanel(api: api)),
          _acc(context, '同步', Icons.sync, SyncPanel(api: api)),
        ],
      ),
    );
  }

  Widget _acc(BuildContext context, String title, IconData icon, Widget child) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Card(
        child: Theme(
          data: Theme.of(context).copyWith(dividerColor: Colors.transparent),
          child: ExpansionTile(
            tilePadding: const EdgeInsets.symmetric(horizontal: 12),
            childrenPadding: const EdgeInsets.fromLTRB(12, 0, 12, 12),
            iconColor: kAccent,
            collapsedIconColor: kMuted,
            leading: Icon(icon, size: 20, color: kMuted),
            title: Text(title, style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w700)),
            children: [child],
          ),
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
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Text(
                summary is Map
                    ? (summary['text'] ?? (summary['healthy'] == true ? '系统健康' : '发现问题')).toString()
                    : '检查服务端配置、D1、GitHub Actions 等。',
                style: const TextStyle(fontSize: 12, color: kMuted),
              ),
            ),
            FilledButton.tonalIcon(
              onPressed: _loading ? null : _load,
              icon: const Icon(Icons.play_arrow, size: 16),
              label: Text(_loading ? '诊断中…' : '运行诊断'),
              style: FilledButton.styleFrom(visualDensity: VisualDensity.compact),
            ),
          ],
        ),
        if (_error.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 8), child: NoticeCard(_error, tone: 'error')),
        if (d != null) ...[
          const SizedBox(height: 10),
          for (final c in checks)
            Padding(
              padding: const EdgeInsets.only(bottom: 6),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Icon(c['ok'] == true ? Icons.check_circle : Icons.error,
                      size: 16, color: c['ok'] == true ? const Color(0xFF4ADE80) : kDanger),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(c['name']?.toString() ?? '', style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
                        if ((c['detail'] ?? '').toString().isNotEmpty)
                          Text(c['detail'].toString(), style: const TextStyle(fontSize: 11, color: kMuted)),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          if (d1.isNotEmpty) ...[
            const SizedBox(height: 6),
            Panel(
              color: kPanel2,
              child: Wrap(
                spacing: 10,
                runSpacing: 6,
                children: [
                  for (final e in d1.entries)
                    Text('${_d1Label(e.key.toString())} ${e.value}', style: const TextStyle(fontSize: 12, color: Color(0xFFCBD5E1))),
                ],
              ),
            ),
          ],
          const SizedBox(height: 6),
          Text('生成时间：${fmtTime(d['generatedAt'])}', style: const TextStyle(fontSize: 11, color: kMuted)),
        ],
      ],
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
    final name = await showDialog<Map<String, String>>(
      context: context,
      builder: (_) => _LibraryDialog(lib: lib),
    );
    if (name == null) return;
    final body = {
      'name': name['name'],
      'type': name['type'],
      'repoPaths': (name['repoPaths'] ?? '').toString().isEmpty
          ? <String>[]
          : name['repoPaths']!.split('\n').map((e) => e.trim()).where((e) => e.isNotEmpty).toList(),
      'driver': name['driver'],
      'account': name['account'],
      'root': name['root'] ?? '',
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

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            const Expanded(child: Text('扫描/同步任务在 GitHub Actions 执行。', style: TextStyle(fontSize: 12, color: kMuted))),
            IconButton(tooltip: '刷新', onPressed: _load, icon: const Icon(Icons.refresh, size: 20)),
            FilledButton.tonalIcon(
              onPressed: () => _edit(),
              icon: const Icon(Icons.add, size: 16),
              label: const Text('添加'),
              style: FilledButton.styleFrom(visualDensity: VisualDensity.compact),
            ),
          ],
        ),
        const SizedBox(height: 6),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            OutlinedButton(
              onPressed: () => triggerAction(context, widget.api, 'sync-incremental', okMessage: '已触发增量同步'),
              child: const Text('增量同步'),
            ),
            OutlinedButton(
              onPressed: () => triggerAction(context, widget.api, 'scan-incremental', okMessage: '已触发增量扫描'),
              child: const Text('增量扫描'),
            ),
            OutlinedButton(
              onPressed: () => triggerAction(context, widget.api, 'scan-full',
                  confirmTitle: '全量扫描', confirmMessage: '重新扫描所有媒体库？可能耗时较长。', okMessage: '已触发全量扫描'),
              child: const Text('全量扫描'),
            ),
          ],
        ),
        const SizedBox(height: 8),
        if (_error.isNotEmpty) NoticeCard(_error, tone: 'error'),
        if (_loading)
          const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator()))
        else if (_libs.isEmpty)
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 12),
            child: Text('还没有媒体库', textAlign: TextAlign.center, style: TextStyle(color: kMuted, fontSize: 12)),
          )
        else
          for (final lib in _libs)
            TileBtn(
              leading: const Icon(Icons.video_library_outlined, size: 20, color: kMuted),
              title: lib['name']?.toString() ?? '',
              sub: [
                switch (lib['type']) { 'tvshows' => '剧集', 'movies' => '电影', _ => '${lib['type']}' },
                '${lib['itemCount'] ?? 0} 条',
                if ((lib['root'] ?? '').toString().isNotEmpty) '${lib['driver'] ?? ''}/${lib['root']}',
              ].join(' · '),
              trailing: PopupMenuButton<String>(
                icon: const Icon(Icons.more_vert, size: 20, color: kMuted),
                onSelected: (v) async {
                  if (v == 'edit') _edit(lib);
                  if (v == 'delete') _delete(lib);
                  if (v == 'scan') {
                    triggerAction(context, widget.api, 'scan-incremental', okMessage: '已触发增量扫描');
                  }
                  if (v == 'full') {
                    triggerAction(context, widget.api, 'scan-full', confirmTitle: '全量扫描',
                        confirmMessage: '重新扫描所有媒体库？可能耗时较长。', okMessage: '已触发全量扫描');
                  }
                },
                itemBuilder: (_) => const [
                  PopupMenuItem(value: 'scan', child: Text('增量扫描')),
                  PopupMenuItem(value: 'full', child: Text('全量扫描')),
                  PopupMenuItem(value: 'edit', child: Text('编辑')),
                  PopupMenuItem(value: 'delete', child: Text('删除')),
                ],
              ),
            ),
      ],
    );
  }
}

class _LibraryDialog extends StatefulWidget {
  const _LibraryDialog({this.lib});

  final Map<String, dynamic>? lib;

  @override
  State<_LibraryDialog> createState() => _LibraryDialogState();
}

class _LibraryDialogState extends State<_LibraryDialog> {
  late final TextEditingController _name;
  late final TextEditingController _repoPaths;
  late final TextEditingController _account;
  late final TextEditingController _root;
  late String _type;
  late String _driver;

  @override
  void initState() {
    super.initState();
    final l = widget.lib ?? const <String, dynamic>{};
    _name = TextEditingController(text: (l['name'] ?? '').toString());
    _type = (l['type'] ?? 'movies').toString();
    _driver = (l['driver'] ?? '').toString();
    if (_driver == 'onedrive') _driver = 'onedrive';
    if (_driver == '139') _driver = '139';
    if (_driver == 'openlist') _driver = 'openlist';
    final paths = (l['repoPaths'] as List?)?.map((e) => e.toString()).toList() ??
        ((l['repoFullPath'] ?? '').toString().isNotEmpty ? [l['repoFullPath'].toString()] : <String>[]);
    _repoPaths = TextEditingController(text: paths.join('\n'));
    _account = TextEditingController(text: (l['account'] ?? '').toString());
    _root = TextEditingController(text: (l['root'] ?? '').toString());
  }

  @override
  void dispose() {
    _name.dispose();
    _repoPaths.dispose();
    _account.dispose();
    _root.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      title: Text(widget.lib == null ? '添加媒体库' : '编辑媒体库',
          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
      content: SizedBox(
        width: 420,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              TextField(controller: _name, decoration: const InputDecoration(labelText: '名称')),
              const SizedBox(height: 10),
              DropdownButtonFormField<String>(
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
                initialValue: _driver,
                decoration: const InputDecoration(labelText: '驱动'),
                items: const [
                  DropdownMenuItem(value: '', child: Text('不使用网盘（仓库目录）')),
                  DropdownMenuItem(value: 'onedrive', child: Text('OneDrive')),
                  DropdownMenuItem(value: '139', child: Text('移动云盘 139')),
                  DropdownMenuItem(value: 'openlist', child: Text('OpenList')),
                ],
                onChanged: (v) => setState(() => _driver = v ?? ''),
              ),
              const SizedBox(height: 10),
              TextField(controller: _account, decoration: const InputDecoration(labelText: '账号')),
              const SizedBox(height: 10),
              TextField(controller: _root, decoration: const InputDecoration(labelText: '根目录', hintText: '如 strm 或 /media')),
              const SizedBox(height: 10),
              TextField(
                controller: _repoPaths,
                maxLines: 3,
                decoration: const InputDecoration(labelText: '仓库路径（每行一个）', hintText: '如 strm/movies'),
              ),
              const SizedBox(height: 8),
              const Text('修改仓库路径/驱动会清空已有条目，需要重新扫描。',
                  style: TextStyle(fontSize: 12, color: kMuted)),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('取消')),
        FilledButton(
          onPressed: () => Navigator.of(context).pop({
            'name': _name.text.trim(),
            'type': _type,
            'driver': _driver,
            'account': _account.text.trim(),
            'root': _root.text.trim(),
            'repoPaths': _repoPaths.text.trim(),
          }),
          child: const Text('保存'),
        ),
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
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const Text('触发 GitHub Actions 补齐缺失的封面/缩略图。', style: TextStyle(fontSize: 12, color: kMuted)),
        const SizedBox(height: 8),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: [
            OutlinedButton(
              onPressed: () => triggerAction(context, api, 'covers', okMessage: '已触发封面生成'),
              child: const Text('生成封面/缩略图'),
            ),
            OutlinedButton(
              onPressed: () => triggerAction(context, api, 'thumbs', okMessage: '已触发生成缩略图'),
              child: const Text('仅缩略图'),
            ),
          ],
        ),
      ],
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
      final map = data is Map ? data : const {};
      if (!mounted) return;
      setState(() {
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
    final liveTv = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setS) {
          var value = u['enableLiveTv'] == true;
          return AlertDialog(
            backgroundColor: kPanel,
            title: const Text('直播权限', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
            content: SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('允许使用直播 TV', style: TextStyle(fontSize: 13)),
              value: value,
              onChanged: (v) {
                setS(() => value = v);
              },
            ),
            actions: [
              TextButton(onPressed: () => Navigator.of(ctx).pop(true), child: const Text('取消')),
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
            backgroundColor: kPanel,
            title: Text('媒体库权限 · ${u['username']}', style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
            content: SizedBox(
              width: 360,
              child: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text('不勾选任何库 = 可以访问全部媒体库。', style: TextStyle(fontSize: 12, color: kMuted)),
                    const SizedBox(height: 8),
                    for (final l in libs)
                      CheckboxListTile(
                        contentPadding: EdgeInsets.zero,
                        dense: true,
                        title: Text(l['name']?.toString() ?? '', style: const TextStyle(fontSize: 13)),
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

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            const Expanded(child: Text('管理可登录管理端/客户端的用户账号。', style: TextStyle(fontSize: 12, color: kMuted))),
            IconButton(tooltip: '刷新', onPressed: _load, icon: const Icon(Icons.refresh, size: 20)),
            FilledButton.tonalIcon(
              onPressed: _add,
              icon: const Icon(Icons.person_add_alt, size: 16),
              label: const Text('添加'),
              style: FilledButton.styleFrom(visualDensity: VisualDensity.compact),
            ),
          ],
        ),
        const SizedBox(height: 4),
        if (_error.isNotEmpty) NoticeCard(_error, tone: 'error'),
        if (_loading)
          const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator()))
        else
          for (final u in _users)
            TileBtn(
              leading: Icon(u['isAdmin'] == true ? Icons.shield_outlined : Icons.person_outline, size: 20, color: kMuted),
              title: u['username']?.toString() ?? '',
              sub: u['isAdmin'] == true
                  ? '管理员'
                  : ((u['libraryIds'] as List?)?.isNotEmpty == true
                      ? '${(u['libraryIds'] as List).length} 个媒体库'
                      : '全部媒体库'),
              trailing: PopupMenuButton<String>(
                icon: const Icon(Icons.more_vert, size: 20, color: kMuted),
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
            ),
      ],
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
    if (_loading) {
      return const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator()));
    }
    if (_error.isNotEmpty) {
      return Column(children: [
        NoticeCard(_error, tone: 'error'),
        const SizedBox(height: 8),
        OutlinedButton(onPressed: _load, child: const Text('重试')),
      ]);
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Panel(
          color: kPanel2,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text('订阅地址', style: TextStyle(fontSize: 12, color: kMuted)),
              const SizedBox(height: 4),
              SelectableText(_subscribeUrl, style: const TextStyle(fontSize: 12)),
              const SizedBox(height: 8),
              Row(
                children: [
                  OutlinedButton.icon(
                    onPressed: () => copyText(context, _subscribeUrl, label: '订阅地址已复制'),
                    icon: const Icon(Icons.copy, size: 15),
                    label: const Text('复制地址'),
                  ),
                  const Spacer(),
                  Text('${_data['channels'] ?? 0} 频道 · ${_data['epgPrograms'] ?? 0} 节目',
                      style: const TextStyle(fontSize: 12, color: kMuted)),
                ],
              ),
            ],
          ),
        ),
        const SizedBox(height: 8),
        TileBtn(
          title: 'M3U 直播源地址',
          sub: (_data['url'] ?? '').toString().isEmpty ? '未配置' : _data['url'].toString(),
          trailing: const Icon(Icons.edit_outlined, size: 18, color: kMuted),
          onTap: () async {
            final res = await formDialog(context, title: 'M3U 直播源', fields: [
              FormFieldSpec('url', 'M3U 地址', initial: (_data['url'] ?? '').toString(),
                  hint: 'https://example.com/playlist.m3u', keyboard: TextInputType.url),
            ]);
            if (res != null) await _save({'field': 'm3u', 'url': res['url']}, '已保存并解析');
          },
        ),
        TileBtn(
          title: 'EPG 节目单地址',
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
        TileBtn(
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
        Align(
          alignment: Alignment.centerLeft,
          child: TextButton.icon(
            onPressed: _load,
            icon: const Icon(Icons.refresh, size: 18),
            label: const Text('重新读取'),
          ),
        ),
      ],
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

  @override
  Widget build(BuildContext context) {
    final users = ((_data['users'] as List?) ?? const []).whereType<Map>().toList();
    final recent = ((_data['recent'] as List?) ?? const []).whereType<Map>().toList();
    final total = _data['total'] is Map ? _data['total'] as Map : const {};
    return Column(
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
            IconButton(tooltip: '刷新', onPressed: _load, icon: const Icon(Icons.refresh, size: 20)),
          ],
        ),
        if (_error.isNotEmpty) NoticeCard(_error, tone: 'error'),
        if (_loading)
          const Padding(padding: EdgeInsets.all(16), child: Center(child: CircularProgressIndicator()))
        else ...[
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 6),
            child: Text('总计 ${total['plays'] ?? 0} 次播放 · ${total['minutes'] ?? 0} 分钟',
                style: const TextStyle(fontSize: 12, color: kMuted)),
          ),
          for (final u in users)
            TileBtn(
              leading: const Icon(Icons.person_outline, size: 18, color: kMuted),
              title: u['name']?.toString() ?? '',
              sub: '${u['plays'] ?? 0} 次 · ${u['minutes'] ?? 0} 分钟 · 最近 ${fmtTime(u['lastAt'])}',
            ),
          if (users.isNotEmpty) const Divider(height: 20),
          if (recent.isEmpty)
            const Padding(
              padding: EdgeInsets.all(12),
              child: Text('这段时间没有播放记录', textAlign: TextAlign.center, style: TextStyle(color: kMuted, fontSize: 12)),
            )
          else
            for (final r in recent)
              TileBtn(
                leading: const Icon(Icons.play_circle_outline, size: 18, color: kMuted),
                title: (r['item'] is Map ? (r['item'] as Map)['title'] : r['item'])?.toString() ?? '未知条目',
                sub: [
                  if ((r['user'] ?? '').toString().isNotEmpty) r['user'].toString(),
                  if ((r['positionMinutes'] ?? 0).toString() != '0') '看到 ${r['positionMinutes']} 分钟',
                  '${r['minutes'] ?? 0} 分钟',
                  fmtTime(r['at']),
                  if ((r['client'] ?? '').toString().isNotEmpty) r['client'].toString(),
                ].join(' · '),
              ),
        ],
      ],
    );
  }
}
