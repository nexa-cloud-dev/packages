# NexaID for React Native

```
npm install @nexa-cloud/react-native @react-native-async-storage/async-storage
```

```ts
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NexaIdReactNativeClient } from '@nexa-cloud/react-native';

const nexaid = new NexaIdReactNativeClient({
  projectId: 'your-project',
  apiKey: 'your-key',
  storage: AsyncStorage,
  persistSession: true,
  app: { androidPackage: 'com.example.app', androidCertSha1: 'AB:CD:...', iosBundleId: 'com.example.app' },
});

if (!(await nexaid.restoreSession())) await nexaid.signIn('user@example.com', 'password');
await nexaid.setDoc('posts', 'p1', { title: 'Hello' });
const stop = nexaid.onSnapshot('posts', (snap) => console.log(snap.docs), { onError: console.error });
```

Without a connection, `setDoc` is stored on the phone and sent later (`flushOfflineQueue()`, or by itself with `netInfo`),
and `runQuery` without conditions answers from the last result.

Local emulator: `baseUrl: 'http://127.0.0.1:4700'`, on an Android emulator `http://10.0.2.2:4700`.

## Your API key

The key names your project; it is not a secret. Restrict it to your app in Console > Credentials, and protect your data with
security rules. Never put a service account key into an app.

## Not available yet

- Push messages to Android and iOS apps. Browsers only.
- Storing data while offline: other writes than `setDoc`.
- Google and Apple sign-in. Available: e-mail and password, phone code, anonymous, and for the web also passkeys and GitHub.

## Made for India

Payments with your own Razorpay or Cashfree account, your users' GST invoices, and privacy tools (consent, export, deletion). The docs explain them under "India".

## License

Apache-2.0
