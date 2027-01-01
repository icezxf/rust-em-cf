import 'dart:async';

import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../api.dart';
import '../main.dart';
import '../ui.dart';

class ActorsPage extends StatefulWidget {
  const ActorsPage({super.key, required this.api});

  final ApiClient api;

  @override
  State<ActorsPage> createState() => _ActorsPageState();
}

class _ActorsPageState extends State<ActorsPage> {
  bool _loading = true;
  String _error = '';
  List<Map<String, dynamic>> _all = [];
  List<Map<String, dynamic>> _libraries = [];
  final Set<int> _libFilter = {};
  String _avatarFilter = '';
  String _profileFilter = '';
  String _sort = 'works';
  String _q = '';
  Timer? _debounce;
  int _visible = 120;
  bool _selecting = false;
  final Set<String> _selected = {};

  ApiClient get api => widget.api;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _debounce?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = '';
    });
    try {
      final data = await api.get('/api/actors');
      if (!mounted) return;
      final map = data is Map ? data : <String, dynamic>{};
      // 与网页端一致：只显示 actor-em 里有数据的演员（纯 TMDB 的普通演员不显示）。
      final items = ((map['items'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => Map<String, dynamic>.from(e))
          .where((e) => e['actorEm'] == true)
          .toList();
      final libs = ((map['libraries'] as List?) ?? const [])
          .whereType<Map>()
          .map((e) => Map<String, dynamic>.from(e))
          .toList();
      setState(() {
        _all = items;
        _libraries = libs;
        _loading = false;
        _visible = 120;
        _selected.removeWhere((n) => !items.any((a) => a['name'].toString() == n));
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = e.toString();
      });
    }
  }

  List<Map<String, dynamic>> _filtered() {
    final q = _q.trim().toLowerCase();
    final list = _all.where((a) {
      final name = a['name'].toString();
      if (q.isNotEmpty && !name.toLowerCase().contains(q)) return false;
      if (_libFilter.isNotEmpty) {
        final ids = ((a['libraryIds'] as List?) ?? const [])
            .map((e) => (e as num).toInt())
            .toSet();
        if (ids.intersection(_libFilter).isEmpty) return false;
      }
      if (_avatarFilter == 'yes' && a['hasThumb'] != true) return false;
      if (_avatarFilter == 'no' && a['hasThumb'] == true) return false;
      if (_profileFilter == 'yes' && a['hasProfile'] != true) return false;
      if (_profileFilter == 'no' && a['hasProfile'] == true) return false;
      return true;
    }).toList();
    switch (_sort) {
      case 'name':
        list.sort((a, b) => a['name'].toString().compareTo(b['name'].toString()));
        break;
      case 'birthday':
        list.sort((a, b) =>
            (b['birthday'] ?? '').toString().compareTo((a['birthday'] ?? '').toString()));
        break;
      default:
        list.sort((a, b) {
          final c = ((b['workCount'] as num?) ?? 0)
              .compareTo((a['workCount'] as num?) ?? 0);
          if (c != 0) return c;
          return a['name'].toString().compareTo(b['name'].toString());
        });
    }
    return list;
  }

  Future<void> _refreshActors({List<String>? names, String mode = 'incremental'}) async {
    final res = await guard(
      context,
      () => api.post('/api/actors/refresh', body: {
        'mode': mode,
        if (names != null) 'only_names': names,
      }),
      loading: '正在提交刷新…',
      failPrefix: '刷新失败：',
    );
    if (res != null && mounted) {
      toast(context, names != null ? '已提交刷新 ${names.length} 位演员' : '已提交全部刷新');
    }
  }

  Future<void> _refreshOne(String name) async {
    final ok = await confirmDialog(
      context,
      title: '刷新这位演员',
      message: '重新刮削「$name」的档案？',
      confirmLabel: '刷新',
    );
    if (ok) await _refreshActors(names: [name]);
  }

  Future<void> _openDetail(String name) async {
    await Navigator.of(context).push<void>(
      MaterialPageRoute(builder: (_) => ActorDetailPage(api: api, name: name)),
    );
    if (mounted) await _load();
  }

  Future<void> _avatarMenu(String name) async {
    final url = await showDialog<String>(
      context: context,
      builder: (_) => _AvatarPicker(api: api, name: name),
    );
    if (url == null || url.isEmpty) return;
    await _applyAvatar(name, url);
  }

  Future<void> _applyAvatar(String name, String url) async {
    final res = await guard(
      context,
      () => api.post('/api/actor/avatar', body: {'name': name, 'url': url}),
      loading: '正在设置头像…',
    );
    if (res is Map && mounted) {
      final err = (res['error'] ?? '').toString();
      if (err.isNotEmpty) {
        toast(context, '已更新本地头像，actor-em 同步失败：$err', error: true);
      } else {
        toast(context, '头像已更新');
      }
      await _load();
    }
  }

  Future<void> _showMenu(String name) async {
    final action = await showModalBottomSheet<String>(
      context: context,
      backgroundColor: kPanel,
      builder: (ctx) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            ListTile(
              title: Text(name, style: const TextStyle(fontWeight: FontWeight.w700)),
              subtitle: const Text('长按菜单', style: TextStyle(color: kMuted, fontSize: 13.5)),
            ),
            const Divider(),
            ListTile(
              leading: const Icon(Icons.refresh),
              title: const Text('刷新这位'),
              onTap: () => Navigator.of(ctx).pop('refresh'),
            ),
            ListTile(
              leading: const Icon(Icons.badge_outlined),
              title: const Text('查看资料'),
              onTap: () => Navigator.of(ctx).pop('detail'),
            ),
            ListTile(
              leading: const Icon(Icons.image_outlined),
              title: const Text('换头像'),
              onTap: () => Navigator.of(ctx).pop('avatar'),
            ),
            const SizedBox(height: 6),
          ],
        ),
      ),
    );
    if (!mounted) return;
    switch (action) {
      case 'refresh':
        await _refreshOne(name);
        break;
      case 'detail':
        await _openDetail(name);
        break;
      case 'avatar':
        await _avatarMenu(name);
        break;
    }
  }

  void _toggleSelect(String name) {
    setState(() {
      if (!_selected.add(name)) _selected.remove(name);
    });
  }

  void _selectPage(List<Map<String, dynamic>> visibleItems) {
    setState(() {
      _selected.addAll(visibleItems.map((e) => e['name'].toString()));
    });
  }

  Future<void> _showFilters() async {
    final changed = await showModalBottomSheet<bool>(
      context: context,
      backgroundColor: kPanel,
      isScrollControlled: true,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setSheetState) {
          Widget group(String title, String value, List<(String, String)> opts,
              ValueChanged<String> onPick) {
            return Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(0, 10, 0, 6),
                  child: Text(title, style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14.5)),
                ),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: opts
                      .map((o) => Chip2(o.$2,
                          selected: value == o.$1, onTap: () => setSheetState(() => onPick(o.$1))))
                      .toList(),
                ),
              ],
            );
          }

          return SafeArea(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
              child: SingleChildScrollView(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Row(
                      children: [
                        const Text('筛选', style: TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
                        const Spacer(),
                        TextButton(
                          onPressed: () {
                            setState(() {
                              _libFilter.clear();
                              _avatarFilter = '';
                              _profileFilter = '';
                            });
                            setSheetState(() {});
                          },
                          child: const Text('清空'),
                        ),
                        FilledButton(
                          onPressed: () => Navigator.of(ctx).pop(true),
                          child: const Text('完成'),
                        ),
                      ],
                    ),
                    if (_libraries.isNotEmpty) ...[
                      const Padding(
                        padding: EdgeInsets.fromLTRB(0, 10, 0, 6),
                        child: Text('媒体库', style: TextStyle(fontWeight: FontWeight.w700, fontSize: 14.5)),
                      ),
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        children: _libraries.map((lib) {
                          final id = (lib['id'] as num?)?.toInt() ?? 0;
                          return Chip2(lib['name']?.toString() ?? '$id',
                              selected: _libFilter.contains(id),
                              onTap: () => setSheetState(() {
                                    if (!_libFilter.add(id)) _libFilter.remove(id);
                                  }));
                        }).toList(),
                      ),
                    ],
                    group('头像', _avatarFilter, [('', '全部'), ('yes', '有头像'), ('no', '无头像')],
                        (v) => _avatarFilter = v),
                    group('档案', _profileFilter, [('', '全部'), ('yes', '有档案'), ('no', '无档案')],
                        (v) => _profileFilter = v),
                    const SizedBox(height: 8),
                    const Text('筛选条件在切页后仍保留；每页最多显示 120 条。',
                        style: TextStyle(color: kMuted, fontSize: 13.5)),
                  ],
                ),
              ),
            ),
          );
        },
      ),
    );
    if (changed == true && mounted) {
      setState(() => _visible = 120);
    }
  }

  Widget _image(Map<String, dynamic> a) {
    final name = a['name'].toString();
    final hasThumb = a['hasThumb'] == true;
    if (!hasThumb) {
      return _fallbackAvatar(name);
    }
    return Image.network(
      api.actorImage(name, maxWidth: 240, tag: (a['thumbTag'] ?? '').toString()),
      fit: BoxFit.cover,
      gaplessPlayback: true,
      loadingBuilder: (ctx, child, progress) {
        if (progress == null) return child;
        return Container(color: kPanel2, child: const Center(child: SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))));
      },
      errorBuilder: (_, __, ___) => _fallbackAvatar(name),
    );
  }

  Widget _fallbackAvatar(String name) {
    return Container(
      color: kPanel2,
      alignment: Alignment.center,
      child: Text(
        name.isEmpty ? '?' : name.substring(0, 1),
        style: const TextStyle(fontSize: 30, fontWeight: FontWeight.w700, color: kMuted),
      ),
    );
  }

  Widget _card(Map<String, dynamic> a) {
    final name = a['name'].toString();
    final selected = _selected.contains(name);
    final works = a['workCount'];
    return Material(
      color: kPanel,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: const BorderSide(color: kBorder),
      ),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: () {
          if (_selecting) {
            _toggleSelect(name);
          } else {
            _openDetail(name);
          }
        },
        onLongPress: () => _showMenu(name),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Expanded(
              child: Stack(
                fit: StackFit.expand,
                children: [
                  _image(a),
                  if (_selecting)
                    Positioned(
                      right: 6,
                      top: 6,
                      child: Container(
                        width: 24,
                        height: 24,
                        decoration: BoxDecoration(
                          color: selected ? kAccent : Colors.black45,
                          shape: BoxShape.circle,
                          border: Border.all(color: Colors.white70, width: 1.5),
                        ),
                        child: selected
                            ? const Icon(Icons.check, size: 16, color: kAccentInk)
                            : null,
                      ),
                    ),
                  if (a['hasProfile'] == true)
                    const Positioned(
                      left: 6,
                      top: 6,
                      child: Icon(Icons.verified, size: 14, color: kAccent, shadows: [Shadow(blurRadius: 4, color: Colors.black)]),
                    ),
                ],
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(9, 7, 9, 8),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(name,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600, color: kInk)),
                  const SizedBox(height: 1.5),
                  Text('${works ?? 0} 部作品',
                      style: const TextStyle(fontSize: 11.5, color: kMuted)),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final items = _filtered();
    final shown = items.take(_visible).toList();
    final hasMore = items.length > _visible;
    return Scaffold(
      body: SafeArea(
        bottom: false,
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 8, 6, 6),
              child: Row(
                children: [
                  Expanded(
                    child: TextField(
                      onChanged: (v) {
                        _debounce?.cancel();
                        _debounce = Timer(const Duration(milliseconds: 200), () {
                          if (mounted) {
                            setState(() {
                              _q = v;
                              _visible = 120;
                            });
                          }
                        });
                      },
                      decoration: const InputDecoration(
                        hintText: '搜索演员姓名',
                        prefixIcon: Icon(Icons.search, size: 20),
                      ),
                    ),
                  ),
                  const SizedBox(width: 6),
                  PopupMenuButton<String>(
                    initialValue: _sort,
                    onSelected: (v) => setState(() => _sort = v),
                    itemBuilder: (_) => const [
                      PopupMenuItem(value: 'works', child: Text('按作品数')),
                      PopupMenuItem(value: 'name', child: Text('按姓名')),
                      PopupMenuItem(value: 'birthday', child: Text('按生日')),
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
                          Text(
                            switch (_sort) { 'name' => '姓名', 'birthday' => '生日', _ => '作品' },
                            style: const TextStyle(fontSize: 13.5, color: kInk2, fontWeight: FontWeight.w600),
                          ),
                          const Icon(Icons.arrow_drop_down, size: 18, color: kMuted),
                        ],
                      ),
                    ),
                  ),
                  Stack(
                    children: [
                      IconButton(
                        tooltip: '筛选',
                        visualDensity: VisualDensity.compact,
                        onPressed: _showFilters,
                        icon: const Icon(Icons.filter_list, size: 22),
                      ),
                      if (_libFilter.isNotEmpty || _avatarFilter.isNotEmpty || _profileFilter.isNotEmpty)
                        Positioned(
                          right: 8,
                          top: 8,
                          child: Container(
                            width: 8,
                            height: 8,
                            decoration: const BoxDecoration(color: kAccent, shape: BoxShape.circle),
                          ),
                        ),
                    ],
                  ),
                  PopupMenuButton<String>(
                    tooltip: '更多',
                    icon: const Icon(Icons.more_vert, size: 22, color: kMuted),
                    onSelected: (v) async {
                      if (v == 'select') {
                        setState(() {
                          _selecting = !_selecting;
                          if (!_selecting) _selected.clear();
                        });
                      } else if (v == 'reload') {
                        _load();
                      } else if (v == 'inc') {
                        await _refreshActors(mode: 'incremental');
                      } else if (v == 'full') {
                        final ok = await confirmDialog(context,
                            title: '全部刷新',
                            message: '重新全量刮削所有演员的档案？该操作可能耗时较长。',
                            confirmLabel: '全量刷新');
                        if (ok) await _refreshActors(mode: 'full');
                      }
                    },
                    itemBuilder: (_) => [
                      PopupMenuItem(
                        value: 'select',
                        child: Text(_selecting ? '退出选择模式' : '选择演员'),
                      ),
                      const PopupMenuItem(value: 'reload', child: Text('重新载入')),
                      const PopupMenuItem(value: 'inc', child: Text('全部刷新（增量）')),
                      const PopupMenuItem(value: 'full', child: Text('全部刷新（全量）')),
                    ],
                  ),
                ],
              ),
            ),
          if (_selecting)
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 0, 12, 6),
              child: Row(
                children: [
                  Text('已选 ${_selected.length}', style: const TextStyle(color: kAccent, fontSize: 14.5, fontWeight: FontWeight.w700)),
                  const Spacer(),
                  TextButton(
                    onPressed: _selected.isEmpty ? null : () => _selectPage(shown),
                    child: const Text('选中本页'),
                  ),
                  TextButton(
                    onPressed: _selected.isEmpty
                        ? null
                        : () => setState(() => _selected.clear()),
                    child: const Text('清空'),
                  ),
                  FilledButton(
                    onPressed: _selected.isEmpty ? null : () => _refreshActors(names: _selected.toList()),
                    child: const Text('刷新选中'),
                  ),
                ],
              ),
            ),
          if (_selecting && _selected.isNotEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 0, 12, 6),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Text('刷新仅提交所选演员的姓名（最多 400 个）',
                    style: const TextStyle(color: kMuted, fontSize: 12.5)),
              ),
            ),
          Expanded(
            child: _loading
                ? const Center(child: CircularProgressIndicator())
                : _error.isNotEmpty
                    ? EmptyHint(
                        '加载失败：$_error',
                        icon: Icons.error_outline,
                        action: FilledButton(onPressed: _load, child: const Text('重试')),
                      )
                    : items.isEmpty
                        ? EmptyHint(
                            _all.isEmpty ? '还没有可用的演员数据' : '没有符合筛选条件的演员',
                            icon: Icons.people_outline,
                          )
                        : RefreshIndicator(
                            onRefresh: _load,
                            child: CustomScrollView(
                              physics: const AlwaysScrollableScrollPhysics(),
                              slivers: [
                                SliverPadding(
                                  padding: const EdgeInsets.fromLTRB(12, 4, 12, 8),
                                  sliver: SliverToBoxAdapter(
                                    child: Row(
                                      children: [
                                        Text('共 ${items.length} 位演员',
                                            style: const TextStyle(fontSize: 13.5, color: kMuted)),
                                        const Spacer(),
                                        if (_selected.isNotEmpty && !_selecting)
                                          TextButton(
                                            onPressed: () => _refreshActors(names: _selected.toList()),
                                            child: Text('刷新已选 ${_selected.length}'),
                                          ),
                                      ],
                                    ),
                                  ),
                                ),
                                SliverPadding(
                                  padding: const EdgeInsets.symmetric(horizontal: 12),
                                  sliver: SliverGrid(
                                    gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(
                                      maxCrossAxisExtent: 135,
                                      mainAxisSpacing: 10,
                                      crossAxisSpacing: 10,
                                      childAspectRatio: 0.72,
                                    ),
                                    delegate: SliverChildBuilderDelegate(
                                      (ctx, i) => _card(shown[i]),
                                      childCount: shown.length,
                                    ),
                                  ),
                                ),
                                if (hasMore)
                                  SliverToBoxAdapter(
                                    child: Padding(
                                      padding: const EdgeInsets.all(14),
                                      child: Center(
                                        child: OutlinedButton(
                                          onPressed: () => setState(() => _visible += 120),
                                          child: Text('加载更多（还有 ${items.length - _visible} 位）'),
                                        ),
                                      ),
                                    ),
                                  ),
                                const SliverToBoxAdapter(child: SizedBox(height: 16)),
                              ],
                            ),
                          ),
          ),
          ],
        ),
      ),
    );
  }
}

/// 演员详情页：大图、资料、标签、外链、作品。
class ActorDetailPage extends StatefulWidget {
  const ActorDetailPage({super.key, required this.api, required this.name});

  final ApiClient api;
  final String name;

  @override
  State<ActorDetailPage> createState() => _ActorDetailPageState();
}

class _ActorDetailPageState extends State<ActorDetailPage> {
  bool _loading = true;
  String _error = '';
  Map<String, dynamic>? _detail;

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
    try {
      final data = await api.get('/api/actor', query: {'name': widget.name});
      if (!mounted) return;
      setState(() {
        _detail = Map<String, dynamic>.from(data as Map);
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

  Future<void> _pickAvatar() async {
    final url = await showDialog<String>(
      context: context,
      builder: (_) => _AvatarPicker(api: api, name: widget.name),
    );
    if (url == null || url.isEmpty) return;
    final res = await guard(
      context,
      () => api.post('/api/actor/avatar', body: {'name': widget.name, 'url': url}),
      loading: '正在设置头像…',
    );
    if (res is Map) {
      final err = (res['error'] ?? '').toString();
      toast(context, err.isNotEmpty ? '已更新本地头像，actor-em 同步失败：$err' : '头像已更新',
          error: err.isNotEmpty);
      await _load();
    }
  }

  Future<void> _refreshOne() async {
    final ok = await confirmDialog(context,
        title: '刷新这位演员', message: '重新刮削「${widget.name}」的档案？', confirmLabel: '刷新');
    if (!ok) return;
    final res = await guard(
      context,
      () => api.post('/api/actors/refresh', body: {'mode': 'incremental', 'only_names': [widget.name]}),
      loading: '正在提交刷新…',
      failPrefix: '刷新失败：',
    );
    if (res != null && mounted) {
      toast(context, '已提交刷新');
    }
  }

  Future<void> _openUrl(String url) async {
    final uri = Uri.tryParse(url);
    if (uri == null) return;
    var ok = false;
    try {
      ok = await launchUrl(uri, mode: LaunchMode.externalApplication);
    } catch (_) {
      ok = false;
    }
    if (!ok && mounted) toast(context, '无法打开链接', error: true);
  }

  String _metaLine() {
    final d = _detail ?? const {};
    final parts = <String>[];
    if ((d['birthday'] ?? '').toString().isNotEmpty) parts.add('生日 ${d['birthday']}');
    if ((d['deathday'] ?? '').toString().isNotEmpty) parts.add('逝世 ${d['deathday']}');
    if ((d['birthplace'] ?? '').toString().isNotEmpty) parts.add(d['birthplace'].toString());
    if (((d['heightCm'] as num?) ?? 0) > 0) parts.add('${d['heightCm']}cm');
    if (((d['weightKg'] as num?) ?? 0) > 0) parts.add('${d['weightKg']}kg');
    if ((d['measurements'] ?? '').toString().isNotEmpty) parts.add(d['measurements'].toString());
    if ((d['cupSize'] ?? '').toString().isNotEmpty) parts.add('${d['cupSize']} 罩杯');
    if ((d['department'] ?? '').toString().isNotEmpty) parts.add(d['department'].toString());
    return parts.join(' · ');
  }

  @override
  Widget build(BuildContext context) {
    final d = _detail ?? const <String, dynamic>{};
    final works = ((d['works'] as List?) ?? const [])
        .whereType<Map>()
        .map((e) => Map<String, dynamic>.from(e))
        .take(60)
        .toList();
    final tags = ((d['tags'] as List?) ?? const []).map((e) => e.toString()).toList();
    final links = ((d['links'] as List?) ?? const [])
        .whereType<Map>()
        .map((e) => Map<String, dynamic>.from(e))
        .toList();
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.name, overflow: TextOverflow.ellipsis),
        actions: [
          IconButton(tooltip: '换头像', onPressed: _loading ? null : _pickAvatar, icon: const Icon(Icons.image_outlined)),
          IconButton(tooltip: '刷新这位', onPressed: _loading ? null : _refreshOne, icon: const Icon(Icons.refresh)),
        ],
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : _error.isNotEmpty
              ? EmptyHint('加载失败：$_error', action: FilledButton(onPressed: _load, child: const Text('重试')))
              : RefreshIndicator(
                  onRefresh: _load,
                  child: ListView(
                    physics: const AlwaysScrollableScrollPhysics(),
                    padding: const EdgeInsets.fromLTRB(12, 8, 12, 24),
                    children: [
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          ClipRRect(
                            borderRadius: BorderRadius.circular(12),
                            child: SizedBox(
                              width: 118,
                              height: 158,
                              child: (d['thumb'] ?? '').toString().isNotEmpty
                                  ? Image.network(
                                      api.actorImage(widget.name, maxWidth: 500, tag: (d['thumbTag'] ?? '').toString()),
                                      fit: BoxFit.cover,
                                      errorBuilder: (_, __, ___) => Container(
                                        color: kPanel2,
                                        alignment: Alignment.center,
                                        child: const Icon(Icons.person, size: 40, color: kMuted),
                                      ),
                                    )
                                  : Container(
                                      color: kPanel2,
                                      alignment: Alignment.center,
                                      child: const Icon(Icons.person, size: 40, color: kMuted),
                                    ),
                            ),
                          ),
                          const SizedBox(width: 12),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(widget.name, style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w800)),
                                if ((d['originalTitle'] ?? '').toString().isNotEmpty) ...[
                                  const SizedBox(height: 2),
                                  Text(d['originalTitle'].toString(), style: const TextStyle(color: kMuted, fontSize: 13.5)),
                                ],
                                const SizedBox(height: 8),
                                if (_metaLine().isNotEmpty)
                                  Text(_metaLine(), style: const TextStyle(fontSize: 13.5, color: kInk2, height: 1.5)),
                                const SizedBox(height: 8),
                                Wrap(
                                  spacing: 6,
                                  runSpacing: 6,
                                  children: [
                                    Chip2('${d['total'] ?? works.length} 部作品', icon: Icons.movie_outlined),
                                    Chip2('${(d['homepage'] ?? '').toString().isNotEmpty ? '有主页' : '无主页'}',
                                        icon: Icons.link, onTap: (d['homepage'] ?? '').toString().isNotEmpty ? () => _openUrl(d['homepage'].toString()) : null),
                                  ],
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                      if ((d['overview'] ?? '').toString().isNotEmpty) ...[
                        const SectionTitle('简介'),
                        Panel(
                          padding: const EdgeInsets.all(12),
                          child: Text(d['overview'].toString(), style: const TextStyle(fontSize: 14.5, height: 1.6, color: kInk2)),
                        ),
                      ],
                      if (tags.isNotEmpty) ...[
                        const SectionTitle('标签'),
                        Wrap(
                          spacing: 8,
                          runSpacing: 8,
                          children: tags.map((t) => Chip2(t)).toList(),
                        ),
                      ],
                      if (links.isNotEmpty) ...[
                        const SectionTitle('外链'),
                        Wrap(
                          spacing: 8,
                          runSpacing: 8,
                          children: links
                              .map((l) => ActionChip(
                                    backgroundColor: kPanel2,
                                    side: const BorderSide(color: kBorder),
                                    label: Text(l['name']?.toString() ?? '链接', style: const TextStyle(fontSize: 13.5)),
                                    avatar: const Icon(Icons.open_in_new, size: 14, color: kMuted),
                                    onPressed: () => _openUrl((l['url'] ?? '').toString()),
                                  ))
                              .toList(),
                        ),
                      ],
                      SectionTitle('作品', sub: '最多显示 60 部'),
                      if (works.isEmpty) const EmptyHint('暂无作品记录', icon: Icons.movie_outlined),
                      ...works.map((w) => Padding(
                            padding: const EdgeInsets.only(bottom: 8),
                            child: Panel(
                              child: Row(
                                children: [
                                  ClipRRect(
                                    borderRadius: BorderRadius.circular(8),
                                    child: SizedBox(
                                      width: 42,
                                      height: 58,
                                      child: (w['poster'] ?? '').toString().isNotEmpty
                                          ? Image.network(
                                              (w['poster'].toString().startsWith('http'))
                                                  ? w['poster'].toString()
                                                  : api.imageUrl(w['poster'].toString()),
                                              fit: BoxFit.cover,
                                              errorBuilder: (_, __, ___) => Container(color: kPanel2, child: const Icon(Icons.movie, size: 18, color: kMuted)),
                                            )
                                          : Container(color: kPanel2, child: const Icon(Icons.movie, size: 18, color: kMuted)),
                                    ),
                                  ),
                                  const SizedBox(width: 10),
                                  Expanded(
                                    child: Column(
                                      crossAxisAlignment: CrossAxisAlignment.start,
                                      children: [
                                        Text(w['title']?.toString() ?? '(无标题)',
                                            maxLines: 2, overflow: TextOverflow.ellipsis,
                                            style: const TextStyle(fontSize: 14.5, fontWeight: FontWeight.w600)),
                                        const SizedBox(height: 3),
                                        Text(
                                          [
                                            if ((w['year'] ?? '').toString().isNotEmpty) '${w['year']}',
                                            if ((w['type'] ?? '').toString().isNotEmpty) '${w['type']}',
                                            if (((w['rating'] as num?) ?? 0) > 0) '★ ${w['rating']}',
                                          ].join(' · '),
                                          style: const TextStyle(fontSize: 12.5, color: kMuted),
                                        ),
                                      ],
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          )),
                    ],
                  ),
                ),
    );
  }
}

/// 头像候选选择器：JavStash / StashDB / gfriends。
class _AvatarPicker extends StatefulWidget {
  const _AvatarPicker({required this.api, required this.name});

  final ApiClient api;
  final String name;

  @override
  State<_AvatarPicker> createState() => _AvatarPickerState();
}

class _AvatarPickerState extends State<_AvatarPicker> {
  bool _loading = true;
  String _error = '';
  List<Map<String, dynamic>> _candidates = [];
  String _current = '';
  final TextEditingController _urlController = TextEditingController();

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _urlController.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = '';
    });
    try {
      final data = await widget.api.get('/api/actor/avatars', query: {'name': widget.name});
      final map = data is Map ? Map<String, dynamic>.from(data) : <String, dynamic>{};
      if (!mounted) return;
      setState(() {
        _candidates = ((map['candidates'] as List?) ?? const [])
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList();
        _current = (map['current'] ?? '').toString();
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

  String _previewUrl(Map<String, dynamic> c) {
    final p = (c['preview'] ?? '').toString();
    final raw = p.isEmpty ? (c['url'] ?? '').toString() : (p.startsWith('http') ? p : widget.api.imageUrl(p));
    if (!raw.startsWith('http://') && !raw.startsWith('https://')) return '';
    return raw;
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
          Expanded(
            child: Text('换头像 · ${widget.name}',
                overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
          ),
          IconButton(onPressed: () => Navigator.of(context).pop(), icon: const Icon(Icons.close)),
        ],
      ),
      contentPadding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
      content: SizedBox(
        width: 380,
        height: 430,
        child: Column(
          children: [
            TextField(
              controller: _urlController,
              decoration: InputDecoration(
                hintText: '粘贴图片 URL',
                suffixIcon: IconButton(
                  tooltip: '使用这个 URL',
                  icon: const Icon(Icons.check),
                  onPressed: () {
                    final u = _urlController.text.trim();
                    if (u.isNotEmpty) Navigator.of(context).pop(u);
                  },
                ),
              ),
            ),
            if (_current.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: Text('当前：$_current', maxLines: 1, overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12.5, color: kMuted)),
                ),
              ),
            const SizedBox(height: 8),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _error.isNotEmpty
                      ? EmptyHint('加载失败：$_error', action: FilledButton(onPressed: _load, child: const Text('重试')))
                      : _candidates.isEmpty
                          ? const EmptyHint('没有可用的头像候选', icon: Icons.image_not_supported_outlined)
                          : ListView.separated(
                              itemCount: _candidates.length,
                              separatorBuilder: (_, __) => const SizedBox(height: 8),
                              itemBuilder: (ctx, i) {
                                final c = _candidates[i];
                                return Material(
                                  color: kPanel2,
                                  borderRadius: BorderRadius.circular(10),
                                  child: InkWell(
                                    borderRadius: BorderRadius.circular(10),
                                    onTap: () => Navigator.of(context).pop((c['url'] ?? '').toString()),
                                    child: Padding(
                                      padding: const EdgeInsets.all(8),
                                      child: Row(
                                        children: [
                                          ClipRRect(
                                            borderRadius: BorderRadius.circular(8),
                                            child: SizedBox(
                                              width: 52,
                                              height: 70,
                                              child: _previewUrl(c).isEmpty
                                                  ? Container(
                                                      color: kPanel,
                                                      alignment: Alignment.center,
                                                      child: const Icon(Icons.broken_image_outlined, size: 20, color: kMuted),
                                                    )
                                                  : Image.network(
                                                      _previewUrl(c),
                                                      fit: BoxFit.cover,
                                                      errorBuilder: (_, __, ___) => Container(
                                                        color: kPanel,
                                                        alignment: Alignment.center,
                                                        child: const Icon(Icons.broken_image_outlined, size: 20, color: kMuted),
                                                      ),
                                                    ),
                                            ),
                                          ),
                                          const SizedBox(width: 10),
                                          Expanded(
                                            child: Column(
                                              crossAxisAlignment: CrossAxisAlignment.start,
                                              children: [
                                                Text(c['site']?.toString() ?? '候选',
                                                    style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14.5)),
                                                const SizedBox(height: 3),
                                                Text(c['url']?.toString() ?? '',
                                                    maxLines: 2, overflow: TextOverflow.ellipsis,
                                                    style: const TextStyle(fontSize: 12.5, color: kMuted)),
                                              ],
                                            ),
                                          ),
                                          const Icon(Icons.chevron_right, color: kMuted),
                                        ],
                                      ),
                                    ),
                                  ),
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
