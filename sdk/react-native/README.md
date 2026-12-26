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

## Sign in with Google

Switch Google on in the console under Authentication, and register your app in the project. The return address starts with
its package name or bundle id, in small letters and with `-` for `_`.

```ts
const start = await nexaid.beginGoogleSignIn('com.example.app://google');
Linking.addEventListener('url', ({ url }) => nexaid.finishGoogleSignIn(url, start).catch(console.error));
await Linking.openURL(start.url);
```

[How it works](https://nexaid.nexasoft.co.in/docs/sign-in-with-google)

## Files

```ts
const { file } = await nexaid.uploadBase64(`user/${uid}/photo.png`, base64, 'image/png', { album: 'Goa' });
await nexaid.updateFileMetadata(file.id, { metadata: { album: 'Kerala' } }); // takes the place of all your own fields
await nexaid.deleteFile(file.id);
```

Folders, your own fields, changing and deleting need [storage rules made for Firebase](https://nexaid.nexasoft.co.in/docs/rules)
(`service firebase.storage`).

## Push messages on Android

With `@react-native-firebase/messaging`, or with `getDevicePushTokenAsync()` of `expo-notifications`. Not tested on phones yet.

```ts
// After sign-in, at every start, and in onTokenRefresh:
await nexaid.registerPushDevice({ token, language: 'hi-IN', appVersion: '1.0' });
await nexaid.subscribeToTopics(['news']);

// When a person tapped a message (getInitialNotification, onNotificationOpenedApp): counts it and gives you the link.
const link = await nexaid.reportPushOpened(remoteMessage.data);
if (link?.startsWith('myapp://')) Linking.openURL(link);
```

A tap that could not be reported is kept in `storage` and tried again. Set `onPushOpenedReport` in the configuration to see each try.

`signOut()` takes the phone off the list. Give the client a `storage`, so that it remembers the phone.
[Setup in the console](https://nexaid.nexasoft.co.in/docs/push)

## Your API key

The key names your project; it is not a secret. Restrict it to your app in Console > Credentials, and protect your data with
security rules. Never put a service account key into an app.

## Not available yet

- Push messages to iOS apps.
- Storing data while offline: other writes than `setDoc`.
- `connectEmulator()` for the [local emulator](https://www.npmjs.com/package/@nexa-cloud/emulator). Give its address as `baseUrl`; not tested yet.
- Apple sign-in. Available: e-mail and password, phone code, anonymous, Google and Nexa, and for the web also passkeys and GitHub.

## Made for India

Payments with your own Razorpay or Cashfree account, your users' GST invoices, and privacy tools (consent, export, deletion). The docs explain them under "India".

## License

Apache-2.0
