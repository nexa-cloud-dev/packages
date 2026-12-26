library;

import 'dart:async';
import 'dart:convert';
import 'package:http/http.dart' as http;
import 'package:web_socket_channel/web_socket_channel.dart';

import 'src/connect_web.dart' if (dart.library.io) 'src/connect_io.dart';
import 'src/connection.dart';

class NexaIdConfig {
  final String projectId;
  final String apiKey;
  final String baseUrl;

  /// Needed when the API key is restricted to your app.
  final NexaIdAppIdentity? app;

  /// How long one request may take. After that it fails with a [TimeoutException].
  final Duration timeout;

  /// The local emulator: `http://127.0.0.1:4700`, on an Android emulator `http://10.0.2.2:4700`.
  const NexaIdConfig({
    required this.projectId,
    required this.apiKey,
    this.baseUrl = 'https://nexaid.nexasoft.co.in',
    this.app,
    this.timeout = const Duration(seconds: 60),
  });
}

/// Names your app to the server. The certificate is the SHA-1 of your signing key.
class NexaIdAppIdentity {
  final String? androidPackage;
  final String? androidCertSha1;
  final String? iosBundleId;

  const NexaIdAppIdentity({this.androidPackage, this.androidCertSha1, this.iosBundleId});

  Map<String, String> get headers => {
        if (androidPackage != null) 'x-android-package': androidPackage!,
        if (androidCertSha1 != null) 'x-android-cert': androidCertSha1!,
        if (iosBundleId != null) 'x-ios-bundle-identifier': iosBundleId!,
      };
}

/// The server said no. [status] is the HTTP status.
class NexaIdException implements Exception {
  final int status;
  final String message;
  const NexaIdException(this.status, this.message);
  @override
  String toString() => 'NexaID error $status: $message';
}

class NexaIdApp {
  final NexaIdConfig config;
  final http.Client _http;
  String? _idToken;
  String? _refreshToken;
  DateTime? _renewAt;
  Future<void>? _renewing;

  /// Called when the tokens change. Store them to keep the user signed in.
  void Function(String? idToken, String? refreshToken)? onTokensChanged;

  final _connection = NexaConnection();

  /// False after a request or live connection did not reach the server, until one does.
  bool get online => _connection.online;

  /// Called once when the connection is gone, and once when it is back.
  set onConnectionChanged(void Function(bool online)? listener) => _connection.onChanged = listener;

  /// Runs [job], and again while the server cannot be reached: after 1 second, then slower, at most 60 seconds apart, and at
  /// once when the network is back. Every other error is thrown. Use it only for work that may run twice, such as reading.
  Future<T> retryWhileOffline<T>(Future<T> Function() job) async {
    for (var attempt = 0;; attempt++) {
      try {
        return await job();
      } on NexaIdException {
        rethrow;
      } on Object {
        if (_connection.online) rethrow;
      }
      if (await _connection.pause(attempt)) attempt = -1;
    }
  }

  String? get idToken => _idToken;
  String? get refreshToken => _refreshToken;

  NexaIdApp(this.config, {http.Client? client}) : _http = client ?? http.Client();

  late final NexaAuth auth = NexaAuth(this);
  late final NexaDb db = NexaDb(this);
  late final NexaRealtime rtdb = NexaRealtime(this);
  late final NexaFunctions functions = NexaFunctions(this);
  late final NexaStorage storage = NexaStorage(this);
  late final NexaRemoteConfig remoteConfig = NexaRemoteConfig(this);
  late final NexaAi ai = NexaAi(this);
  late final NexaPayments payments = NexaPayments(this);
  late final NexaInvoices invoices = NexaInvoices(this);
  late final NexaPrivacy privacy = NexaPrivacy(this);

  /// Signs in with tokens your app stored earlier; null signs out on this device.
  void setTokens(String? idToken, String? refreshToken, {bool fresh = false}) {
    _idToken = idToken;
    _refreshToken = refreshToken;
    _renewAt = idToken == null ? null : renewalTime(idToken, fresh: fresh);
    onTokensChanged?.call(idToken, refreshToken);
  }

  /// A minute before the token ends. A new token is judged by its lifetime, so a wrong clock does not matter.
  static DateTime? renewalTime(String token, {required bool fresh}) {
    try {
      final payload = jsonDecode(utf8.decode(base64Url.decode(base64Url.normalize(token.split('.')[1])))) as Map<String, dynamic>;
      final now = DateTime.now();
      final life = (payload['exp'] as int) - (payload['iat'] as int);
      final left = (payload['exp'] as int) - now.millisecondsSinceEpoch ~/ 1000;
      final use = fresh || left > life ? life : left;
      return now.add(Duration(seconds: use - (life ~/ 2 < 60 ? life ~/ 2 : 60)));
    } catch (_) {
      return null;
    }
  }

  Future<void> renewIfNeeded() async {
    final at = _renewAt;
    if (_idToken == null || _refreshToken == null || at == null || DateTime.now().isBefore(at)) return;
    await (_renewing ??= auth.refreshSession().then((_) {}).whenComplete(() => _renewing = null));
  }

  static final _withoutToken = RegExp(r'^/auth/(refresh|sign|forgot|reset|verify|resend|send-otp|nexa/)');

  Future<Map<String, dynamic>> request(
    String path, {
    String method = 'GET',
    Map<String, dynamic>? body,
  }) async {
    if (!_withoutToken.hasMatch(path)) await renewIfNeeded();
    final uri = Uri.parse('${config.baseUrl.replaceAll(RegExp(r'/+$'), '')}/v1/projects/${Uri.encodeComponent(config.projectId)}$path');
    final headers = <String, String>{
      'Content-Type': 'application/json',
      'x-nexaid-api-key': config.apiKey,
      ...?config.app?.headers,
      if (_idToken != null) 'Authorization': 'Bearer $_idToken',
    };

    final http.Response res;
    final encoded = body != null ? jsonEncode(body) : null;
    try {
      switch (method.toUpperCase()) {
        case 'POST':
          res = await _http.post(uri, headers: headers, body: encoded).timeout(config.timeout);
        case 'PUT':
          res = await _http.put(uri, headers: headers, body: encoded).timeout(config.timeout);
        case 'PATCH':
          res = await _http.patch(uri, headers: headers, body: encoded).timeout(config.timeout);
        case 'DELETE':
          res = await _http.delete(uri, headers: headers).timeout(config.timeout);
        default:
          res = await _http.get(uri, headers: headers).timeout(config.timeout);
      }
    } on http.ClientException {
      _connection.lost();
      rethrow;
    }
    _connection.reached();

    Map<String, dynamic> decoded;
    try {
      decoded = res.bodyBytes.isNotEmpty ? jsonDecode(utf8.decode(res.bodyBytes)) as Map<String, dynamic> : <String, dynamic>{};
    } on Object {
      decoded = <String, dynamic>{};
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      final errObj = decoded['error'];
      final msg = errObj is Map ? (errObj['message'] ?? 'NexaID error') : (errObj ?? 'NexaID Error (${res.statusCode})');
      throw NexaIdException(res.statusCode, msg.toString());
    }
    return decoded;
  }

  Uri buildWsUri(String endpoint, {String path = '/'}) {
    final wsBase = config.baseUrl.replaceFirst(RegExp(r'^http'), 'ws').replaceAll(RegExp(r'/+$'), '');
    final queryParams = <String, String>{
      'key': config.apiKey,
      if (endpoint == 'rtdb') 'path': path,
      if (idToken != null) 'token': idToken!,
    };
    return Uri.parse('$wsBase/v1/projects/${Uri.encodeComponent(config.projectId)}/$endpoint/ws')
        .replace(queryParameters: queryParams);
  }
}

/// Keep it until the app is opened again with the answer.
class NexaSignInStart {
  final String url;
  final String state;
  final String verifier;
  final bool link;
  const NexaSignInStart(this.url, this.state, this.verifier, {this.link = false});
}

class NexaAuth {
  final NexaIdApp _app;
  NexaAuth(this._app);

  Future<Map<String, dynamic>> _signInWith(String path, Map<String, dynamic> body) async {
    final res = await _app.request(path, method: 'POST', body: body);
    _app.setTokens(res['idToken'] as String?, res['refreshToken'] as String?, fresh: true);
    return res;
  }

  Future<Map<String, dynamic>> signUp(String email, String password, {String? displayName}) => _signInWith('/auth/signup', {
        'email': email,
        'password': password,
        if (displayName != null) 'displayName': displayName,
        'acceptTerms': true,
      });

  Future<Map<String, dynamic>> signIn(String email, String password, {String? totpCode}) => _signInWith('/auth/signin', {
        'email': email,
        'password': password,
        if (totpCode != null) 'totpCode': totpCode,
      });

  /// Turn "Anonymous Guest" on in the console first.
  Future<Map<String, dynamic>> signInAnonymously() => _signInWith('/auth/signin-anonymously', {});

  Future<Map<String, dynamic>> sendPhoneCode(String phoneNumber) =>
      _app.request('/auth/send-otp', method: 'POST', body: {'phoneNumber': phoneNumber});

  Future<Map<String, dynamic>> signInWithPhoneCode(String phoneNumber, String code) =>
      _signInWith('/auth/verify-otp', {'phoneNumber': phoneNumber, 'otp': code});

  /// Sign in with a Nexa account. Open the url in the browser, and give the address your app is opened with to
  /// [finishNexaSignIn]. [redirectUri] starts with your package name or bundle id: com.example.app://nexa
  /// With [link] the Nexa account is linked to the user who is signed in now.
  Future<NexaSignInStart> beginNexaSignIn(String redirectUri, {bool link = false}) async {
    if (link) await _app.renewIfNeeded();
    final res = await _app.request('/auth/nexa/begin', method: 'POST', body: {'redirectUri': redirectUri, 'link': link});
    return NexaSignInStart(res['url'] as String, res['state'] as String, res['verifier'] as String, link: link);
  }

  Future<Map<String, dynamic>> finishNexaSignIn(String callbackUrl, NexaSignInStart start) async {
    final answer = Uri.parse(callbackUrl).queryParameters;
    if (answer['nexa_state'] != start.state) throw const NexaIdException(400, 'This is not the sign-in that was started');
    final code = answer['nexa_code'];
    if (code == null) throw NexaIdException(400, answer['nexa_error'] ?? 'SIGN_IN_FAILED');
    if (start.link) await _app.renewIfNeeded();
    final res = await _app.request('/auth/nexa/finish', method: 'POST', body: {'code': code, 'verifier': start.verifier});
    if (res['idToken'] != null) _app.setTokens(res['idToken'] as String?, res['refreshToken'] as String?, fresh: true);
    return res;
  }

  Future<Map<String, dynamic>> sendPasswordReset(String email) =>
      _app.request('/auth/forgot-password', method: 'POST', body: {'email': email});

  Future<Map<String, dynamic>> getUser() => _app.request('/auth/user');

  Future<Map<String, dynamic>> refreshSession() {
    final token = _app.refreshToken;
    if (token == null) throw const NexaIdException(401, 'Nobody is signed in');
    return _signInWith('/auth/refresh', {'refreshToken': token});
  }

  Future<void> signOut() async {
    try {
      if (_app.idToken != null) await _app.request('/auth/signout', method: 'POST', body: {});
    } on Object {
      // Without a connection the user is signed out on this device all the same.
    }
    _app.setTokens(null, null);
  }
}

class NexaDb {
  final NexaIdApp _app;
  NexaDb(this._app);

  Future<Map<String, dynamic>> runQuery({
    required String collection,
    List<Map<String, dynamic>> where = const [],
    List<Map<String, String>> orderBy = const [],
    int? limit,
    String? startAfter,
  }) {
    return _app.request('/databases/default:runQuery', method: 'POST', body: {
      'collection': collection,
      if (where.isNotEmpty) 'where': where,
      if (orderBy.isNotEmpty) 'orderBy': orderBy,
      if (limit != null) 'limit': limit,
      if (startAfter != null) 'startAfter': startAfter,
    });
  }

  String _path(String collection, [String? docId]) =>
      '/databases/default/documents/${Uri.encodeComponent(collection)}${docId == null ? '' : '/${Uri.encodeComponent(docId)}'}';

  /// For subcollections, [collection] is a path such as `posts/p1/comments`.
  Future<Map<String, dynamic>> getDoc(String collection, String docId) => _app.request(_path(collection, docId));

  Future<Map<String, dynamic>> addDoc(String collection, Map<String, dynamic> data) =>
      _app.request(_path(collection), method: 'POST', body: data);

  Future<Map<String, dynamic>> setDoc(String collection, String docId, Map<String, dynamic> data, {bool merge = false}) =>
      _app.request('${_path(collection, docId)}${merge ? '?merge=true' : ''}', method: 'PUT', body: data);

  Future<Map<String, dynamic>> updateDoc(String collection, String docId, Map<String, dynamic> data) =>
      _app.request(_path(collection, docId), method: 'PATCH', body: data);

  Future<Map<String, dynamic>> deleteDoc(String collection, String docId) => _app.request(_path(collection, docId), method: 'DELETE');

  Future<Map<String, dynamic>> commitBatch(List<Map<String, dynamic>> writes) {
    return _app.request('/databases/default:commit', method: 'POST', body: {'writes': writes});
  }

  /// The documents now, and again after every change. Connects again by itself.
  Stream<Map<String, dynamic>> onSnapshot(
    String collection, {
    List<Map<String, dynamic>> where = const [],
    List<Map<String, String>> orderBy = const [],
    int? limit,
    String? docId,
  }) {
    final subId = 'flutter_${DateTime.now().microsecondsSinceEpoch}';
    WebSocketChannel? channel;
    StreamSubscription<dynamic>? listening;
    final stop = Completer<void>();
    var attempt = 0;
    var closed = false;
    late final StreamController<Map<String, dynamic>> controller;

    Future<void> connect() async {
      try {
        await _app.renewIfNeeded();
      } on Object {
        // The server decides below.
      }
      if (closed) return;
      final socket = connectSocket(_app.buildWsUri('realtime'), _app.config.app?.headers ?? const {});
      channel = socket;
      void again() {
        if (closed) return;
        unawaited(_app._connection.pause(attempt++, stop: stop.future).then((early) {
          if (early) attempt = 0;
          if (!closed) unawaited(connect());
        }));
      }

      try {
        await socket.ready;
      } on Object catch (e) {
        if (notReached(e)) _app._connection.liveLost();
        again();
        return;
      }
      if (closed) return unawaited(socket.sink.close());
      _app._connection.reached();
      socket.sink.add(jsonEncode({
        'type': 'subscribe_collection',
        'subscriptionId': subId,
        'collection': collection,
        if (docId != null) 'docId': docId,
        if (where.isNotEmpty) 'where': where,
        if (orderBy.isNotEmpty) 'orderBy': orderBy,
        if (limit != null) 'limit': limit,
      }));
      listening = socket.stream.listen(
        (raw) {
          final message = jsonDecode(raw.toString()) as Map<String, dynamic>;
          if (message['subscriptionId'] != subId) return;
          attempt = 0;
          if (message['type'] == 'snapshot') controller.add(message);
          if (message['type'] == 'snapshot_error') {
            controller.addError(NexaIdException(403, '${message['message'] ?? 'PERMISSION_DENIED'}'));
          }
        },
        onError: (Object _) {},
        onDone: again,
      );
    }

    controller = StreamController<Map<String, dynamic>>(
      onListen: connect,
      onCancel: () async {
        closed = true;
        if (!stop.isCompleted) stop.complete();
        await listening?.cancel();
        // Without a connection this only ends with the next one, so nobody waits for it.
        unawaited(channel?.sink.close().then((_) {}, onError: (_) {}));
      },
    );
    return controller.stream;
  }
}

class NexaRealtime {
  final NexaIdApp _app;
  NexaRealtime(this._app);

  Future<Map<String, dynamic>> read() => _app.request('/rtdb');
  Future<Map<String, dynamic>> merge(Map<String, dynamic> patch) =>
      _app.request('/rtdb', method: 'PUT', body: patch);
}

class NexaFunctions {
  final NexaIdApp _app;
  NexaFunctions(this._app);

  Future<Map<String, dynamic>> invoke(String name, [Map<String, dynamic>? payload]) =>
      _app.request('/functions/${Uri.encodeComponent(name)}', method: 'POST', body: {'payload': payload ?? {}});
}

class NexaStorage {
  final NexaIdApp _app;
  NexaStorage(this._app);

  Future<Map<String, dynamic>> list() => _app.request('/storage');
  Future<Map<String, dynamic>> uploadBytes(String name, List<int> bytes, {String contentType = 'application/octet-stream'}) =>
      _app.request('/storage', method: 'POST', body: {
        'name': name,
        'contentType': contentType,
        'contentBase64': base64Encode(bytes),
      });

  /// An address that opens the file for a while, without signing in.
  Future<String> getDownloadUrl(String fileId) async =>
      (await _app.request('/storage/${Uri.encodeComponent(fileId)}/signed-url'))['signedUrl'] as String;
}

class NexaRemoteConfig {
  final NexaIdApp _app;
  NexaRemoteConfig(this._app);

  Future<Map<String, dynamic>> fetch({String? userId}) =>
      _app.request('/remote-config${userId == null ? '' : '?userId=${Uri.encodeComponent(userId)}'}');
}

/// AI models, with a key that stays on the server (Console > Credentials > AI provider keys).
class NexaAi {
  final NexaIdApp _app;
  NexaAi(this._app);

  Future<Map<String, dynamic>> generate(String keyName, String prompt) =>
      _app.request('/ai/${Uri.encodeComponent(keyName)}/generate', method: 'POST', body: {'prompt': prompt});
}

/// Payments to the developer's own Razorpay or Cashfree account (Console > Payments). Amounts are in paise.
class NexaPayments {
  final NexaIdApp _app;
  NexaPayments(this._app);

  Future<List<dynamic>> getPrices() async => (await _app.request('/payments/prices'))['prices'] as List<dynamic>;

  /// [items] are IDs from the price list with a quantity. Open `checkoutUrl` with url_launcher. [returnUrl], such as
  /// com.example.app://paid, brings the person back to the app; then call [confirmOrder].
  Future<Map<String, dynamic>> createOrder(Map<String, int> items, {String? returnUrl, String? phone, String? provider, String? requestId}) async {
    final res = await _app.request('/payments/orders', method: 'POST', body: {
      'items': [for (final e in items.entries) {'id': e.key, 'quantity': e.value}],
      if (returnUrl != null) 'returnUrl': returnUrl,
      if (phone != null) 'customer': {'phone': phone},
      if (provider != null) 'provider': provider,
      if (requestId != null) 'requestId': requestId,
    });
    return res['order'] as Map<String, dynamic>;
  }

  /// Asks the payment provider whether the order is paid.
  Future<Map<String, dynamic>> confirmOrder(String orderId) async =>
      (await _app.request('/payments/orders/${Uri.encodeComponent(orderId)}/confirm', method: 'POST', body: {}))['order'] as Map<String, dynamic>;

  Future<List<dynamic>> listOrders() async => (await _app.request('/payments/orders'))['orders'] as List<dynamic>;
}

/// GST invoices of the signed-in user.
class NexaInvoices {
  final NexaIdApp _app;
  NexaInvoices(this._app);

  Future<List<dynamic>> list() async => (await _app.request('/invoices'))['invoices'] as List<dynamic>;

  /// An address that opens the PDF for 15 minutes.
  Future<String> getPdfUrl(String invoiceId) async =>
      (await _app.request('/invoices/${Uri.encodeComponent(invoiceId)}/link'))['url'] as String;
}

/// Consent, export and erasure for the signed-in user (Console > Privacy).
class NexaPrivacy {
  final NexaIdApp _app;
  NexaPrivacy(this._app);

  /// Grievance contact, privacy policy and what people are asked.
  Future<Map<String, dynamic>> getInfo() => _app.request('/privacy');

  Future<Map<String, dynamic>> getConsents() => _app.request('/privacy/consents');

  /// [version] is the version of the text the person saw.
  Future<Map<String, dynamic>> setConsent(String purpose, bool granted, int version) =>
      _app.request('/privacy/consents', method: 'POST', body: {'purpose': purpose, 'granted': granted, 'version': version});

  Future<Map<String, dynamic>> exportMyData() => _app.request('/privacy/export');

  /// Deletes the account and all data of the user. This cannot be undone.
  Future<Map<String, dynamic>> eraseMyData() async {
    final done = await _app.request('/privacy/erase', method: 'POST', body: {'confirm': 'DELETE'});
    _app.setTokens(null, null);
    return done;
  }
}
