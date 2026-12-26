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

The emulator is a separate package, and a preview: `@nexa-cloud/emulator`. Install it in your project, or use it without this tool.

```
npm install --save-dev @nexa-cloud/emulator
nexaid emulators:start                     # page and API on http://127.0.0.1:4700
nexaid emulators:start --data .emulator    # another folder for the data
nexaid emulators:exec "npm test"           # start empty, run a command, stop; exits with its exit code
```

It has sign-in, the database with live updates, your rules, and files. It has no functions, messages, payments, hosting, AI or
realtime database, and does not work with `@nexa-cloud/admin`. The [guide](https://nexaid.nexasoft.co.in/docs/emulator) says more.
It is open to your computer only, and never contacts your real project.

`emulators:exec` gives the command these variables: `NEXAID_EMULATOR_HOST`, `NEXAID_PROJECT_ID` and `NEXAID_API_KEY`.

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

Every file `functions/<name>.js` is a function. Without an entry in `items` it is an HTTPS function. The emulator does not run
them. It reads changed rules at once; with a mistake, the version before stays active.

## Other commands

`nexaid projects`, `link <projectId>`, `rules deploy`, `functions list`, `functions deploy`, `logs`.
Run `nexaid --help` for all options.

## License

Apache-2.0
