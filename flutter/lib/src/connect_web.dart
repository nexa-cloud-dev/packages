import 'dart:async';

import 'package:web/web.dart' as web;
import 'package:web_socket_channel/web_socket_channel.dart';

/// Browsers send no own headers here. On the web an API key is restricted by website instead.
WebSocketChannel connectSocket(Uri uri, Map<String, String> headers) => WebSocketChannel.connect(uri);

/// A browser does not tell why a connection failed.
bool notReached(Object error) => !web.window.navigator.onLine;

Timer watchNetwork(void Function() changed) {
  var before = web.window.navigator.onLine;
  return Timer.periodic(const Duration(seconds: 1), (_) {
    final now = web.window.navigator.onLine;
    if (now && !before) changed();
    before = now;
  });
}
