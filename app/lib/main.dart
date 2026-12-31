import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:webview_flutter/webview_flutter.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const RustEmApp());
}

class RustEmApp extends StatelessWidget {
  const RustEmApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Rust-Em 管理',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        brightness: Brightness.dark,
        scaffoldBackgroundColor: const Color(0xFF0F1115),
        colorScheme: ColorScheme.fromSeed(
          seedColor: const Color(0xFF38BDF8),
          brightness: Brightness.dark,
        ),
        useMaterial3: true,
      ),
      home: const RootPage(),
    );
  }
}

/// 记住服务器地址、登录 token 和管理员用户名。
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
  String _password = '';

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

  /// 启动时先用 token 请求 /api/config 校验；网络暂时不可用返回 null，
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
      final body = await response
          .transform(utf8.decoder)
          .join()
          .timeout(const Duration(seconds: 20));
      if (response.statusCode == 401 || response.statusCode == 403) return false;
      if (response.statusCode != 200) return null;
      final decoded = jsonDecode(body);
      if (decoded is Map && decoded['user'] is Map) {
        return (decoded['user'] as Map)['isAdmin'] == true;
      }
      return null;
    } catch (_) {
      return null;
    } finally {
      client.close(force: true);
    }
  }

  Future<void> _onLoggedIn(String server, String token, String username, String password) async {
    await _prefs.setString('server', server);
    await _prefs.setString('token', token);
    await _prefs.setString('username', username);
    if (!mounted) return;
    setState(() {
      _server = server;
      _token = token;
      _username = username;
      _password = password; // 只放内存，不写盘
    });
  }

  Future<void> _onLogout() async {
    await _prefs.remove('token');
    if (!mounted) return;
    setState(() {
      _token = '';
      _password = '';
    });
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) {
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    }
    if (_token.isNotEmpty && _server.isNotEmpty) {
      return WebAdminPage(
        server: _server,
        token: _token,
        username: _username,
        password: _password,
        onLogout: _onLogout,
      );
    }
    return LoginPage(
      initialServer: _server,
      initialUsername: _username,
      onLoggedIn: _onLoggedIn,
    );
  }
}

class _LoginError implements Exception {
  const _LoginError(this.message);

  final String message;

  @override
  String toString() => message;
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
  final Future<void> Function(String server, String token, String username, String password) onLoggedIn;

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

  /// 允许用户输入 `host`、`host:port` 或完整 URL；没写协议默认 https。
  String? _normalizeServer(String input) {
    var s = input.trim();
    if (s.isEmpty) return null;
    if (!RegExp(r'^[a-zA-Z][a-zA-Z0-9+.-]*://').hasMatch(s)) {
      s = 'https://$s';
    }
    final uri = Uri.tryParse(s);
    if (uri == null || uri.host.isEmpty) return null;
    if (uri.scheme != 'http' && uri.scheme != 'https') return null;
    final port = uri.hasPort ? ':${uri.port}' : '';
    return '${uri.scheme}://${uri.host}$port';
  }

  Future<({String token, String username})> _login(
    String server,
    String username,
    String password,
  ) async {
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 15);
    try {
      final request = await client
          .postUrl(Uri.parse('$server/api/login'))
          .timeout(const Duration(seconds: 20));
      request.headers.contentType = ContentType.json;
      request.headers.set(HttpHeaders.acceptHeader, 'application/json');
      request.write(jsonEncode({'username': username, 'password': password}));
      final response = await request.close().timeout(const Duration(seconds: 20));
      final body = await response
          .transform(utf8.decoder)
          .join()
          .timeout(const Duration(seconds: 20));

      Map<String, dynamic> data = {};
      try {
        final decoded = jsonDecode(body);
        if (decoded is Map<String, dynamic>) data = decoded;
      } catch (_) {
        // 服务端返回了 HTML 错误页 / 非 JSON，下面按 HTTP 状态报更友好的错。
      }

      if (response.statusCode != 200) {
        final msg = (data['error'] ?? data['message'] ?? '').toString();
        throw _LoginError(msg.isNotEmpty ? msg : '登录失败（HTTP ${response.statusCode}）');
      }
      final token = data['token'];
      final user = data['user'];
      if (token is! String || token.isEmpty || user is! Map || user['isAdmin'] != true) {
        throw const _LoginError('仅管理员账号可以登录');
      }
      return (token: token, username: (user['username'] ?? username).toString());
    } on SocketException {
      throw const _LoginError('连接失败，请检查服务器地址和网络');
    } on TimeoutException {
      throw const _LoginError('连接超时，请检查服务器地址和网络');
    } on HandshakeException {
      throw const _LoginError('HTTPS 证书校验失败，请检查服务器地址');
    } on HttpException catch (e) {
      throw _LoginError('网络错误：${e.message}');
    } finally {
      client.close(force: true);
    }
  }

  Future<void> _submit() async {
    if (_busy) return;
    if (!(_formKey.currentState?.validate() ?? false)) return;
    final server = _normalizeServer(_serverController.text);
    if (server == null) return;
    setState(() {
      _busy = true;
      _error = '';
    });
    try {
      final result = await _login(
        server,
        _usernameController.text.trim(),
        _passwordController.text,
      );
      if (!mounted) return;
      await widget.onLoggedIn(server, result.token, result.username, _passwordController.text);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e is _LoginError ? e.message : '登录失败：$e';
      });
    } finally {
      if (mounted) {
        setState(() {
          _busy = false;
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Scaffold(
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 420),
              child: Form(
                key: _formKey,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    const Icon(Icons.play_circle_fill_rounded, size: 56, color: Color(0xFF38BDF8)),
                    const SizedBox(height: 12),
                    Text(
                      'Rust-Em 管理',
                      textAlign: TextAlign.center,
                      style: theme.textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.w700),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      '连接你的 Rust-Em CF 服务器',
                      textAlign: TextAlign.center,
                      style: TextStyle(color: theme.colorScheme.onSurfaceVariant),
                    ),
                    const SizedBox(height: 28),
                    TextFormField(
                      controller: _serverController,
                      keyboardType: TextInputType.url,
                      autocorrect: false,
                      textInputAction: TextInputAction.next,
                      decoration: const InputDecoration(
                        labelText: '服务器地址',
                        hintText: 'https://your-server.example.com',
                        prefixIcon: Icon(Icons.dns_outlined),
                        border: OutlineInputBorder(),
                        helperText: '不带协议时默认 https://',
                      ),
                      validator: (v) => _normalizeServer(v ?? '') == null ? '请输入有效的服务器地址' : null,
                    ),
                    const SizedBox(height: 16),
                    TextFormField(
                      controller: _usernameController,
                      textInputAction: TextInputAction.next,
                      decoration: const InputDecoration(
                        labelText: '用户名',
                        prefixIcon: Icon(Icons.person_outline),
                        border: OutlineInputBorder(),
                      ),
                      validator: (v) => (v ?? '').trim().isEmpty ? '请输入用户名' : null,
                    ),
                    const SizedBox(height: 16),
                    TextFormField(
                      controller: _passwordController,
                      obscureText: _obscure,
                      onFieldSubmitted: (_) => _submit(),
                      decoration: InputDecoration(
                        labelText: '密码',
                        prefixIcon: const Icon(Icons.lock_outline),
                        border: const OutlineInputBorder(),
                        suffixIcon: IconButton(
                          onPressed: () => setState(() => _obscure = !_obscure),
                          icon: Icon(_obscure ? Icons.visibility_outlined : Icons.visibility_off_outlined),
                        ),
                      ),
                      validator: (v) => (v ?? '').isEmpty ? '请输入密码' : null,
                    ),
                    if (_error.isNotEmpty) ...[
                      const SizedBox(height: 12),
                      Text(
                        _error,
                        textAlign: TextAlign.center,
                        style: TextStyle(color: theme.colorScheme.error, fontSize: 13),
                      ),
                    ],
                    const SizedBox(height: 20),
                    FilledButton(
                      onPressed: _busy ? null : _submit,
                      style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(48)),
                      child: _busy
                          ? const SizedBox(
                              width: 20,
                              height: 20,
                              child: CircularProgressIndicator(strokeWidth: 2),
                            )
                          : const Text('登录'),
                    ),
                    const SizedBox(height: 12),
                    Text(
                      '使用管理端的用户名和密码；仅管理员账号可登录。',
                      textAlign: TextAlign.center,
                      style: TextStyle(color: theme.colorScheme.onSurfaceVariant, fontSize: 12),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class WebAdminPage extends StatefulWidget {
  const WebAdminPage({
    super.key,
    required this.server,
    required this.token,
    required this.username,
    required this.password,
    required this.onLogout,
  });

  final String server;
  final String token;
  final String username;
  final String password;
  final Future<void> Function() onLogout;

  @override
  State<WebAdminPage> createState() => _WebAdminPageState();
}

class _WebAdminPageState extends State<WebAdminPage> {
  static const Color _bg = Color(0xFF0F1115);

  late final WebViewController _controller;
  late final Uri _serverUri;
  late final String _homeUrl;
  int _progress = 0;
  bool _loading = true;
  bool _failed = false;
  bool _sessionSynced = false;
  String _error = '';

  @override
  void initState() {
    super.initState();
    _serverUri = Uri.parse(widget.server);
    _homeUrl = '${widget.server}/#actors';
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(_bg)
      ..addJavaScriptChannel('AppBridge', onMessageReceived: _onJsMessage);
    _controller.setNavigationDelegate(
      NavigationDelegate(
        onProgress: (int progress) {
          if (!mounted) return;
          setState(() {
            _progress = progress;
            _loading = progress < 100;
          });
        },
        onPageStarted: (String url) {
          if (!mounted) return;
          setState(() {
            _failed = false;
            _error = '';
          });
        },
        onPageFinished: (String url) async {
          if (mounted) {
            setState(() {
              _progress = 100;
              _loading = false;
            });
          }
          final uri = Uri.tryParse(url);
          if (uri == null || !_sameServer(uri)) return;
          if (!_sessionSynced) {
            _sessionSynced = true;
            await _injectWebTokenAndReload();
            return;
          }
          await _injectAppTweaks();
          if (widget.password.isNotEmpty) {
            await _scheduleWebLoginFallback();
          }
        },
        onWebResourceError: (WebResourceError error) {
          if (error.isForMainFrame == false) return;
          if (!mounted) return;
          setState(() {
            _failed = true;
            _error = error.description;
          });
        },
        onNavigationRequest: (NavigationRequest request) {
          final uri = Uri.tryParse(request.url);
          if (uri == null) return NavigationDecision.prevent;
          if (_sameServer(uri)) return NavigationDecision.navigate;
          return NavigationDecision.prevent;
        },
      ),
    );
    _controller.loadRequest(Uri.parse(_homeUrl));
  }

  bool _sameServer(Uri uri) {
    // 允许 http→https 之类的同主机重定向；只拦截跳到其它网站。
    return (uri.scheme == 'http' || uri.scheme == 'https')
        && uri.host.toLowerCase() == _serverUri.host.toLowerCase();
  }

  void _onJsMessage(JavaScriptMessage message) {
    if (message.message == 'webLogout') {
      widget.onLogout();
    }
  }

  /// 原生登录拿到 token 后，注入网页的 localStorage；网页自己的登录态
  /// 存在 `cfem_token`。在同一个 JS 脚本里 setItem 后立即 location.reload()，
  /// 保证顺序（避免 Dart 侧 setItem 还没真正执行就 reload 的竞态）。
  Future<void> _injectWebTokenAndReload() async {
    try {
      await _controller.runJavaScript(
        'localStorage.setItem("cfem_token", ${jsonEncode(widget.token)}); window.location.reload();',
      );
    } catch (_) {
      // 注入失败时退回一次 Dart reload；随后若网页仍停在登录页，
      // 有密码时会走 _scheduleWebLoginFallback 兜底。
      try { await _controller.reload(); } catch (_) {}
    }
  }

  /// App 独立于网页源码：只在 WebView 里注入 CSS/JS，不改网页。
  /// - 隐藏电影/剧集入口
  /// - 网页端自己登出/会话失效时，通知 Flutter 回到原生登录页
  Future<void> _injectAppTweaks() async {
    try {
      await _controller.runJavaScript(r'''
(function () {
  var css = '[data-nav="movies"],[data-nav="tvshows"]{display:none !important;}';
  var style = document.getElementById('dsh-app-hide-nav');
  if (!style) {
    style = document.createElement('style');
    style.id = 'dsh-app-hide-nav';
    (document.head || document.documentElement).appendChild(style);
  }
  style.textContent = css;

  var login = document.getElementById('login');
  var app = document.getElementById('app');
  function loginVisible() {
    return !!(login && !login.classList.contains('hidden'));
  }
  function notifyLogout() {
    if (window.__dshAppLogoutNotified) return;
    window.__dshAppLogoutNotified = true;
    try {
      if (window.AppBridge && window.AppBridge.postMessage) {
        window.AppBridge.postMessage('webLogout');
      }
    } catch (e) {}
  }
  // 网页启动时登录页先显示，异步 /api/config 校验通过后才隐藏；
  // 只有「网页主界面已经出现过（登录页隐藏过）」之后，再出现登录页才算真的登出。
  if (window.__dshAppWatch) return;
  window.__dshAppWatch = true;
  var appShown = !loginVisible();
  var obs = new MutationObserver(function () {
    if (!loginVisible()) {
      appShown = true;
      return;
    }
    if (appShown) notifyLogout();
  });
  if (login) obs.observe(login, { attributes: true, attributeFilter: ['class', 'style'] });
  if (app) obs.observe(app, { attributes: true, attributeFilter: ['class', 'style'] });
})();
''');
    } catch (_) {
      // 网页还没初始化完时下次 onPageFinished 会再注入。
    }
  }

  /// 兜底：如果 localStorage 注入因 WebView 时序没生效，网页仍停在登录页，
  /// 就用原生登录时拿到的同一组账号密码自动填一次网页登录表单。
  /// 密码只在内存里，不落盘；只在本次登录后的 WebView 中执行。
  Future<void> _scheduleWebLoginFallback() async {
    final userJs = jsonEncode(widget.username);
    final passJs = jsonEncode(widget.password);
    try {
      final script = r'''
(function () {
  if (window.__dshAppWebLoginScheduled) return;
  window.__dshAppWebLoginScheduled = true;
  var login = document.getElementById('login');
  function loginVisible() {
    return !!(login && !login.classList.contains('hidden'));
  }
  if (!loginVisible()) return;
  setTimeout(function () {
    if (!loginVisible() || window.__dshAppWebLoginTried) return;
    var u = document.getElementById('username');
    var p = document.getElementById('password');
    var b = document.getElementById('login-btn');
    if (!u || !p || !b) return;
    window.__dshAppWebLoginTried = true;
    u.value = __DART_USER__;
    p.value = __DART_PASS__;
    b.click();
  }, 1500);
})();
'''.replaceAll('__DART_USER__', userJs).replaceAll('__DART_PASS__', passJs);
      await _controller.runJavaScript(script);
    } catch (_) {
      // ignore
    }
  }

  Future<void> _handleBack() async {
    if (await _controller.canGoBack()) {
      await _controller.goBack();
    } else {
      await SystemNavigator.pop();
    }
  }

  void _retry() {
    setState(() {
      _failed = false;
      _error = '';
      _loading = true;
      _progress = 0;
      _sessionSynced = false;
    });
    _controller.loadRequest(Uri.parse(_homeUrl));
  }

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: false,
      onPopInvokedWithResult: (bool didPop, Object? result) {
        if (didPop) return;
        _handleBack();
      },
      child: Scaffold(
        backgroundColor: _bg,
        body: SafeArea(
          top: true,
          bottom: false,
          child: Stack(
            children: [
              if (_failed)
                _ErrorView(
                  message: _error.isEmpty ? '无法加载管理页面' : _error,
                  onRetry: _retry,
                )
              else
                WebViewWidget(controller: _controller),
              if (_loading && !_failed)
                Positioned(
                  top: 0,
                  left: 0,
                  right: 0,
                  child: LinearProgressIndicator(
                    minHeight: 2,
                    value: (_progress > 0 && _progress < 100) ? _progress / 100 : null,
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

class _ErrorView extends StatelessWidget {
  const _ErrorView({required this.message, required this.onRetry});

  final String message;
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(Icons.cloud_off_rounded, size: 44, color: Color(0xFF8B98AB)),
            const SizedBox(height: 12),
            const Text('加载失败', style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600)),
            const SizedBox(height: 8),
            Text(
              message,
              textAlign: TextAlign.center,
              style: const TextStyle(color: Color(0xFF8B98AB), fontSize: 13),
            ),
            const SizedBox(height: 16),
            FilledButton(onPressed: onRetry, child: const Text('重试')),
          ],
        ),
      ),
    );
  }
}
