# Nexa for the web

```
npm install @nexa-cloud/sdk
```

```ts
import { initializeApp, getAuth, getDatabase, query, where } from '@nexa-cloud/sdk';

const app = initializeApp({ projectId: 'your-project', apiKey: 'your-key', baseUrl: 'https://nexaid.nexasoft.co.in' });
await getAuth(app).signIn('user@example.com', 'password');

const db = getDatabase(app);
await db.setDoc('posts', 'p1', { title: 'Hello' });
const stop = db.onSnapshot(query('posts', where('title', '==', 'Hello')), (snap) => console.log(snap.docs));
```

Pages on localhost and your sites on Nexa Hosting work right away. Add other websites in the console under App Check, or the browser is refused.

ID tokens are renewed by themselves. To keep users signed in after a reload, store the tokens with
`app.onTokenRefresh(...)` and give them back with `app.setIdToken()` and `app.setRefreshToken()`.

## Your API key

The key names your project; it is not a secret. Restrict it to your app in Console > Credentials, and protect your data with
security rules. Never put a service account key into an app.

## Not available yet

- The local emulator.
- Google and Apple sign-in. Available: e-mail and password, phone code, anonymous, passkeys and GitHub.

## Made for India

Payments with your own Razorpay or Cashfree account, your users' GST invoices, and privacy tools (consent, export, deletion). The docs explain them under "India".

## License

Apache-2.0
