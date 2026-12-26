# @nexa-cloud/emulator

Try your Nexa app on your own computer: without internet, without an account, and without touching real data.

> Preview (0.x). The interface can still change, and not everything is there yet: see [What it does not have](#what-it-does-not-have).

```bash
npx @nexa-cloud/emulator start
```

Then, in your app:

```js
import { connectEmulator, initializeApp } from '@nexa-cloud/sdk';

const app = initializeApp({ projectId: 'demo-app', apiKey: 'emulator' });
if (location.hostname === 'localhost') connectEmulator(app); // http://127.0.0.1:4700
```

Open http://127.0.0.1:4700 to see and change users, documents and files, and to see what your rules answered to each request.

## What it has

- Sign-in: e-mail and password, guests, phone. Codes are shown in the terminal; no SMS and no e-mail is sent.
- Database: documents, subcollections, queries, batches and live updates.
- Rules: your own `database.rules` and `storage.rules` files, decided by [@nexa-cloud/rules](https://www.npmjs.com/package/@nexa-cloud/rules), the same engine the online service uses. They are read again when you save them.
- Files: upload, list, download, change and delete.
- Start data: save everything to a file, and begin with it next time.

## What it does not have

- Functions and triggers
- Push messages
- Payments
- Hosting
- AI
- Organizations
- Two-step sign-in, passkeys, and sign-in with Google or other providers
- The realtime database
- Your own server with `@nexa-cloud/admin`
- Nexa Cloud and Nexa Drive

A request for one of these gets the error `NOT_IN_EMULATOR`; it never answers as if it had worked.

Guests and phone sign-in are off at the beginning, as in a new project. Turn them on in the page under Settings.

## Your project

The emulator reads `nexaid.config.json` in the folder you start it in:

```json
{
  "projectId": "my-app",
  "database": { "rules": "database.rules" },
  "storage": { "rules": "storage.rules" }
}
```

| Option | |
| --- | --- |
| `--project <id>` | The project ID your app uses |
| `--port <number>` | Default 4700 |
| `--config <file>` | Another configuration file |
| `--data <folder>` | Where everything is kept. Default `.nexa-emulator`; put it into `.gitignore` |
| `--no-save` | Keep nothing |
| `--from <file>` | Begin with this start data |
| `--allow-origin <url>` | A website besides `localhost` that may use the emulator |

## Automatic tests

```bash
npx @nexa-cloud/emulator exec "npm test" --from start-data.json
```

The command gets `NEXAID_EMULATOR_HOST`, `NEXAID_PROJECT_ID` and `NEXAID_API_KEY`. Its exit code is the exit code of the whole. Or in Node.js:

```js
import { startEmulator } from '@nexa-cloud/emulator';

const emulator = await startEmulator({ project: 'demo-app' }); // a free port, nothing is kept
// … emulator.url …
await emulator.stop();
```

## Safe by design

- It listens only on your own computer (127.0.0.1). The Android emulator reaches it as `10.0.2.2`.
- It sends nothing to anybody: no statistics, no account.
- Its tokens are worth nothing online, and tokens from online are worth nothing here.
- It does not start with a real key in its settings.
- It is not a server for real users: never put it on the internet.

## License

Apache-2.0
