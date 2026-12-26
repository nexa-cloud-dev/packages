# NexaID for Flutter and Dart

```
flutter pub add nexaid_sdk
```

```dart
import 'package:nexaid_sdk/nexaid_sdk.dart';

final app = NexaIdApp(const NexaIdConfig(
  projectId: 'your-project',
  apiKey: 'your-key',
  app: NexaIdAppIdentity(androidPackage: 'com.example.app', androidCertSha1: 'AB:CD:...', iosBundleId: 'com.example.app'),
));

await app.auth.signIn('user@example.com', 'password');
await app.db.setDoc('posts', 'p1', {'title': 'Hello'});
final live = app.db.onSnapshot('posts').listen((snap) => print(snap['docs']));
```

ID tokens are renewed by themselves. To keep users signed in, store the tokens in `app.onTokensChanged` and give them back
with `app.setTokens(...)`.

Live updates come back by themselves after a break: the SDK tries again after 1 second, then slower, at most 60 seconds apart,
and at once when the phone has a network again. `app.onConnectionChanged` tells you once when the connection is gone (at once
when a request fails, within about a minute when only live updates run) and once when it is back. A single request that fails is not repeated; for reading you can use `app.retryWhileOffline(() => app.auth.getUser())`.

Local emulator: `baseUrl: 'http://127.0.0.1:4700'`, on an Android emulator `http://10.0.2.2:4700`.

## Where it was tested

Android: on a real phone and on emulators. iOS, web and desktop are a **preview**: the code compiles, but no real device ran it yet.

## Your API key

The key names your project; it is not a secret. Restrict it to your app in Console > Credentials, and protect your data with
security rules. Never put a service account key into an app.

## Not available yet

- Push messages. On Android they work with the [HTTP API](https://nexaid.nexasoft.co.in/docs/push), on iOS not yet.
- Storing data while offline.
- Google and Apple sign-in. Available: e-mail and password, phone code, anonymous, and for the web also passkeys and GitHub.

## Made for India

Payments with your own Razorpay or Cashfree account, your users' GST invoices, and privacy tools (consent, export, deletion). The docs explain them under "India".

## License

Apache-2.0
