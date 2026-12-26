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

## Sign in with Google

Switch Google on in the console under Authentication. You need no client ID.

```ts
const auth = getAuth(app);
const result = await auth.completeGoogleSignIn(); // on every page load; null when nobody just came back
button.onclick = () => auth.signInWithGoogle();
```

`linkWithGoogle()` links a Google account to the user who is signed in. [How it works](https://nexaid.nexasoft.co.in/docs/sign-in-with-google)

## Files

```ts
const files = getStorage(app);
const { file } = await files.upload(`user/${uid}/photo.png`, input.files[0], 'image/png', { album: 'Goa' });
await files.updateMetadata(file.id, { metadata: { album: 'Kerala' } }); // takes the place of all your own fields
await files.delete(file.id);
```

Folders, your own fields, `updateMetadata` and `delete` need [storage rules made for Firebase](https://nexaid.nexasoft.co.in/docs/rules)
(`service firebase.storage`), because only they can say who may change or delete a file.

## AI and subscriptions (previews)

```ts
const answer = await getAI(app).generateStream('main', 'Write a short poem', (text) => show(text)); // 'main': your key in the console

const payments = getPayments(app);
const subscription = await payments.subscribe('gold'); // a plan from Console > Payments
if (subscription.checkoutUrl) location.assign(subscription.checkoutUrl);
await payments.cancelSubscription(subscription.id); // what is paid runs to its end
```

`generate` and `generateStream` also take pictures and `tools`. Both parts are tested with stand-ins for the providers, not yet
with real accounts. Subscriptions work with Razorpay in test mode only.
[AI](https://nexaid.nexasoft.co.in/docs/ai), [payments](https://nexaid.nexasoft.co.in/docs/payments)

## Your API key

The key names your project; it is not a secret. Restrict it to your app in Console > Credentials, and protect your data with
security rules. Never put a service account key into an app.

## Not available yet

- Functions, messages and AI in the [local emulator](https://www.npmjs.com/package/@nexa-cloud/emulator), which is a preview.
- Apple sign-in. Available: e-mail and password, phone code, anonymous, passkeys, GitHub, Google and Nexa.

## Made for India

Payments with your own Razorpay or Cashfree account, your users' GST invoices, and privacy tools (consent, export, deletion). The docs explain them under "India".

## License

Apache-2.0
