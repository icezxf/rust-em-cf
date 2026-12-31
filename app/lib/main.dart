import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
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
      home: const WebAdminPage(),
    );
  }
}

class WebAdminPage extends StatefulWidget {
  const WebAdminPage({super.key});

  @override
  State<WebAdminPage> createState() => _WebAdminPageState();
}

class _WebAdminPageState extends State<WebAdminPage> {
  /// 直接在网页地址上带 #actors：网页端登录后会按 hash 打开演员页。
  static const String _homeUrl = 'https://re.icefire000.eu.org/#actors';
  static const Color _bg = Color(0xFF0F1115);

  late final WebViewController _controller;
  int _progress = 0;
  bool _loading = true;
  bool _failed = false;
  String _error = '';

  @override
  void initState() {
    super.initState();
    _controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setBackgroundColor(_bg);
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
          await _injectAppTweaks();
        },
        onWebResourceError: (WebResourceError error) {
          // 只对主页面报错，子资源（图片等）失败仍由网页自己兜底。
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
          if (uri.scheme == 'http' || uri.scheme == 'https') {
            return NavigationDecision.navigate;
          }
          return NavigationDecision.prevent;
        },
      ),
    );
    _controller.loadRequest(Uri.parse(_homeUrl));
  }

  /// App 独立于网页源码：不改网页，只在 App 的 WebView 里注入 CSS/JS。
  /// - 隐藏底部/侧边栏的「电影」「剧集」入口
  /// - 登录后若仍落在电影/剧集页，自动切到演员页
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

  var current = document.querySelector('section[data-page].visible');
  if (current && (current.dataset.page === 'movies' || current.dataset.page === 'tvshows')
      && typeof window.switchPage === 'function') {
    window.switchPage('actors');
  }
})();
''');
    } catch (_) {
      // 网页还没登录/还没初始化时注入失败，下次 onPageFinished 会再试。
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
