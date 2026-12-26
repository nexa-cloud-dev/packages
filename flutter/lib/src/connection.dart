import 'dart:async';
import 'dart:developer' as developer;
import 'dart:math';

import 'connect_web.dart' if (dart.library.io) 'connect_io.dart';

/// Knows whether the server can be reached, and says how long to wait before the next try.
class NexaConnection {
  static final _random = Random();
  final _waiting = <Completer<void>>{};
  Timer? _watch;
  bool _online = true;
  DateTime _reachedAt = DateTime(0);

  bool get online => _online;

  /// Called once when the connection is gone, and once when it is back.
  void Function(bool online)? onChanged;

  /// 1, 2, 4 … 60 seconds, each up to a quarter shorter, so that many phones do not come back in the same moment.
  static Duration backoff(int attempt) {
    final full = attempt >= 6 ? 60000 : 1000 << attempt;
    return Duration(milliseconds: full - _random.nextInt(full ~/ 4 + 1));
  }

  void reached() {
    _reachedAt = DateTime.now();
    if (_online) return;
    _change(true);
    wake();
  }

  void lost() {
    if (_online) _change(false);
  }

  /// Some networks let requests through and live connections not. That is not offline: a request must not start them again each time.
  void liveLost() {
    if (DateTime.now().difference(_reachedAt).inSeconds >= 30) lost();
  }

  void _change(bool now) {
    _online = now;
    developer.log(now ? 'Online again' : 'Offline. Trying again by itself.', name: 'nexaid');
    onChanged?.call(now);
  }

  /// Everybody who waits tries again now.
  void wake() {
    final all = _waiting.toList();
    _waiting.clear();
    for (final w in all) {
      w.complete();
    }
  }

  /// Waits before try number [attempt] + 2. True: it was woken up early, because the phone has another network or a request went
  /// through. Then the counting starts again. [stop] ends the waiting.
  Future<bool> pause(int attempt, {Future<void>? stop}) async {
    final early = Completer<void>();
    _waiting.add(early);
    _watch ??= watchNetwork(wake);
    final done = Completer<bool>();
    final timer = Timer(backoff(attempt), () => done.isCompleted ? null : done.complete(false));
    unawaited(early.future.then((_) => done.isCompleted ? null : done.complete(true)));
    unawaited(stop?.then((_) => done.isCompleted ? null : done.complete(false)));
    final result = await done.future;
    timer.cancel();
    _waiting.remove(early);
    if (_waiting.isEmpty) {
      _watch?.cancel();
      _watch = null;
    }
    return result;
  }
}
