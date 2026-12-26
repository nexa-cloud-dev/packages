import 'dart:async';
import 'dart:io';

import 'package:web_socket_channel/io.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

/// A phone that changes the network is not told that the old connection is dead. The ping finds out.
WebSocketChannel connectSocket(Uri uri, Map<String, String> headers) => IOWebSocketChannel.connect(
      uri,
      headers: headers,
      pingInterval: const Duration(seconds: 15),
      connectTimeout: const Duration(seconds: 15),
    );

/// The server was not reached at all. An answer that says no is something else.
bool notReached(Object error) => switch (error) {
      WebSocketChannelException(:final inner?) => notReached(inner),
      SocketException() || HttpException() || TimeoutException() => true,
      _ => false,
    };

/// Calls [changed] when the phone gets another network. It looks at the addresses of the phone once a second and sends nothing.
Timer watchNetwork(void Function() changed) {
  Future<String?> addresses() async {
    try {
      final all = [for (final i in await NetworkInterface.list()) for (final a in i.addresses) a.address]..sort();
      return all.join(' ');
    } on Object {
      return null;
    }
  }

  String? before;
  var first = true;
  Future<void> look() async {
    final now = await addresses();
    final another = !first && now != null && now.isNotEmpty && now != before;
    first = false;
    before = now;
    if (another) changed();
  }

  unawaited(look());
  return Timer.periodic(const Duration(seconds: 1), (_) => look());
}
