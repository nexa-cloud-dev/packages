// The same without an emulator, for trying it on a computer: everything but the network switch.
import 'dart:io';

import 'scenario.dart';

Future<void> main() async {
  await Scenario('http://127.0.0.1:8787', (line) {
    stdout.writeln(line);
    if (line.startsWith('ASK ')) Process.run('curl', ['-s', 'http://127.0.0.1:8787/control/${line.substring(4).toLowerCase()}']);
  }, withNetwork: false).run();
  exit(0);
}
