// ignore_for_file: avoid_print
import 'package:flutter/widgets.dart';

import 'scenario.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const ColoredBox(color: Color(0xFFC2410C)));
  // 10.0.2.2 is the computer that runs the emulator.
  Scenario('http://10.0.2.2:8787', (line) => print('NEXA $line')).run();
}
