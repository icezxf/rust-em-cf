import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'api.dart';
import 'pages/actors_page.dart';
import 'pages/scrape_page.dart';
import 'pages/settings_page.dart';
import 'theme.dart';
import 'ui.dart';

export 'theme.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  // 状态栏/系统导航栏与深色界面同色，避免边缘出现一条亮色带（emil mobile-native 的「状态栏颜色不匹配」）。
  SystemChrome.setSystemUIOverlayStyle(const SystemUiOverlayStyle(
    statusBarColor: Colors.transparent,
    statusBarIconBrightness: Brightness.light,
    statusBarBrightness: Brightness.dark,
    systemNavigationBarColor: kPanel,
    systemNavigationBarDividerColor: kBorder,
    systemNavigationBarIconBrightness: Brightness.light,
  ));
  runApp(const RustEmApp());
}

class RustEmApp extends StatelessWidget {
  const RustEmApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Rust-Em 管理',
      debugShowCheckedModeBanner: false,
      theme: buildTheme(),
      home: const RootPage(),
    );
  }
}

/// 记住服务器地址、登录 token 和管理员用户名；启动时校验旧会话。
class RootPage extends StatefulWidget {
  const RootPage({super.key});

  @override
  State<RootPage> createState() => _RootPageState();
}

class _RootPageState extends State<RootPage> {
  final SharedPreferencesAsync _prefs = SharedPreferencesAsync();
  bool _loading = true;
  String _server = '';
  String _token = '';
  String _username = '';

  @override
  void initState() {
    super.initState();
    _restoreSession();
  }

  Future<void> _restoreSession() async {
    final server = await _prefs.getString('server') ?? '';
    var token = await _prefs.getString('token') ?? '';
    final username = await _prefs.getString('username') ?? '';
    if (token.isNotEmpty && server.isNotEmpty) {
      final valid = await _validateSession(server, token);
      if (valid == false) {
        token = '';
        await _prefs.remove('token');
      }
    }
    if (!mounted) return;
    setState(() {
      _server = server;
      _token = token;
      _username = username;
      _loading = false;
    });
  }

  /// 启动时用 token 请求 /api/config 校验；网络暂时不可用返回 null，
  /// 只清除明确 401/403 的会话，避免弱网把用户踢回登录页。
  Future<bool?> _validateSession(String server, String token) async {
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 15);
    try {
      final request = await client
          .getUrl(Uri.parse('$server/api/config'))
          .timeout(const Duration(seconds: 20));
      request.headers.set(HttpHeaders.authorizationHeader, 'Bearer $token');
      request.headers.set(HttpHeaders.acceptHeader, 'application/json');
      final response = await request.close().timeout(const Duration(seconds: 20));
      await response.drain<void>();
      if (response.statusCode == 401 || response.statusCode == 403) return false;
      return true;
    } catch (_) {
      return null;
    } finally {
      client.close(force: true);
    }
  }

  Future<void> _onLoggedIn(String server, String token, String username) async {
    await _prefs.setString('server', server);
    await _prefs.setString('token', token);
    await _prefs.setString('username', username);
    if (!mounted) return;
    setState(() {
      _server = server;
      _token = token;
      _username = username;
    });
  }

  Future<void> _onLogout({String? message}) async {
    await _prefs.remove('token');
    if (!mounted) return;
    setState(() {
      _token = '';
    });
    if (message != null && message.isNotEmpty) {
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(message)));
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) {
      return const Scaffold(
        body: Center(child: CircularProgressIndicator()),
      );
    }
    if (_token.isNotEmpty) {
      return MainShell(
        key: ValueKey('$_server|$_token'),
        server: _server,
        token: _token,
        username: _username,
        onLogout: _onLogout,
        onSessionLost: () => _onLogout(message: '会话已失效，请重新登录'),
      );
    }
    return LoginPage(
      initialServer: _server,
      initialUsername: _username,
      onLoggedIn: _onLoggedIn,
    );
  }
}

/// 登录后的主框架：演员 / 刮削 / 设置 三个底部页签。
class MainShell extends StatefulWidget {
  const MainShell({
    super.key,
    required this.server,
    required this.token,
    required this.username,
    required this.onLogout,
    required this.onSessionLost,
  });

  final String server;
  final String token;
  final String username;
  final Future<void> Function({String? message}) onLogout;
  final Future<void> Function() onSessionLost;

  @override
  State<MainShell> createState() => _MainShellState();
}

class _MainShellState extends State<MainShell> {
  late final ApiClient _api;
  int _tab = 0;

  @override
  void initState() {
    super.initState();
    _api = ApiClient(
      server: widget.server,
      token: widget.token,
      onUnauthorized: () {
        widget.onSessionLost();
      },
    );
  }

  /// 手机铺满；平板/横屏时内容居中并限制宽度，避免一行拉得过长。
  Widget _page(Widget child) => Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 760),
          child: child,
        ),
      );

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: PageBackground(
        child: IndexedStack(
        index: _tab,
        children: [
          _page(ActorsPage(api: _api)),
          _page(ScrapePage(api: _api)),
          _page(SettingsPage(
            api: _api,
            username: widget.username,
            server: widget.server,
            onLogout: widget.onLogout,
            onSessionLost: widget.onSessionLost,
          )),
        ],
        ),
      ),
      bottomNavigationBar: DecoratedBox(
        decoration: const BoxDecoration(
          border: Border(top: BorderSide(color: kBorder)),
        ),
        child: NavigationBar(
        selectedIndex: _tab,
        onDestinationSelected: (i) {
          if (i != _tab) HapticFeedback.selectionClick();
          setState(() => _tab = i);
        },
        height: 64,
        destinations: const [
          NavigationDestination(
            icon: Icon(Icons.people_alt_outlined),
            selectedIcon: Icon(Icons.people_alt),
            label: '演员',
          ),
          NavigationDestination(
            icon: Icon(Icons.auto_fix_high_outlined),
            selectedIcon: Icon(Icons.auto_fix_high),
            label: '刮削',
          ),
          NavigationDestination(
            icon: Icon(Icons.settings_outlined),
            selectedIcon: Icon(Icons.settings),
            label: '设置',
          ),
        ],
        ),
      ),
    );
  }
}

class LoginPage extends StatefulWidget {
  const LoginPage({
    super.key,
    required this.initialServer,
    required this.initialUsername,
    required this.onLoggedIn,
  });

  final String initialServer;
  final String initialUsername;
  final Future<void> Function(String server, String token, String username) onLoggedIn;

  @override
  State<LoginPage> createState() => _LoginPageState();
}

class _LoginPageState extends State<LoginPage> {
  final GlobalKey<FormState> _formKey = GlobalKey<FormState>();
  late final TextEditingController _serverController;
  late final TextEditingController _usernameController;
  final TextEditingController _passwordController = TextEditingController();
  bool _busy = false;
  bool _obscure = true;
  String _error = '';

  @override
  void initState() {
    super.initState();
    _serverController = TextEditingController(text: widget.initialServer);
    _usernameController = TextEditingController(text: widget.initialUsername);
  }

  @override
  void dispose() {
    _serverController.dispose();
    _usernameController.dispose();
    _passwordController.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_busy) return;
    if (!(_formKey.currentState?.validate() ?? false)) return;
    final server = normalizeServer(_serverController.text);
    if (server == null) return;
    setState(() {
      _busy = true;
      _error = '';
    });
    try {
      final result = await apiLogin(
        server,
        _usernameController.text.trim(),
        _passwordController.text,
      );
      if (!mounted) return;
      await widget.onLoggedIn(server, result.token, result.username);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e is ApiException ? e.message : '登录失败：$e';
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: Container(
        decoration: BoxDecoration(
          gradient: RadialGradient(
            center: const Alignment(0, -1.15),
            radius: 1.2,
            colors: [kAccent.withValues(alpha: 0.16), kBg],
            stops: const [0, 0.62],
          ),
        ),
        child: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(24, 28, 24, 32),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 420),
              child: Form(
                key: _formKey,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Center(
                      child: Container(
                        width: 68,
                        height: 68,
                        decoration: BoxDecoration(
                          gradient: LinearGradient(
                            begin: Alignment.topLeft,
                            end: Alignment.bottomRight,
                            colors: [kAccent.withValues(alpha: 0.22), kAccent.withValues(alpha: 0.05)],
                          ),
                          borderRadius: BorderRadius.circular(22),
                          border: Border.all(color: kAccent.withValues(alpha: 0.32)),
                        ),
                        child: const Icon(Icons.play_circle_fill_rounded, size: 38, color: kAccent),
                      ),
                    ),
                    const SizedBox(height: 18),
                    const Text(
                      'Rust-Em 管理',
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 26, fontWeight: FontWeight.w800, letterSpacing: -0.3, color: kInk),
                    ),
                    const SizedBox(height: 6),
                    const Text(
                      '连接你的 Rust-Em CF 服务器',
                      textAlign: TextAlign.center,
                      style: TextStyle(color: kMuted, fontSize: 14.5),
                    ),
                    const SizedBox(height: 30),
                    TextFormField(
                      controller: _serverController,
                      keyboardType: TextInputType.url,
                      autocorrect: false,
                      textInputAction: TextInputAction.next,
                      decoration: const InputDecoration(
                        labelText: '服务器地址',
                        hintText: 'https://your-server.example.com',
                        prefixIcon: Icon(Icons.dns_outlined),
                        helperText: '不带协议时默认 https://',
                      ),
                      validator: (v) =>
                          normalizeServer(v ?? '') == null ? '请输入有效的服务器地址' : null,
                    ),
                    const SizedBox(height: 12),
                    TextFormField(
                      controller: _usernameController,
                      autocorrect: false,
                      textInputAction: TextInputAction.next,
                      decoration: const InputDecoration(
                        labelText: '管理员用户名',
                        prefixIcon: Icon(Icons.person_outline),
                      ),
                      validator: (v) =>
                          (v ?? '').trim().isEmpty ? '请输入用户名' : null,
                    ),
                    const SizedBox(height: 12),
                    TextFormField(
                      controller: _passwordController,
                      obscureText: _obscure,
                      textInputAction: TextInputAction.done,
                      onFieldSubmitted: (_) => _submit(),
                      decoration: InputDecoration(
                        labelText: '密码',
                        prefixIcon: const Icon(Icons.lock_outline),
                        suffixIcon: IconButton(
                          tooltip: _obscure ? '显示密码' : '隐藏密码',
                          icon: Icon(_obscure
                              ? Icons.visibility_outlined
                              : Icons.visibility_off_outlined),
                          onPressed: () => setState(() => _obscure = !_obscure),
                        ),
                      ),
                      validator: (v) =>
                          (v ?? '').isEmpty ? '请输入密码' : null,
                    ),
                    if (_error.isNotEmpty) ...[
                      const SizedBox(height: 14),
                      Container(
                        padding: const EdgeInsets.symmetric(
                            horizontal: 12, vertical: 10),
                        decoration: BoxDecoration(
                          color: kDanger.withValues(alpha: 0.10),
                          borderRadius: BorderRadius.circular(12),
                          border: Border.all(
                              color: kDanger.withValues(alpha: 0.38)),
                        ),
                        child: Row(
                          children: [
                            const Icon(Icons.error_outline,
                                color: kDanger, size: 18),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(_error,
                                  style: const TextStyle(color: kDanger, fontSize: 13.5)),
                            ),
                          ],
                        ),
                      ),
                    ],
                    const SizedBox(height: 22),
                    SizedBox(
                      height: 50,
                      child: FilledButton(
                        onPressed: _busy ? null : _submit,
                        style: FilledButton.styleFrom(
                          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                        ),
                        child: _busy
                            ? const SizedBox(
                                width: 20,
                                height: 20,
                                child: CircularProgressIndicator(strokeWidth: 2),
                              )
                            : const Text('登录', style: TextStyle(fontSize: 16)),
                      ),
                    ),
                    const SizedBox(height: 14),
                    const Text(
                      '仅管理员账号可登录管理端；密码不会保存在设备上。',
                      textAlign: TextAlign.center,
                      style: TextStyle(color: kMuted, fontSize: 13.5),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
        ),
      ),
    );
  }
}
