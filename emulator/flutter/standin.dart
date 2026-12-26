// Plays the server for the emulator test. `down` breaks every connection, `up` answers again. Prints when something arrived.
import 'dart:convert';
import 'dart:io';

Future<void> main() async {
  final server = await HttpServer.bind(InternetAddress.anyIPv4, 8787);
  final docs = <String, Map<String, dynamic>>{};
  final live = <WebSocket, Map<String, dynamic>>{};
  var up = true;
  var refused = 0;
  void tell(WebSocket to, Map<String, dynamic> wish) => to.add(jsonEncode({
        'type': 'snapshot',
        'subscriptionId': wish['subscriptionId'],
        'docs': [for (final d in docs.entries) if (d.key.startsWith('${wish['collection']}/')) d.value],
      }));

  await for (final r in server) {
    final path = r.uri.path;
    Future<void> answer(int status, Object body) {
      r.response.statusCode = status;
      r.response.headers.contentType = ContentType.json;
      r.response.write(jsonEncode(body));
      return r.response.close();
    }

    if (path == '/control/down') {
      up = false;
      refused = 0;
      for (final s in live.keys.toList()) {
        await s.close();
      }
      await answer(200, {});
    } else if (path == '/control/up') {
      up = true;
      await answer(200, {'refused': refused});
    } else if (!up) {
      refused++;
      stdout.writeln('${DateTime.now().toIso8601String()} refused $path');
      (await r.response.detachSocket(writeHeaders: false)).destroy();
    } else if (path.endsWith('/realtime/ws')) {
      final socket = await WebSocketTransformer.upgrade(r);
      socket.listen((raw) {
        final wish = jsonDecode('$raw') as Map<String, dynamic>;
        live[socket] = wish;
        tell(socket, wish);
      }, onDone: () => live.remove(socket));
    } else if (path.endsWith('/auth/user')) {
      await answer(200, {'user': {'uid': 'u1'}});
    } else if (path.contains('/documents/closed')) {
      await answer(403, {'error': {'message': 'PERMISSION_DENIED'}});
    } else if (path.contains('/documents/')) {
      final id = path.split('/documents/').last;
      if (r.method == 'PUT') {
        docs[id] = jsonDecode(await utf8.decodeStream(r)) as Map<String, dynamic>;
        for (final s in live.entries) {
          tell(s.key, s.value);
        }
      }
      await answer(docs.containsKey(id) ? 200 : 404, {'data': docs[id]});
    } else {
      await answer(404, {'error': {'message': 'NOT_FOUND'}});
    }
  }
}
