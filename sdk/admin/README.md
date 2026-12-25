# NexaID Admin SDK

For your own server only (Node.js 20 or newer). It has full access and is not limited by security rules.

```
npm install @nexa-cloud/admin
```

Create a key in Console > Credentials > Service accounts. The file is shown once; keep it out of your code repository.

```ts
import fs from 'node:fs';
import { initializeAdminApp } from '@nexa-cloud/admin';

const admin = initializeAdminApp({ credential: fs.readFileSync('service-account.json', 'utf-8') });

const user = await admin.auth().verifyIdToken(idTokenFromYourApp);
await admin.auth().setCustomUserClaims(user.uid, { role: 'editor' });

const batch = admin.firestore().batch();
batch.set('invoices', 'inv-1', { uid: user.uid, paid: true });
await batch.commit();
```

`admin.storage()` has `list`, `upload`, `getDownloadUrl`, `updateMetadata` and `delete`.

Without `credential`, the file named by the variable `NEXAID_SERVICE_ACCOUNT` is read. With `NEXAID_EMULATOR_HOST`
(for example `127.0.0.1:4700`) everything goes to the local emulator.

Available: `auth()`, `firestore()`, `realtime()`, `storage()`, `remoteConfig()`, `messaging()`, `functions()`, `hosting()`,
`payments()`, `messages()`, `invoices()`, `privacy()`.

## Push messages

```ts
const push = admin.messaging();
const { message } = await push.sendToAndroid({
  to: { uid: user.uid }, // or uids, deviceId, deviceIds, topic
  title: 'New video', body: 'Watch it now', link: 'myapp://video/42', requestId: 'video-42',
});
const { message: now, results } = await push.getMessage(message.id); // accepted, failed, invalidTokens, opened
```

`accepted` means that Firebase took the message, not that a person saw it. With the same `requestId` nothing is sent twice.
`dryRun: true` only checks. There are also `cancelMessage`, `listFailed`, `retryMessage`, `registerDevice`, `listDevices`,
`removeDevice`, `removeDevicesOf`, `subscribeToTopics` and `listTopics`. `send()` is for browsers.
Connect your Firebase project in the console first: [how it works](https://nexaid.nexasoft.co.in/docs/push).

## Nexa Drive

```ts
import { initializeDrive } from '@nexa-cloud/admin/drive';

const drive = initializeDrive({ credential: fs.readFileSync('nexa-cloud-key.json', 'utf-8') });
const file = await drive.upload('report.pdf', { path: './report.pdf' }, { folder: '/reports' });
const link = await drive.createLink(file.id, { expiresInSec: 3600 });
```

It needs a service account of Nexa Cloud (not of NexaID) with the role Drive User. [All functions](https://nexaid.nexasoft.co.in/docs/drive).

Errors: `error.message` is the code, `error.detail` says it in words, `error.status` is the HTTP status.

Not available yet: live listeners, and messages to iOS apps.

## License

Apache-2.0
