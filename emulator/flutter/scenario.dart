// What an app sees when the network goes and comes back. The computer beside the emulator reads the lines and switches the network.
import 'dart:async';
import 'dart:io';

import 'package:nexaid_sdk/nexaid_sdk.dart';

/// Counts every try to open a connection, also those that never leave the phone.
final class Tries extends IOOverrides {
  final times = <DateTime>[];
  @override
  Future<ConnectionTask<Socket>> socketStartConnect(host, int port, {sourceAddress, int sourcePort = 0}) {
    times.add(DateTime.now());
    return super.socketStartConnect(host, port, sourceAddress: sourceAddress, sourcePort: sourcePort);
  }
}

class Scenario {
  final String base;
  final bool withNetwork;
  final void Function(String) say;
  Scenario(this.base, this.say, {this.withNetwork = true});

  int passed = 0, failed = 0;
  void check(String what, bool ok, [String more = '']) {
    ok ? passed++ : failed++;
    say('${ok ? 'PASS' : 'FAIL'} $what${more.isEmpty ? '' : ': $more'}');
  }

  static Future<bool> until(bool Function() done, int seconds) async {
    for (final end = DateTime.now().add(Duration(seconds: seconds)); DateTime.now().isBefore(end); await Future<void>.delayed(const Duration(milliseconds: 50))) {
      if (done()) return true;
    }
    return done();
  }

  Future<bool> hasNetwork() async => (await NetworkInterface.list()).isNotEmpty;

  Future<void> run() async {
    final tries = Tries();
    IOOverrides.global = tries;
    try {
      await _run(tries);
    } catch (e) {
      check('no unexpected error', false, '$e');
    }
    say('RESULT $passed passed, $failed failed');
  }

  Future<void> _run(Tries tries) async {
    final app = NexaIdApp(NexaIdConfig(projectId: 'p', apiKey: 'k', baseUrl: base));
    final changes = <bool>[];
    app.onConnectionChanged = changes.add;
    final seen = <Object?>[];
    final live = app.db.onSnapshot('notes').listen((s) => seen.add((s['docs'] as List<dynamic>).firstOrNull?['n']));
    check('live connection', await until(() => seen.isNotEmpty, 20));
    await app.db.setDoc('notes', 'a', {'n': 1});
    check('live update', await until(() => seen.lastOrNull == 1, 10));
    var count = tries.times.length;
    try {
      await app.retryWhileOffline(() => app.db.getDoc('closed', 'x'));
      check('a refusal is not repeated', false);
    } on NexaIdException catch (e) {
      check('a refusal is not repeated', e.status == 403 && tries.times.length - count <= 1 && app.online);
    }

    /// 45 seconds without a server: a live connection and a request that waits.
    Future<void> gone(String how, String off, String on, Future<void> Function() backAgain) async {
      changes.clear();
      say('ASK $off');
      // With only a live connection it says so at the first try after 30 seconds: the tries are at most 32 seconds apart by then.
      check('$how: noticed', await until(() => changes.isNotEmpty, 70));
      final from = DateTime.now();
      count = tries.times.length;
      final answer = app.retryWhileOffline(app.auth.getUser);
      await Future<void>.delayed(const Duration(seconds: 45));
      final after = [for (final t in tries.times.skip(count)) t.difference(from).inMilliseconds / 1000];
      // Two that wait, each after 1, 2, 4, 8, 16 and 32 seconds, and the first try.
      check('$how: few tries in 45 seconds', after.length >= 4 && after.length <= 15, '${after.length} at ${after.map((s) => s.toStringAsFixed(1)).join(' ')} s');
      check('$how: slower and slower', after.where((s) => s < 15).length > after.where((s) => s >= 15).length);
      check('$how: said once', changes.length == 1 && !changes.single, '$changes');
      final before = seen.length;
      say('ASK $on');
      await backAgain();
      final back = Stopwatch()..start();
      await answer.timeout(const Duration(seconds: 90));
      final request = back.elapsedMilliseconds;
      check('$how: live connection is back', await until(() => seen.length > before, 70), 'after ${back.elapsedMilliseconds} ms, the request after $request ms');
      if (how == 'no network') check('$how: at once, not after the long wait', back.elapsed.inSeconds < 12);
      check('$how: said once that it is back', changes.length == 2 && changes.last, '$changes');
      await app.db.setDoc('notes', 'a', {'n': how});
      check('$how: updates come again', await until(() => seen.last == how, 10));
    }

    if (withNetwork) {
      await gone('no network', 'OFFLINE', 'ONLINE', () async {
        for (final end = DateTime.now().add(const Duration(seconds: 60)); !await hasNetwork() && DateTime.now().isBefore(end);) {
          await Future<void>.delayed(const Duration(milliseconds: 100));
        }
      });
    }
    await gone('server away', 'DOWN', 'UP', () async {});

    say('ASK DOWN');
    await until(() => !app.online, 60);
    final time = Stopwatch()..start();
    await live.cancel().timeout(const Duration(seconds: 5), onTimeout: () {});
    check('stop listening without a connection', time.elapsedMilliseconds < 2000, '${time.elapsedMilliseconds} ms');
    count = tries.times.length;
    await Future<void>.delayed(const Duration(seconds: 8));
    check('nothing is tried after that', tries.times.length == count);
    say('ASK UP');
  }
}
