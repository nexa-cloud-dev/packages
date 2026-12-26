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

Without `credential`, the file named by the variable `NEXAID_SERVICE_ACCOUNT` is read. The preview of the local emulator
(`@nexa-cloud/emulator`) does not work with this package yet.

Available: `auth()`, `firestore()`, `realtime()`, `storage()`, `remoteConfig()`, `messaging()`, `functions()`, `hosting()`,
`ai()`, `payments()`, `messages()`, `invoices()`, `privacy()`.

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

## AI, refunds and subscriptions (previews)

```ts
const answer = await admin.ai('main').generateStream('Write a short poem', (text) => process.stdout.write(text));

const { refund } = await admin.payments().refund(order.id, { requestId: 'refund-1042', amount: 10000 }); // paise; all without amount
const { subscription } = await admin.payments().subscribe(user.uid, 'gold'); // a plan from Console > Payments
await admin.payments().cancelSubscription(subscription.id); // at the end of the paid time; at once with `true`
```

The same `requestId` never refunds twice. These parts are tested with stand-ins for the providers, not yet with real accounts.
Refunds (Razorpay, Cashfree) and subscriptions (Razorpay) work in test mode only. There are also `getSubscription` and
`listSubscriptions`. [AI](https://nexaid.nexasoft.co.in/docs/ai), [payments](https://nexaid.nexasoft.co.in/docs/payments)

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
