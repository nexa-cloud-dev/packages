# @nexa-cloud/rules

The security rules engine of [Nexa](https://nexaid.nexasoft.co.in/docs). It reads a rules file and decides whether a request is allowed. The Nexa server and the Nexa local emulator use this same code, so they decide the same way.

It opens no file and no connection, needs no account, and stores nothing. It has no dependencies.

> Preview (0.x). The interface can still change.

```bash
npm install @nexa-cloud/rules
```

## Is this request allowed?

```js
import { decideRules, rulesProblems } from '@nexa-cloud/rules';

const rulesText = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /posts/{id} {
      allow read: if true;
      allow update: if request.auth.uid == resource.data.owner;
    }
  }
}`;

console.log(rulesProblems(rulesText)); // [] when the file can be used

// get() and exists() in rules read other documents with this function. null: there is none.
const readDocument = async (path) => null;

const decision = await decideRules({
  rulesText,
  operation: 'update',            // get, list, create, update or delete
  path: 'posts/p1',
  authenticated: true,
  uid: 'anna',
  resourceData: { owner: 'anna' }, // the document as it is
  requestData: { owner: 'anna', title: 'New' }, // as it would be
}, readDocument);
console.log(decision.allowed, decision.reason);
```

`evaluateRules()` is the same without waiting: it takes the documents as `documents`, a `Map` by path, and lists in `needs` what was missing. For files, pass `kind: 'storage'` and a path such as `b/my-project/o/photos/a.jpg`.

## Is this query allowed?

Rules are not filters: a query is allowed when every document it could find is allowed, and refused as a whole otherwise.

```js
import { answer, evaluateRules, queryAccess } from '@nexa-cloud/rules';

const where = [{ field: 'owner', op: '==', value: 'anna' }];
const queryRules = rulesText.replace('allow read: if true', 'allow read: if request.auth.uid == resource.data.owner');
const access = answer(
  queryAccess('posts', { where }),
  (question) => evaluateRules({ ...question, rulesText: queryRules, authenticated: true, uid: 'anna' }).allowed,
);
console.log(access); // proven

// 'all': every document of the collection. 'proven': every document this query finds. null: refused.
```

After a `'proven'` answer, pass the documents you found through `provenDocuments()`, which looks at each one once more.

## Two kinds of rules

- `service cloud.firestore` and `service firebase.storage`: decided as Firebase does. The answers were compared with Firebase's own emulator.
- `service nexaid.db` and `service nexaid.storage`: the older rules of Nexa projects. They keep deciding as they always did.

## What it does not do

It has no server, no database and no sign-in: for those, use [@nexa-cloud/emulator](https://www.npmjs.com/package/@nexa-cloud/emulator). JSON rules of a realtime database are not supported.

## Safe with rules you did not write

Every question has a limit for work, for the length of texts and lists, and for how deep conditions can be nested. A rule that goes over it does not hang the process: the request is refused. Fuzz tests run damaged and hostile files against the parser and the engine.

This engine only answers questions. Your server must ask it for every request, and must take the user from a token it has checked itself.

Found a security problem? Please write to us as described in https://nexaid.nexasoft.co.in/.well-known/security.txt and do not open a public issue.

## License

Apache-2.0
