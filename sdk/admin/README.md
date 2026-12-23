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

Available: `auth()`, `firestore()`, `realtime()`, `storage()`, `remoteConfig()`, `messaging()` (browsers only), `functions()`, `hosting()`,
`payments()`, `messages()`, `invoices()`, `privacy()`.

Not available yet: live listeners, and messages to Android and iOS apps.

## License

Apache-2.0
