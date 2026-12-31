import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:http/http.dart' as http;

/// 业务/网络错误，`message` 可直接展示给用户。
class ApiException implements Exception {
  ApiException(this.message, [this.status]);

  final String message;
  final int? status;

  @override
  String toString() => message;
}

/// 允许用户输入 `host`、`host:port` 或完整 URL；没写协议默认 https。
String? normalizeServer(String input) {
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

({String token, String username}) _parseLogin(Map<String, dynamic> data) {
  final token = data['token'];
  final user = data['user'];
  if (token is! String ||
      token.isEmpty ||
      user is! Map ||
      user['isAdmin'] != true) {
    throw ApiException('仅管理员账号可以登录');
  }
  return (token: token, username: (user['username'] ?? '').toString());
}

/// 原生登录：POST {server}/api/login，仅允许管理员。
Future<({String token, String username})> apiLogin(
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
      // 服务端返回 HTML 错误页等情况，下面按状态码报错。
    }

    if (response.statusCode != 200) {
      final msg = (data['error'] ?? data['message'] ?? '').toString();
      throw ApiException(
          msg.isNotEmpty ? msg : '登录失败（HTTP ${response.statusCode}）');
    }
    final parsed = _parseLogin(data);
    final name = (data['user'] is Map && data['user']['username'] != null)
        ? data['user']['username'].toString()
        : username;
    return (token: parsed.token, username: name.isEmpty ? username : name);
  } on SocketException {
    throw ApiException('连接失败，请检查服务器地址和网络');
  } on TimeoutException {
    throw ApiException('连接超时，请检查服务器地址和网络');
  } on HandshakeException {
    throw ApiException('HTTPS 证书校验失败，请检查服务器地址');
  } on HttpException catch (e) {
    throw ApiException('网络错误：${e.message}');
  } finally {
    client.close(force: true);
  }
}

/// 复用现有 `/api/*`、`/emby/*` 接口的客户端。
class ApiClient {
  ApiClient({required this.server, required this.token, this.onUnauthorized});

  final String server;
  String token;
  final void Function()? onUnauthorized;
  bool _unauthorizedNotified = false;

  Uri uri(String path, [Map<String, String?>? query]) {
    final q = <String, String>{};
    query?.forEach((k, v) {
      if (v != null && v.isNotEmpty) q[k] = v;
    });
    final base = Uri.parse('$server$path');
    final merged = <String, String>{...base.queryParameters, ...q};
    return base.replace(queryParameters: merged.isEmpty ? null : merged);
  }

  Map<String, String> get headers => {
        'Authorization': 'Bearer $token',
        'Accept': 'application/json',
      };

  void _notifyUnauthorized() {
    if (_unauthorizedNotified) return;
    _unauthorizedNotified = true;
    onUnauthorized?.call();
  }

  Future<dynamic> send(
    String method,
    String path, {
    Object? body,
    Map<String, String?>? query,
    Duration timeout = const Duration(seconds: 25),
    bool bodyErrorIsFailure = false,
  }) async {
    final client = http.Client();
    try {
      final request = http.Request(method, uri(path, query))
        ..headers.addAll(headers);
      if (body != null) {
        request.headers['Content-Type'] = 'application/json';
        request.body = jsonEncode(body);
      }
      final streamed = await client.send(request).timeout(timeout);
      final response = await http.Response.fromStream(streamed).timeout(timeout);
      dynamic data;
      if (response.body.isNotEmpty) {
        try {
          data = jsonDecode(response.body);
        } catch (_) {
          // 非 JSON 响应按状态码处理。
        }
      }
      if (response.statusCode == 401 || response.statusCode == 403) {
        _notifyUnauthorized();
        throw ApiException('会话已失效，请重新登录', response.statusCode);
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        String? msg;
        if (data is Map) {
          msg = (data['error'] ?? data['message'])?.toString();
        }
        throw ApiException(
          (msg != null && msg.isNotEmpty)
              ? msg
              : 'HTTP ${response.statusCode}',
          response.statusCode,
        );
      }
      if (bodyErrorIsFailure &&
          data is Map &&
          data['error'] != null &&
          data['error'].toString().isNotEmpty) {
        throw ApiException(data['error'].toString());
      }
      return data;
    } on ApiException {
      rethrow;
    } on TimeoutException {
      throw ApiException('请求超时，请检查网络');
    } on SocketException {
      throw ApiException('连接失败，请检查服务器地址和网络');
    } on HandshakeException {
      throw ApiException('HTTPS 证书校验失败，请检查服务器地址');
    } on http.ClientException catch (e) {
      throw ApiException('网络错误：${e.message}');
    } on FormatException catch (e) {
      throw ApiException('响应格式错误：${e.message}');
    } finally {
      client.close();
    }
  }

  Future<dynamic> get(
    String path, {
    Map<String, String?>? query,
    Duration timeout = const Duration(seconds: 25),
    bool bodyErrorIsFailure = false,
  }) =>
      send('GET', path,
          query: query,
          timeout: timeout,
          bodyErrorIsFailure: bodyErrorIsFailure);

  Future<dynamic> post(
    String path, {
    Object? body,
    Map<String, String?>? query,
    Duration timeout = const Duration(seconds: 25),
    bool bodyErrorIsFailure = false,
  }) =>
      send('POST', path,
          body: body ?? const {},
          query: query,
          timeout: timeout,
          bodyErrorIsFailure: bodyErrorIsFailure);

  Future<dynamic> put(String path, {Object? body, Map<String, String?>? query}) =>
      send('PUT', path, body: body ?? const {}, query: query);

  Future<dynamic> delete(
    String path, {
    Map<String, String?>? query,
    Duration timeout = const Duration(seconds: 25),
    bool bodyErrorIsFailure = false,
  }) =>
      send('DELETE', path,
          query: query,
          timeout: timeout,
          bodyErrorIsFailure: bodyErrorIsFailure);

  /// 站内图片地址（演员头像等），带 `api_key` 便于 `<img>` 直接访问。
  String imageUrl(String path, [Map<String, String?>? query]) {
    final q = <String, String?>{...?query, 'api_key': token};
    return uri(path, q).toString();
  }

  String actorImage(String name, {int maxWidth = 240, String? tag}) {
    final encoded = Uri.encodeComponent(name);
    return imageUrl(
      '/emby/Items/person_$encoded/Images/Primary',
      {'maxWidth': '$maxWidth', if (tag != null && tag.isNotEmpty) 'v': tag},
    );
  }
}
