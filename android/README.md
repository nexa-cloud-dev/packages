# NexaID for Android (preview)

**This is a preview.** Version 1.0.0-beta01 is tested on emulators only, with Android 7, 11, 14 and 16. No real phone has run it.
Names and behaviour can still change before 1.0.0. Test it on your own phones before you rely on it.

```kotlin
// settings.gradle.kts, inside dependencyResolutionManagement { repositories { ... } }
maven("https://nexaid.nexasoft.co.in/maven") { content { includeGroup("io.github.nexa-cloud-dev") } }

// build.gradle.kts of the app
dependencies { implementation("io.github.nexa-cloud-dev:nexaid-sdk:1.0.0-beta01") }
```

It needs Android 6 (minSdk 23) or newer. Every file is signed with PGP; the key is at https://nexaid.nexasoft.co.in/maven/nexa-signing-key.asc.

```kotlin
val nexaid = NexaIdClient(NexaIdConfig(
    projectId = "your-project",
    apiKey = "your-key",
    app = NexaIdAppIdentity.of(applicationContext),
))

lifecycleScope.launch {
    nexaid.signIn("user@example.com", "password")
    nexaid.setDoc("posts", "p1", JSONObject().put("title", "Hello"))
    nexaid.onSnapshot("posts").collect { snapshot -> println(snapshot.getJSONArray("docs")) }
}
```

ID tokens are renewed by themselves. To keep users signed in, store the tokens in `onTokensChanged` and give them back with
`setTokens(...)`.

## Without a connection

Live updates come back by themselves: the SDK tries again after 1 second, then slower, at most 60 seconds apart, and at once when
the phone has a network again. `client.onConnectionChanged` tells you once when the connection is gone and once when it is back. A
single request that fails is not repeated; for reading you can use `client.retryWhileOffline { client.getUser() }`.

## Push messages (preview)

`NexaPush` brings messages through our own push server: no Google account, no Firebase, no Google services on the phone. Tested on
emulators with Android 7, 11, 14 and 16, not on a real phone yet.

```kotlin
val push = NexaPush.install(this, nexaid, R.drawable.ic_message) // in Application.onCreate, after setTokens
push.start()                                                     // after sign-in, and at every start while somebody is signed in
push.subscribe("news")
val link = push.opened(intent)                                   // in onCreate and onNewIntent of your activity
push.stop()                                                      // before signOut
```

The manifest needs `NexaPushService`, `NexaPushStart` and five permissions: [copy them from the guide](https://nexaid.nexasoft.co.in/docs/push).
While it is on, the app shows a quiet lasting notification; Android demands it.

From Android 12 on the system can refuse to bring the lasting connection back after it has ended the app in the background. The app
then looks for messages about every 15 minutes until somebody opens it. The emulators did not refuse it, so this case is not tested.

### Or Google Firebase (optional)

`NexaPushFirebase` ties the phone to the signed-in user. A complete example with the service, the permission, taps and links is in
[samples/PushSample.kt](samples/PushSample.kt). It needs `com.google.firebase:firebase-messaging` 25.1.0 or newer.

```kotlin
val push = NexaPushFirebase(applicationContext, nexaid)
push.keep(installationId, isInstallationId = true) // in onRegistered of your FirebaseMessagingService
push.register()                                    // after sign-in and at every start
push.subscribe("news")
val link = push.opened(intent)                     // in onCreate and onNewIntent: counts the tap
push.onOpenedReported = { message, problem -> }     // optional: null means counted; a failed report is kept and tried again
push.unregister()                                  // before signOut
```

With the file `nexaid-services.json` from the console in `app/src/main/assets` you need neither google-services.json nor Google's Gradle plugin:

```kotlin
// Application.onCreate
val services = NexaServices.read(this)
services.startFirebase(this)
val nexaid = NexaIdClient(services.config)
```

[Setup in the console](https://nexaid.nexasoft.co.in/docs/push). Compiled against Android 16 and Firebase 26.0.3. The way through Firebase was tested on one phone
before this version, and not again with it.

## Your API key

The key names your project; it is not a secret. Restrict it to your app in Console > Credentials, and protect your data with
security rules. Never put a service account key into an app.

## Not available yet

- Storing data while offline.
- Google and Apple sign-in. Available: e-mail and password, phone code, anonymous, and for the web also passkeys and GitHub.

## Made for India

Payments with your own Razorpay or Cashfree account, your users' GST invoices, and privacy tools (consent, export, deletion). The docs explain them under "India".

## License

Apache-2.0
