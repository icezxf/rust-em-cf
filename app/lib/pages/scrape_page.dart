import 'dart:async';

import 'package:flutter/material.dart';

import '../api.dart';
import '../main.dart';
import '../ui.dart';

const _kinds = [
  ('movie', '电影'),
  ('tv', '剧集'),
  ('av', '日系 AV'),
  ('west', '欧美'),
];

String _kindLabel(String? k) =>
    _kinds.firstWhere((e) => e.$1 == k, orElse: () => ('', k ?? '')).$2;

const _groups = [
  ('video', '影视（电影 / 剧集）', Icons.movie_outlined),
  ('av', '日系 AV', Icons.person_outline),
  ('west', '欧美', Icons.public),
];

const _drivers = [('115', '115'), ('139', '移动云盘 139'), ('openlist', 'OpenList')];

const _statusLabels = {
  'all': '全部',
  'pending': '待处理',
  'no_match': '无匹配',
  'scraped': '已刮削',
  'incomplete': '缺件',
  'moved': '已整理',
  'failed': '失败',
};

class _SourceSpec {
  const _SourceSpec(this.label, this.fields, {this.toggle = false, this.defaultOn = false, this.note = ''});
  final String label;
  final List<(String, String, String, bool)> fields; // key,label,hint,hidden
  final bool toggle;
  final bool defaultOn;
  final String note;
}

const _sourceSpecs = <String, _SourceSpec>{
  'tmdb': _SourceSpec('TMDB', [('key', 'API Key', 'TMDB API Key', false)]),
  'javstash': _SourceSpec('JavStash', [('key', 'API Key', 'JavStash / stash-box API Key', false)]),
  'javdb': _SourceSpec('JavDB', [('cookie', 'Cookie（可选）', '不填也会尝试；被 Cloudflare 拦时再填', false)],
      toggle: true, defaultOn: true),
  'jav8': _SourceSpec('Jav8', [], toggle: true, defaultOn: true, note: '固定地址 jav8.me，无需配置'),
  'hbook': _SourceSpec('hbook', [], toggle: true, defaultOn: true, note: 'hbook.tv 中文标题/简介兜底（人工翻译）'),
  'jav50': _SourceSpec('jav50', [], toggle: true, defaultOn: true, note: 'jav50.com 中文标题 + 中文字幕直链（无需验证码）'),
  'metatube': _SourceSpec('MetaTube', [('server', '服务器地址', 'https://metatube.example.com', false)],
      toggle: true, defaultOn: false),
  'stashdb': _SourceSpec('StashDB', [
    ('key', 'API Key', 'stash-box API Key', false),
    ('endpoint', '服务地址', 'https://stashdb.org/graphql', true),
  ]),
  'tpdb': _SourceSpec('TPDB', [
    ('key', 'API Key', 'TPDB API Key', false),
    ('endpoint', '服务地址', '', true),
  ]),
  'translate': _SourceSpec('DeepL 翻译', [
    ('key', 'DeepL API Key', 'DeepL-Auth-Key（:fx 结尾为免费版）', false),
    ('target', '目标语言', 'zh（默认简体中文）', false),
  ], toggle: true, defaultOn: false, note: '开启后把标题/简介/标签批量翻成中文；默认关闭'),
};

class ScrapePage extends StatefulWidget {
  const ScrapePage({super.key, required this.api});

  final ApiClient api;

  @override
  State<ScrapePage> createState() => _ScrapePageState();
}

class _ScrapePageState extends State<ScrapePage> {
  bool _loading = true;
  String _error = '';
  List<Map<String, dynamic>> _paths = [];
  Map<String, dynamic> _sources = {};
  Map<String, dynamic> _net = {};
  Map<String, dynamic> _defaults = {};
  Map<String, dynamic> _gh = {};
  int _limit = 20;

  String _status = 'all';
  String _q = '';
  Timer? _qDebounce;
  List<Map<String, dynamic>> _records = [];
  List<Map<String, dynamic>> _counts = [];
  String _recordsNote = '';
  bool _recordsLoading = false;
  String _state = '';

  ApiClient get api => widget.api;

  @override
  void initState() {
    super.initState();
    _loadConfig();
    _loadRecords();
  }

  @override
  void dispose() {
    _qDebounce?.cancel();
    super.dispose();
  }

  Future<void> _loadConfig() async {
    setState(() {
      _loading = true;
      _error = '';
    });
    try {
      final data = await api.get('/api/scrape/config');
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      if (!mounted) return;
      setState(() {
        _paths = ((map['paths'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
        _sources = (map['sources'] is Map) ? Map<String, dynamic>.from(map['sources'] as Map) : {};
        _net = (map['net'] is Map) ? Map<String, dynamic>.from(map['net'] as Map) : {};
        _defaults = (map['defaults'] is Map) ? Map<String, dynamic>.from(map['defaults'] as Map) : {};
        _gh = (map['gh'] is Map) ? Map<String, dynamic>.from(map['gh'] as Map) : {};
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

  Future<bool> _saveConfig({List<Map<String, dynamic>>? paths}) async {
    final target = paths ?? _paths;
    final res = await guard(
      context,
      () => api.post('/api/scrape/config', body: {
        'patch': {'paths': target}
      }),
      loading: '正在保存配置…',
      failPrefix: '保存失败：',
    );
    return res != null;
  }

  Future<void> _loadRecords() async {
    setState(() => _recordsLoading = true);
    try {
      final data = await api.get('/api/scrape/records', query: {
        'status': _status,
        'q': _q,
        'limit': '50',
      });
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      if (!mounted) return;
      setState(() {
        _records = ((map['records'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
        _counts = ((map['counts'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
        _recordsNote = (map['note'] ?? '').toString();
        _recordsLoading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _recordsLoading = false;
        _recordsNote = '读取失败：$e';
        _records = [];
      });
    }
  }

  int _limitValue() => _limit == 0 ? 100000 : _limit;

  Future<void> _runPath(Map<String, dynamic> p) async {
    final name = (p['name'] ?? p['source'] ?? '').toString();
    final ok = await confirmDialog(
      context,
      title: '开始刮削',
      message: '将先保存路径配置，然后刮削路径「$name」。本次每条路径最多处理 ${_limit == 0 ? '不限' : '$_limit 条'}。',
      confirmLabel: '开始',
    );
    if (!ok) return;
    if (!await _saveConfig()) return;
    final started = await guard(
      context,
      () => api.post('/api/scrape/trigger', body: {
        'kind': p['kind'] ?? 'movie',
        'pathIds': [p['id']],
        'dryRun': false,
        'limit': _limitValue(),
      }, bodyErrorIsFailure: true),
      loading: '正在开始刮削…',
      failPrefix: '触发失败：',
    );
    if (started != null && mounted) {
      setState(() => _state = '已触发刮削：$name');
      toast(context, '已触发刮削');
      _loadRecords();
    }
  }

  Future<void> _runAll() async {
    final ok = await confirmDialog(
      context,
      title: '开始刮削',
      message: '将先保存路径配置，然后按当前配置刮削全部已启用路径。本次每条路径最多处理 ${_limit == 0 ? '不限' : '$_limit 条'}。',
      confirmLabel: '开始',
    );
    if (!ok) return;
    if (!await _saveConfig()) return;
    final started = await guard(
      context,
      () => api.post('/api/scrape/trigger', body: {
        'kind': 'all',
        'dryRun': false,
        'limit': _limitValue(),
      }, bodyErrorIsFailure: true),
      loading: '正在开始刮削…',
      failPrefix: '触发失败：',
    );
    if (started != null && mounted) {
      setState(() => _state = '已触发全部刮削');
      toast(context, '已触发全部刮削');
      _loadRecords();
    }
  }

  String _groupOf(String kind) {
    if (kind == 'av') return 'av';
    if (kind == 'west') return 'west';
    return 'video';
  }

  Future<void> _editPath(Map<String, dynamic>? path, String group) async {
    final defaultKind = switch (group) { 'av' => 'av', 'west' => 'west', _ => 'movie' };
    final draft = path != null
        ? Map<String, dynamic>.from(path)
        : <String, dynamic>{
            'id': 'p${DateTime.now().millisecondsSinceEpoch}',
            'kind': defaultKind,
            'driver': '115',
            'name': '',
            'account': '',
            'source': '',
            'dest': '',
            'enabled': true,
            'generateStrm': true,
            'organizeMethod': 'move',
            'minSizeMb': 0,
            'stillsMax': group == 'video' ? 0 : 20,
          };
    final result = await showDialog<Map<String, dynamic>>(
      context: context,
      builder: (_) => _PathEditorDialog(api: api, path: draft, group: group),
    );
    if (result == null) return;
    final next = List<Map<String, dynamic>>.from(_paths);
    final idx = next.indexWhere((e) => e['id'] == result['id']);
    if (idx >= 0) {
      next[idx] = result;
    } else {
      next.add(result);
    }
    setState(() => _paths = next);
    if (await _saveConfig()) {
      if (mounted) toast(context, '路径已保存');
    }
  }

  Future<void> _deletePath(Map<String, dynamic> p) async {
    final ok = await confirmDialog(
      context,
      title: '删除路径',
      message: '删除路径「${p['name'] ?? p['source']}」？保存后生效。',
      confirmLabel: '删除',
      danger: true,
    );
    if (!ok) return;
    final next = _paths.where((e) => e['id'] != p['id']).toList();
    setState(() => _paths = next);
    if (await _saveConfig()) {
      if (mounted) toast(context, '已删除路径');
    } else {
      await _loadConfig();
    }
  }

  Future<void> _togglePath(Map<String, dynamic> p, bool enabled) async {
    final next = List<Map<String, dynamic>>.from(_paths);
    final idx = next.indexWhere((e) => e['id'] == p['id']);
    if (idx < 0) return;
    next[idx] = {...next[idx], 'enabled': enabled};
    setState(() => _paths = next);
    await _saveConfig();
  }

  Future<void> _editSources() async {
    final result = await showDialog<Map<String, dynamic>>(
      context: context,
      builder: (_) => _SourcesDialog(sources: _sources),
    );
    if (result == null) return;
    final ok = await guard(
      context,
      () => api.post('/api/scrape/config', body: {
        'patch': {'sources': result}
      }),
      loading: '正在保存数据源配置…',
      failPrefix: '保存失败：',
    );
    if (ok != null) {
      if (mounted) toast(context, '数据源配置已保存');
      _loadConfig();
    }
  }

  Future<void> _editRunOptions() async {
    final result = await showDialog<Map<String, dynamic>>(
      context: context,
      builder: (_) => _RunOptionsDialog(net: _net, defaults: _defaults),
    );
    if (result == null) return;
    final ok = await guard(
      context,
      () => api.post('/api/scrape/config', body: {'patch': result}),
      loading: '正在保存运行设置…',
      failPrefix: '保存失败：',
    );
    if (ok != null) {
      if (mounted) toast(context, '运行设置已保存');
      _loadConfig();
    }
  }

  Future<void> _editRecord(Map<String, dynamic> r) async {
    final result = await showDialog<Map<String, dynamic>>(
      context: context,
      builder: (_) => _RecordDialog(record: r),
    );
    if (result == null) return;
    final res = await guard(
      context,
      () => api.post('/api/scrape/records/update', body: {
        'id': r['id'],
        'title': result['title'],
        'year': result['year'],
        'kind': result['kind'],
        'status': 'pending',
      }),
      loading: '正在保存…',
      failPrefix: '保存失败：',
    );
    if (res != null && mounted) {
      toast(context, '已保存，下次运行生效');
      _loadRecords();
    }
  }

  Widget _miniButton(String label, VoidCallback? onTap, {bool primary = false, bool danger = false}) {
    final color = danger ? kDanger : (primary ? kAccent : kInk2);
    return TextButton(
      onPressed: onTap,
      style: TextButton.styleFrom(
        foregroundColor: color,
        disabledForegroundColor: kMuted,
        backgroundColor: primary ? kAccent.withValues(alpha: 0.14) : null,
        minimumSize: const Size(0, 36),
        padding: const EdgeInsets.symmetric(horizontal: 12),
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
        visualDensity: VisualDensity.compact,
        textStyle: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
      ),
      child: Text(label),
    );
  }

  Widget _pathCard(Map<String, dynamic> p) {
    final enabled = p['enabled'] != false;
    final driverLabel = _drivers.firstWhere((d) => d.$1 == p['driver'], orElse: () => ('', p['driver']?.toString() ?? '')).$2;
    final name = (p['name'] ?? '').toString().isNotEmpty ? p['name'].toString() : '(未命名路径)';
    final account = (p['account'] ?? '').toString();
    final source = (p['source'] ?? '').toString();
    final dest = (p['dest'] ?? '').toString();
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Panel(
        padding: const EdgeInsets.fromLTRB(10, 6, 4, 2),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Container(
                  width: 6,
                  height: 6,
                  margin: const EdgeInsets.only(right: 7),
                  decoration: BoxDecoration(
                    color: enabled ? kAccent : kMuted,
                    shape: BoxShape.circle,
                  ),
                ),
                Expanded(
                  child: Text(name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700, color: enabled ? kInk : kMuted)),
                ),
                const SizedBox(width: 6),
                Flexible(
                  child: Text(
                    '${_kindLabel(p['kind']?.toString())} · $driverLabel${account.isNotEmpty ? ' / $account' : ''}${enabled ? '' : ' · 已停用'}',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 12.5, color: kMuted),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 2),
            Text('${source.isEmpty ? '(未填来源)' : source}${dest.isNotEmpty ? ' → $dest' : ''}',
                maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 12.5, color: kMuted)),
            Row(
              children: [
                _miniButton('开始', enabled ? () => _runPath(p) : null, primary: true),
                _miniButton('编辑', () => _editPath(p, _groupOf(p['kind']?.toString() ?? 'movie'))),
                _miniButton(enabled ? '停用' : '启用', () => _togglePath(p, !enabled)),
                const Spacer(),
                _miniButton('删除', () => _deletePath(p), danger: true),
              ],
            ),
          ],
        ),
      ),
    );
  }

  int _countOf(String status) {
    if (status == 'all') {
      return _counts.fold<int>(0, (s, c) => s + ((c['n'] as num?)?.toInt() ?? 0));
    }
    for (final c in _counts) {
      if (c['status'] == status) return (c['n'] as num?)?.toInt() ?? 0;
    }
    return 0;
  }

  /// 记录状态小胶囊：不同状态用不同语义色，不只靠文字。
  Widget _statusPill(String status) {
    final label = _statusLabels[status] ?? status;
    final color = switch (status) {
      'failed' || 'no_match' => kDanger,
      'pending' || 'incomplete' => kWarn,
      'scraped' || 'moved' => kOk,
      _ => kMuted,
    };
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.12),
        borderRadius: BorderRadius.circular(999),
        border: Border.all(color: color.withValues(alpha: 0.4)),
      ),
      child: Text(label,
          style: TextStyle(fontSize: 12, height: 1.2, fontWeight: FontWeight.w600, color: color)),
    );
  }

  Widget _recordCard(Map<String, dynamic> r) {
    final status = (r['status'] ?? '').toString();
    final meta = [
      if ((r['code'] ?? '').toString().isNotEmpty) r['code'].toString(),
      if ((r['year'] ?? '').toString().isNotEmpty) r['year'].toString(),
      if ((r['folder_preview'] ?? '').toString().isNotEmpty) '→ ${r['folder_preview']}',
    ].join(' · ');
    return Padding(
      padding: const EdgeInsets.only(bottom: 6),
      child: Panel(
        padding: const EdgeInsets.fromLTRB(10, 4, 4, 4),
        child: Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          (r['title'] ?? r['src_name'] ?? r['code'] ?? '').toString(),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600),
                        ),
                      ),
                      const SizedBox(width: 6),
                      _statusPill(status),
                    ],
                  ),
                  if (meta.isNotEmpty)
                    Text(meta, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 12.5, color: kMuted)),
                  if ((r['missing'] ?? '').toString().isNotEmpty)
                    Text('缺：${r['missing']}', maxLines: 1, overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 12.5, color: kWarn)),
                  if ((r['message'] ?? '').toString().isNotEmpty)
                    Text(r['message'].toString(),
                        maxLines: 1, overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 12.5, color: kMuted)),
                ],
              ),
            ),
            _miniButton('修正', () => _editRecord(r)),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.transparent,
      body: SafeArea(
        bottom: false,
        child: _loading
          ? const Center(child: CircularProgressIndicator())
          : _error.isNotEmpty
              ? EmptyHint('加载失败：$_error', icon: Icons.error_outline, action: FilledButton(onPressed: _loadConfig, child: const Text('重试')))
              : RefreshIndicator(
                  onRefresh: () async {
                    await _loadConfig();
                    await _loadRecords();
                  },
                  child: CustomScrollView(
                    physics: const AlwaysScrollableScrollPhysics(),
                    slivers: [
                      SliverPadding(
                        padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
                        sliver: SliverToBoxAdapter(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                children: [
                                  PopupMenuButton<int>(
                                    tooltip: '每条路径最多处理条数',
                                    onSelected: (v) => setState(() => _limit = v),
                                    itemBuilder: (_) => [
                                      for (final n in [20, 50, 100, 0])
                                        PopupMenuItem(
                                          value: n,
                                          child: Text('${n == 0 ? '不限' : '$n 条'}${n == 0 ? '' : ' · 每条路径'}'),
                                        ),
                                    ],
                                    child: Container(
                                      height: 44,
                                      padding: const EdgeInsets.symmetric(horizontal: 10),
                                      decoration: BoxDecoration(
                                        color: kPanel2,
                                        borderRadius: BorderRadius.circular(12),
                                        border: Border.all(color: kBorderStrong),
                                      ),
                                      child: Row(
                                        children: [
                                          Text(_limit == 0 ? '不限' : '$_limit 条',
                                              style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600, color: kInk2)),
                                          const Icon(Icons.arrow_drop_down, size: 18, color: kMuted),
                                        ],
                                      ),
                                    ),
                                  ),
                                  const SizedBox(width: 8),
                                  Expanded(
                                    child: FilledButton.icon(
                                      onPressed: _runAll,
                                      icon: const Icon(Icons.auto_fix_high, size: 18),
                                      label: const Text('开始刮削', style: TextStyle(fontWeight: FontWeight.w700)),
                                      style: FilledButton.styleFrom(minimumSize: const Size(0, 44)),
                                    ),
                                  ),
                                  IconButton(
                                    tooltip: '数据源配置',
                                    visualDensity: VisualDensity.compact,
                                    onPressed: _editSources,
                                    icon: const Icon(Icons.tune, size: 21, color: kMuted),
                                  ),
                                  PopupMenuButton<String>(
                                    tooltip: '更多',
                                    padding: EdgeInsets.zero,
                                    icon: const Icon(Icons.more_vert, size: 21, color: kMuted),
                                    onSelected: (v) {
                                      if (v == 'runopts') _editRunOptions();
                                      if (v == 'reload') {
                                        _loadConfig();
                                        _loadRecords();
                                      }
                                    },
                                    itemBuilder: (_) => const [
                                      PopupMenuItem(value: 'runopts', child: Text('运行设置（QPS/并发）')),
                                      PopupMenuItem(value: 'reload', child: Text('重新载入')),
                                    ],
                                  ),
                                ],
                              ),
                              if (_gh['tokenConfigured'] == false)
                                const Padding(
                                  padding: EdgeInsets.only(top: 6),
                                  child: Text('服务端尚未配置 GH_TOKEN，无法触发 Actions。',
                                      style: TextStyle(fontSize: 12.5, color: kWarn)),
                                ),
                              if (_state.isNotEmpty)
                                Padding(
                                  padding: const EdgeInsets.only(top: 6),
                                  child: Text(_state, style: const TextStyle(fontSize: 12.5, color: kOk)),
                                ),
                              const SizedBox(height: 8),
                            ],
                          ),
                        ),
                      ),
                      for (final g in _groups)
                        SliverPadding(
                          padding: const EdgeInsets.fromLTRB(12, 0, 12, 8),
                          sliver: SliverToBoxAdapter(
                            child: Theme(
                              data: Theme.of(context).copyWith(dividerColor: Colors.transparent),
                              child: ExpansionTile(
                                tilePadding: const EdgeInsets.symmetric(horizontal: 4),
                                childrenPadding: EdgeInsets.zero,
                                initiallyExpanded: true,
                                iconColor: kAccent,
                                collapsedIconColor: kMuted,
                                title: Row(
                                  children: [
                                    Icon(g.$3, size: 18, color: kMuted),
                                    const SizedBox(width: 8),
                                    Text(g.$2, style: const TextStyle(fontSize: 15.5, fontWeight: FontWeight.w700)),
                                    const SizedBox(width: 6),
                                    Text('${_paths.where((p) => _groupOf(p['kind']?.toString() ?? 'movie') == g.$1).length}',
                                        style: const TextStyle(fontSize: 13.5, color: kMuted)),
                                    const Spacer(),
                                    IconButton(
                                      tooltip: '添加路径',
                                      visualDensity: VisualDensity.compact,
                                      padding: EdgeInsets.zero,
                                      constraints: const BoxConstraints(minWidth: 44, minHeight: 44),
                                      onPressed: () => _editPath(null, g.$1),
                                      icon: const Icon(Icons.add_circle_outline, size: 20, color: kAccent),
                                    ),
                                  ],
                                ),
                                children: [
                                  ..._paths
                                      .where((p) => _groupOf(p['kind']?.toString() ?? 'movie') == g.$1)
                                      .map(_pathCard),
                                ],
                              ),
                            ),
                          ),
                        ),
                      SliverPadding(
                        padding: const EdgeInsets.fromLTRB(12, 0, 12, 6),
                        sliver: SliverToBoxAdapter(
                          child: Row(
                            children: [
                              const Text('刮削记录', style: TextStyle(fontSize: 15.5, fontWeight: FontWeight.w700)),
                              const Spacer(),
                              IconButton(
                                tooltip: '刷新记录',
                                visualDensity: VisualDensity.compact,
                                onPressed: _loadRecords,
                                icon: const Icon(Icons.refresh, size: 19, color: kMuted),
                              ),
                            ],
                          ),
                        ),
                      ),
                      SliverPadding(
                        padding: const EdgeInsets.symmetric(horizontal: 12),
                        sliver: SliverToBoxAdapter(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              TextField(
                                onChanged: (v) {
                                  _qDebounce?.cancel();
                                  _qDebounce = Timer(const Duration(milliseconds: 350), () {
                                    if (mounted) {
                                      _q = v;
                                      _loadRecords();
                                    }
                                  });
                                },
                                decoration: const InputDecoration(
                                  hintText: '搜索标题 / 番号 / 文件名',
                                  prefixIcon: Icon(Icons.search, size: 20),
                                ),
                              ),
                              const SizedBox(height: 8),
                              SingleChildScrollView(
                                scrollDirection: Axis.horizontal,
                                child: Row(
                                  children: [
                                    for (final e in _statusLabels.entries)
                                      Padding(
                                        padding: const EdgeInsets.only(right: 6),
                                        child: Chip2('${e.value}${_countOf(e.key) > 0 ? ' ${_countOf(e.key)}' : ''}',
                                            selected: _status == e.key,
                                            onTap: () {
                                              setState(() => _status = e.key);
                                              _loadRecords();
                                            }),
                                      ),
                                  ],
                                ),
                              ),
                              const SizedBox(height: 8),
                            ],
                          ),
                        ),
                      ),
                      if (_recordsLoading)
                        const SliverToBoxAdapter(
                          child: Padding(
                            padding: EdgeInsets.all(20),
                            child: Center(child: CircularProgressIndicator()),
                          ),
                        )
                      else if (_records.isEmpty)
                        SliverToBoxAdapter(
                          child: Padding(
                            padding: const EdgeInsets.all(20),
                            child: Text(
                              _recordsNote.isNotEmpty ? _recordsNote : '还没有记录（跑一次刮削后这里会出现）',
                              textAlign: TextAlign.center,
                              style: const TextStyle(color: kMuted, fontSize: 13.5),
                            ),
                          ),
                        )
                      else
                        SliverPadding(
                          padding: const EdgeInsets.symmetric(horizontal: 12),
                          sliver: SliverList(
                            delegate: SliverChildBuilderDelegate(
                              (ctx, i) => _recordCard(_records[i]),
                              childCount: _records.length,
                            ),
                          ),
                        ),
                      const SliverToBoxAdapter(child: SizedBox(height: 24)),
                    ],
                  ),
                ),
        ),
    );
  }
}

/// 路径编辑弹窗。返回保存后的路径 Map。
class _PathEditorDialog extends StatefulWidget {
  const _PathEditorDialog({required this.api, required this.path, required this.group});

  final ApiClient api;
  final Map<String, dynamic> path;
  final String group;

  @override
  State<_PathEditorDialog> createState() => _PathEditorDialogState();
}

class _PathEditorDialogState extends State<_PathEditorDialog> {
  late Map<String, dynamic> _p;
  final Map<String, TextEditingController> _ctrls = {};
  final Map<String, List<Map<String, dynamic>>> _accountsByDriver = {};
  bool _accountsLoading = false;

  @override
  void initState() {
    super.initState();
    _p = Map<String, dynamic>.from(widget.path);
    _loadAllAccounts();
  }

  @override
  void dispose() {
    for (final c in _ctrls.values) {
      c.dispose();
    }
    super.dispose();
  }

  TextEditingController _ctrl(String key) =>
      _ctrls.putIfAbsent(key, () => TextEditingController(text: (_p[key] ?? '').toString()));

  Future<void> _loadAllAccounts() async {
    setState(() => _accountsLoading = true);
    for (final d in _drivers) {
      try {
        final data = await widget.api.get('/api/scrape/accounts', query: {'driver': d.$1});
        final map = data is Map ? data : const {};
        _accountsByDriver[d.$1] = ((map['accounts'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
      } catch (_) {
        _accountsByDriver[d.$1] = [];
      }
      if (mounted) setState(() {});
    }
    if (mounted) setState(() => _accountsLoading = false);
  }

  /// 网盘驱动 + 账号合并成一个下拉项：账号前带所属驱动，如「移动云盘 139 · 1616」。
  List<({String key, String label})> _netOptions() {
    final opts = <({String key, String label})>[];
    for (final d in _drivers) {
      for (final a in _accountsByDriver[d.$1] ?? const <Map<String, dynamic>>[]) {
        final name = (a['name'] ?? '').toString();
        if (name.isEmpty) continue;
        opts.add((key: '${d.$1}|$name', label: '${d.$2} · $name'));
      }
    }
    final drv = (_p['driver'] ?? '115').toString();
    final acc = (_p['account'] ?? '').toString();
    final key = '$drv|$acc';
    if (acc.isNotEmpty && !opts.any((o) => o.key == key)) {
      final label = _drivers.firstWhere((e) => e.$1 == drv, orElse: () => (drv, drv)).$2;
      opts.add((key: key, label: '$label · $acc'));
    }
    return opts;
  }

  Future<void> _browse(String field) async {
    final driver = (_p['driver'] ?? '115').toString();
    final account = (_p['account'] ?? '').toString();
    final picked = await showDialog<String>(
      context: context,
      builder: (_) => DirBrowser(api: widget.api, driver: driver, account: account),
    );
    if (picked == null) return;
    setState(() {
      _ctrl(field).text = picked;
      _p[field] = picked;
    });
  }

  Widget _text(String label, String key, {String hint = '', int maxLines = 1, TextInputType? keyboardType}) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: TextField(
        controller: _ctrl(key),
        keyboardType: keyboardType,
        maxLines: maxLines,
        decoration: InputDecoration(labelText: label, hintText: hint.isEmpty ? null : hint),
      ),
    );
  }

  Widget _dirField(String label, String key, String hint) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(child: _text(label, key, hint: hint)),
          Padding(
            padding: const EdgeInsets.only(left: 6, top: 4),
            child: OutlinedButton(
              onPressed: () => _browse(key),
              child: const Text('浏览'),
            ),
          ),
        ],
      ),
    );
  }

  Widget _switchRow(String label, String key, {bool defaultValue = false}) {
    final value = _p[key] is bool ? _p[key] as bool : defaultValue;
    return Padding(
      padding: const EdgeInsets.only(bottom: 4),
      child: Row(
        children: [
          Expanded(child: Text(label, style: const TextStyle(fontSize: 14.5))),
          Switch(value: value, onChanged: (v) => setState(() => _p[key] = v)),
        ],
      ),
    );
  }

  Widget _selectRow(String label, String key, List<(String, String)> options) {
    final value = (_p[key] ?? options.first.$1).toString();
    return Padding(
      padding: const EdgeInsets.only(bottom: 10),
      child: Row(
        children: [
          Expanded(child: Text(label, style: const TextStyle(fontSize: 14.5))),
          DropdownButton<String>(
            value: options.any((o) => o.$1 == value) ? value : options.first.$1,
            underline: const SizedBox.shrink(),
            items: options.map((o) => DropdownMenuItem(value: o.$1, child: Text(o.$2, style: const TextStyle(fontSize: 14.5)))).toList(),
            onChanged: (v) => setState(() => _p[key] = v),
          ),
        ],
      ),
    );
  }

  void _save() {
    final out = Map<String, dynamic>.from(_p);
    for (final e in _ctrls.entries) {
      out[e.key] = e.value.text.trim();
    }
    if ((out['source'] ?? '').toString().trim().isEmpty) {
      toast(context, '来源路径（待刮削）不能为空', error: true);
      return;
    }
    if ((out['account'] ?? '').toString().trim().isEmpty) {
      toast(context, '请选择网盘账号', error: true);
      return;
    }
    if ((out['name'] ?? '').toString().trim().isEmpty) {
      out['name'] = (out['source'] ?? '').toString().split('/').last;
    }
    // 电影只有一个命名模板：文件名跟目录模板，清掉单独的文件名模板
    if (widget.group == 'video' && (out['kind'] ?? 'movie') != 'tv') out['fileTemplate'] = '';
    out['minSizeMb'] = int.tryParse((out['minSizeMb'] ?? '0').toString()) ?? 0;
    out['stillsMax'] = int.tryParse((out['stillsMax'] ?? '0').toString()) ?? 0;
    Navigator.of(context).pop(out);
  }

  @override
  Widget build(BuildContext context) {
    final isVideo = widget.group == 'video';
    final isAv = widget.group == 'av';
    final kindNow = isVideo ? (_p['kind'] ?? 'movie').toString() : '';
    return AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      contentPadding: const EdgeInsets.fromLTRB(16, 20, 16, 0),
      content: SizedBox(
        width: 460,
        child: SingleChildScrollView(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: [
              _text('路径名（显示用）', 'name', hint: '例如：未完成电影'),
              if (isVideo) _selectRow('媒体类型', 'kind', const [('movie', '电影'), ('tv', '剧集')]),
              Builder(builder: (_) {
                final opts = _netOptions();
                final cur = '${(_p['driver'] ?? '115').toString()}|${(_p['account'] ?? '').toString()}';
                final hasCur = opts.any((o) => o.key == cur);
                return Padding(
                  padding: const EdgeInsets.only(bottom: 10),
                  child: DropdownButtonFormField<String>(
                    key: ValueKey('net-${opts.length}-$cur'),
                    initialValue: hasCur ? cur : null,
                    isExpanded: true,
                    decoration: InputDecoration(
                      labelText: '网盘 · 账号',
                      hintText: _accountsLoading ? '正在读取账号…' : '选择网盘驱动和账号',
                    ),
                    items: opts
                        .map((o) => DropdownMenuItem(
                              value: o.key,
                              child: Text(o.label,
                                  maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 15.5)),
                            ))
                        .toList(),
                    onChanged: (v) {
                      if (v == null) return;
                      final i = v.indexOf('|');
                      setState(() {
                        _p['driver'] = v.substring(0, i);
                        _p['account'] = v.substring(i + 1);
                      });
                    },
                  ),
                );
              }),
              _dirField('来源路径（待刮削）', 'source', isVideo ? '/片片/未完成' : '/STRM/未完成'),
              _dirField('目标路径（整理后，可留空）', 'dest', '/片片/完成'),
              _selectRow('整理方式', 'organizeMethod', const [('move', '移动（源文件删除）'), ('copy', '复制（保留源文件）')]),
              if (isVideo) ...[
                if (kindNow == 'tv') ...[
                  _text('剧集文件夹模板', 'folderTemplate', hint: '留空 = {title} ({year})'),
                  _text('单集文件名模板', 'fileTemplate', hint: '留空 = {title} - {season_episode} - 第 {episode_number} 集'),
                ] else
                  _text('命名模板（文件夹和文件名共用）', 'folderTemplate', hint: '留空 = {title} ({year})'),
                _switchRow('按类型建二级目录', 'secondaryCategory'),
                _text('二级分类规则', 'categoryRules', hint: '每行一条：名称: 流派ID | 语言,国家', maxLines: 2),
              ] else ...[
                _text('命名模板（可用 / 分层）', 'naming', hint: '默认 {resolution}/{actors}/{code}'),
                _text('要删除的关键词', 'removeWords', hint: '中文字幕,无码,4K'),
                _text('视频扩展名', 'exts', hint: 'mp4,mkv,ts（留空=默认）'),
                _text('剧照张数', 'stillsMax', hint: '0-20', keyboardType: TextInputType.number),
                _switchRow('过滤无头像演员', 'skipNoAvatar'),
                if (isAv) _switchRow('VR 路径', 'isVr'),
                if (isAv) _switchRow('生成演员合集', 'actorSets'),
              ],
              _text('最小体积 (MB)', 'minSizeMb', hint: '100', keyboardType: TextInputType.number),
              _switchRow('同步生成 strm', 'generateStrm', defaultValue: true),
              _switchRow('整理后清理无视频的源目录', 'cleanupSource'),
              if (widget.group != 'west')
                _switchRow('下载外挂字幕（有内嵌中文字幕时自动跳过）', 'downloadSubs', defaultValue: true),
              _switchRow('启用此路径', 'enabled', defaultValue: true),
              const SizedBox(height: 8),
            ],
          ),
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('取消')),
        FilledButton(onPressed: _save, child: const Text('保存')),
      ],
    );
  }
}

/// 数据源配置弹窗（TMDB / JavStash / JavDB / ... / DeepL）。
class _SourcesDialog extends StatefulWidget {
  const _SourcesDialog({required this.sources});

  final Map<String, dynamic> sources;

  @override
  State<_SourcesDialog> createState() => _SourcesDialogState();
}

class _SourcesDialogState extends State<_SourcesDialog> {
  final Map<String, TextEditingController> _ctrls = {};
  final Map<String, bool> _enabled = {};

  @override
  void initState() {
    super.initState();
    for (final e in _sourceSpecs.entries) {
      final raw = widget.sources[e.key];
      final map = raw is Map ? raw : const {};
      for (final f in e.value.fields) {
        if (f.$4) continue; // 隐藏字段（endpoint 默认地址）不渲染，保存时保留已存值
        _ctrls['${e.key}.${f.$1}'] = TextEditingController(text: (map[f.$1] ?? '').toString());
      }
      if (e.value.toggle) {
        final cur = (map['enabled'] ?? '').toString();
        _enabled[e.key] = cur.isEmpty ? e.value.defaultOn : cur == 'true' || cur == '1';
      }
    }
  }

  @override
  void dispose() {
    for (final c in _ctrls.values) {
      c.dispose();
    }
    super.dispose();
  }

  void _save() {
    final patch = <String, dynamic>{};
    for (final e in _sourceSpecs.entries) {
      final fields = <String, dynamic>{};
      final raw = widget.sources[e.key];
      final existing = raw is Map ? raw : const {};
      for (final f in e.value.fields) {
        if (f.$4) {
          if ((existing[f.$1] ?? '').toString().isNotEmpty) fields[f.$1] = existing[f.$1];
          continue;
        }
        final v = _ctrls['${e.key}.${f.$1}']?.text.trim() ?? '';
        if (v.isNotEmpty) fields[f.$1] = v;
      }
      if (e.value.toggle) {
        final on = _enabled[e.key] ?? e.value.defaultOn;
        final cur = (existing['enabled'] ?? '').toString();
        final curOn = cur.isEmpty ? e.value.defaultOn : (cur == 'true' || cur == '1');
        if (on != curOn) fields['enabled'] = on ? 'true' : 'false';
      }
      if (fields.isNotEmpty) patch[e.key] = fields;
    }
    Navigator.of(context).pop(patch);
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      title: const Text('数据源配置', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
      contentPadding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
      content: SizedBox(
        width: 460,
        child: SingleChildScrollView(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: [
              const Text('密钥留空表示不修改；各数据源只在对应类型的路径里使用。',
                  style: TextStyle(fontSize: 13.5, color: kMuted)),
              const SizedBox(height: 8),
              for (final e in _sourceSpecs.entries) ...[
                Container(
                  margin: const EdgeInsets.only(bottom: 10),
                  padding: const EdgeInsets.fromLTRB(10, 8, 10, 10),
                  decoration: BoxDecoration(
                    color: kPanel2,
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Row(
                        children: [
                          Expanded(
                            child: Text(e.value.label,
                                style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w700)),
                          ),
                          if (e.value.toggle)
                            Switch(
                              value: _enabled[e.key] ?? e.value.defaultOn,
                              onChanged: (v) => setState(() => _enabled[e.key] = v),
                            ),
                        ],
                      ),
                      if (e.value.note.isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 6),
                          child: Text(e.value.note, style: const TextStyle(fontSize: 12.5, color: kMuted)),
                        ),
                      for (final f in e.value.fields.where((f) => !f.$4))
                        Padding(
                          padding: const EdgeInsets.only(bottom: 6),
                          child: TextField(
                            controller: _ctrls['${e.key}.${f.$1}'],
                            decoration: InputDecoration(labelText: f.$2, hintText: f.$3.isEmpty ? null : f.$3),
                          ),
                        ),
                      if (!e.value.fields.any((f) => !f.$4) && !e.value.toggle)
                        const Text('无需配置', style: TextStyle(fontSize: 12.5, color: kMuted)),
                    ],
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('取消')),
        FilledButton(onPressed: _save, child: const Text('保存')),
      ],
    );
  }
}

/// 运行设置（网络 QPS/并发、默认 dryRun/并发）。
class _RunOptionsDialog extends StatefulWidget {
  const _RunOptionsDialog({required this.net, required this.defaults});

  final Map<String, dynamic> net;
  final Map<String, dynamic> defaults;

  @override
  State<_RunOptionsDialog> createState() => _RunOptionsDialogState();
}

class _RunOptionsDialogState extends State<_RunOptionsDialog> {
  late final TextEditingController _qps;
  late final TextEditingController _oss;
  late final TextEditingController _concurrency;
  bool _dryRun = true;

  @override
  void initState() {
    super.initState();
    _qps = TextEditingController(text: (widget.net['qps115'] ?? '').toString());
    _oss = TextEditingController(text: (widget.net['ossConcurrency'] ?? '').toString());
    _concurrency = TextEditingController(text: (widget.defaults['concurrency'] ?? '').toString());
    _dryRun = widget.defaults['dryRun'] != false;
  }

  @override
  void dispose() {
    _qps.dispose();
    _oss.dispose();
    _concurrency.dispose();
    super.dispose();
  }

  void _save() {
    final net = <String, dynamic>{};
    final defaults = <String, dynamic>{};
    if (_qps.text.trim().isNotEmpty) net['qps115'] = int.tryParse(_qps.text.trim()) ?? _qps.text.trim();
    if (_oss.text.trim().isNotEmpty) net['ossConcurrency'] = int.tryParse(_oss.text.trim()) ?? _oss.text.trim();
    if (_concurrency.text.trim().isNotEmpty) defaults['concurrency'] = int.tryParse(_concurrency.text.trim()) ?? _concurrency.text.trim();
    defaults['dryRun'] = _dryRun;
    Navigator.of(context).pop({
      if (net.isNotEmpty) 'net': net,
      'defaults': defaults,
    });
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      title: const Text('运行设置', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
      content: SizedBox(
        width: 360,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(
              controller: _qps,
              keyboardType: TextInputType.number,
              decoration: const InputDecoration(labelText: '115 QPS 限制', hintText: '留空=默认'),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _oss,
              keyboardType: TextInputType.number,
              decoration: const InputDecoration(labelText: 'OSS 并发', hintText: '留空=默认'),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _concurrency,
              keyboardType: TextInputType.number,
              decoration: const InputDecoration(labelText: '默认并发', hintText: '留空=默认'),
            ),
            const SizedBox(height: 6),
            SwitchListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('默认 dryRun（只识别不整理）', style: TextStyle(fontSize: 14.5)),
              value: _dryRun,
              onChanged: (v) => setState(() => _dryRun = v),
            ),
          ],
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('取消')),
        FilledButton(onPressed: _save, child: const Text('保存')),
      ],
    );
  }
}

/// 修正刮削记录。
class _RecordDialog extends StatefulWidget {
  const _RecordDialog({required this.record});

  final Map<String, dynamic> record;

  @override
  State<_RecordDialog> createState() => _RecordDialogState();
}

class _RecordDialogState extends State<_RecordDialog> {
  late final TextEditingController _title;
  late final TextEditingController _year;
  late String _kind;

  @override
  void initState() {
    super.initState();
    _title = TextEditingController(text: (widget.record['title'] ?? '').toString());
    _year = TextEditingController(text: (widget.record['year'] ?? '').toString());
    final k = (widget.record['kind'] ?? 'movie').toString();
    _kind = _kinds.any((e) => e.$1 == k) ? k : 'movie';
  }

  @override
  void dispose() {
    _title.dispose();
    _year.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      scrollable: true,
      backgroundColor: kPanel,
      surfaceTintColor: Colors.transparent,
      title: const Text('修正识别结果', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
      content: SizedBox(
        width: 380,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(controller: _title, decoration: const InputDecoration(labelText: '识别名称')),
            const SizedBox(height: 10),
            TextField(
              controller: _year,
              keyboardType: TextInputType.number,
              decoration: const InputDecoration(labelText: '识别年份', hintText: '如 2012'),
            ),
            const SizedBox(height: 10),
            DropdownButtonFormField<String>(
              initialValue: _kind,
              decoration: const InputDecoration(labelText: '类型'),
              items: _kinds.map((k) => DropdownMenuItem(value: k.$1, child: Text(k.$2))).toList(),
              onChanged: (v) => setState(() => _kind = v ?? 'movie'),
            ),
            const SizedBox(height: 8),
            const Text('保存后会重置为「待处理」，下次运行按修正后的信息重跑。',
                style: TextStyle(fontSize: 13.5, color: kMuted)),
          ],
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('取消')),
        FilledButton(
          onPressed: () => Navigator.of(context).pop({
            'title': _title.text.trim(),
            'year': _year.text.trim(),
            'kind': _kind,
          }),
          child: const Text('保存并重试'),
        ),
      ],
    );
  }
}

/// 目录浏览器：复用 `/api/scrape/browse`。
class DirBrowser extends StatefulWidget {
  const DirBrowser({super.key, required this.api, required this.driver, required this.account});

  final ApiClient api;
  final String driver;
  final String account;

  @override
  State<DirBrowser> createState() => DirBrowserState();
}

class DirBrowserState extends State<DirBrowser> {
  bool _loading = true;
  String _error = '';
  String _path = '/';
  String _cid = '0';
  List<Map<String, dynamic>> _entries = [];
  final List<(String, String)> _stack = [];

  bool get _is115 => widget.driver == '115';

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
      final query = <String, String?>{
        'driver': widget.driver,
        'account': widget.account,
        if (_is115) 'cid': _cid else 'path': _path,
      };
      final data = await widget.api.get('/api/scrape/browse', query: query,
          timeout: const Duration(seconds: 45));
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

  Future<void> _enter(Map<String, dynamic> entry) async {
    _stack.add((_path, _cid));
    if (_is115) {
      _cid = (entry['cid'] ?? entry['id'] ?? '').toString();
      _path = (entry['path'] ?? _path).toString();
    } else {
      _path = (entry['path'] ?? _path).toString();
    }
    await _load();
  }

  Future<void> _up() async {
    if (_stack.isNotEmpty) {
      final prev = _stack.removeLast();
      _path = prev.$1;
      _cid = prev.$2;
    } else {
      if (_is115) {
        if (_cid == '0') return;
        _cid = '0';
        _path = '/';
      } else {
        if (_path == '/' || _path.isEmpty) return;
        final parts = _path.split('/').where((e) => e.isNotEmpty).toList();
        parts.removeLast();
        _path = '/${parts.join('/')}';
      }
    }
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
                IconButton(
                  tooltip: '上一级',
                  onPressed: _up,
                  icon: const Icon(Icons.arrow_upward, size: 20),
                ),
                Expanded(
                  child: Text(_path.isEmpty ? '/' : _path,
                      maxLines: 1, overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 13.5, color: kMuted)),
                ),
                TextButton(
                  onPressed: () => Navigator.of(context).pop(_path.isEmpty ? '/' : _path),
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
                                  onTap: () => _enter(e),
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
