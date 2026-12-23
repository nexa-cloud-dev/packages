# Nexa command line

Needs Node.js 22 or newer.

```
npm install --global @nexa-cloud/cli
```

## Start and deploy

```
nexaid login                                      # with --code for 2-step verification
nexaid init                                       # connects this folder to a project
nexaid init --create "My shop" --template shop    # a new project with a template: shop, chat or blog
nexaid serve                                      # shows the site on this computer
nexaid deploy                                     # site, rules and functions
nexaid deploy --only hosting                      # or rules, functions
nexaid deploy --preview                           # a preview of the Git branch; the live site does not change
nexaid previews                                   # list them; "previews delete <id>" deletes one
```

`deploy` replaces the rules of the project with the ones in this folder. It refuses files that do not belong on a website,
such as `.env` and service account keys.

On a build server, set `NEXAID_SERVICE_ACCOUNT` to the key file (or its text) of a service account with the scope `hosting`.
It can deploy the site and previews, and nothing else.

## Move from Firebase

```
nexaid firebase:export --key service-account.json   # reads users, password hashes and Firestore documents into a folder
nexaid firebase:import --check you@example.com      # tries the password of one user; compares on this computer
nexaid firebase:import --project <projectId>        # your users keep their user IDs and passwords
```

The folder holds personal data and password hashes. Delete it and the key after the move.

## Local emulator

The emulator is a separate, optional package: `@nexa-cloud/emulator`. This package does not contain it. It is not available
for download yet.

```
nexaid emulators:start                     # page, API and all products on http://127.0.0.1:4700
nexaid emulators:start --data .emulator    # keep the data between starts
nexaid emulators:exec "npm test"           # start, run a command, stop; exits with its exit code
```

Auth, database, realtime database, storage and functions run in the same server as production,
with your rules. E-mails and text messages are not sent: read them on the page under "Messages".
The emulator is open to your computer only, and never contacts your real project.

`emulators:exec` gives the command these variables: `NEXAID_EMULATOR_HOST`, `NEXAID_PROJECT_ID`,
`NEXAID_API_KEY` and `NEXAID_SERVICE_ACCOUNT` (path of a key file for the Admin SDK).

`nexaid.config.json` in your project folder (everything is optional):

```json
{
  "projectId": "my-app",
  "database": { "rules": "database.rules" },
  "storage": { "rules": "storage.rules" },
  "functions": {
    "source": "functions",
    "items": {
      "onNewOrder": { "trigger": "NexaDB", "collectionPath": "orders", "dbEvent": "onCreate" },
      "welcome": { "trigger": "Auth", "authEvent": "onCreate" },
      "nightly": { "trigger": "Scheduled", "cronSchedule": "0 2 * * *" }
    }
  },
  "emulator": { "port": 4700 }
}
```

Every file `functions/<name>.js` is a function. Without an entry in `items` it is an HTTPS function.
Changed rules and functions are loaded at once; with a mistake, the version before stays active.

Not available in the emulator yet: push messages, AI provider keys without a key of your own, Nexa Cloud and Nexa Drive.

## Other commands

`nexaid projects`, `link <projectId>`, `rules deploy`, `functions list`, `functions deploy`, `logs`.
Run `nexaid --help` for all options.

## License

Apache-2.0
