package com.example.app

import android.Manifest
import android.app.Activity
import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.nexaid.sdk.NexaIdAppIdentity
import com.nexaid.sdk.NexaIdClient
import com.nexaid.sdk.NexaIdConfig
import com.nexaid.sdk.NexaPushFirebase
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

const val CHANNEL = "general"

/** One client and one NexaPushFirebase for the whole app. */
class MyApp : Application() {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    lateinit var nexaid: NexaIdClient
    lateinit var push: NexaPushFirebase

    override fun onCreate() {
        super.onCreate()
        nexaid = NexaIdClient(NexaIdConfig(projectId = "YOUR_PROJECT_ID", apiKey = "YOUR_API_KEY", app = NexaIdAppIdentity.of(this)))
        push = NexaPushFirebase(this, nexaid)
        if (Build.VERSION.SDK_INT >= 26) {
            getSystemService(NotificationManager::class.java)
                .createNotificationChannel(NotificationChannel(CHANNEL, "General", NotificationManager.IMPORTANCE_HIGH))
        }
    }

    /** After every sign-in and at every start. Firebase then calls onRegistered. */
    fun startPush() {
        FirebaseMessaging.getInstance().register()
        scope.launch { runCatching { push.register() } }
    }

    fun signOut() = scope.launch {
        runCatching { push.unregister() }
        nexaid.signOut()
    }
}

class MyMessagingService : FirebaseMessagingService() {
    /** The first time, and whenever Firebase gives this phone a new ID. */
    override fun onRegistered(installationId: String) {
        val app = application as MyApp
        app.push.keep(installationId, isInstallationId = true)
        app.scope.launch { runCatching { app.push.register() } }
    }

    /**
     * While the app is open Android shows nothing by itself, so we do. In the background Android shows messages with a
     * title or body, and this is called only for messages that have nothing but data.
     */
    override fun onMessageReceived(message: RemoteMessage) {
        val words = message.notification ?: return
        val id = message.data["nexa_message_id"] ?: return
        val open = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        for ((name, value) in message.data) open.putExtra(name, value)
        val tap = PendingIntent.getActivity(this, id.hashCode(), open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val builder = if (Build.VERSION.SDK_INT >= 26) android.app.Notification.Builder(this, words.channelId ?: CHANNEL) else @Suppress("DEPRECATION") android.app.Notification.Builder(this)
        val shown = builder.setSmallIcon(applicationInfo.icon).setContentTitle(words.title).setContentText(words.body).setContentIntent(tap).setAutoCancel(true).build()
        // The same tag as in the background: a second copy takes the place of the first.
        getSystemService(NotificationManager::class.java).notify(words.tag ?: id, 0, shown)
    }
}

class MainActivity : Activity() {
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        // Better: first say in your own words why, then ask.
        if (Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        (application as MyApp).startPush()
        openFromMessage(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        openFromMessage(intent)
    }

    /** Counts the tap and goes to the link of the message. */
    private fun openFromMessage(intent: Intent?) {
        val app = application as MyApp
        app.scope.launch {
            val link = app.push.opened(intent)?.let(Uri::parse) ?: return@launch
            // Any app can start this activity. Open only what belongs to you.
            if (link.scheme == "https" && link.host != "example.com") return@launch
            startActivity(Intent(Intent.ACTION_VIEW, link).setPackage(packageName))
        }
    }
}
