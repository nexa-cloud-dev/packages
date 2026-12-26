import 'package:nexaid_sdk/nexaid_sdk.dart';

Future<void> main() async {
  final app = NexaIdApp(const NexaIdConfig(projectId: 'your-project', apiKey: 'your-key'));

  await app.auth.signIn('user@example.com', 'password');
  final live = app.db.onSnapshot('posts').listen((snap) => print(snap['docs']));
  await app.db.setDoc('posts', 'p1', {'title': 'Hello'});

  await live.cancel();
  await app.auth.signOut();
}
