package com.nexaid.sdk

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import org.json.JSONObject
import java.io.IOException

/**
 * Preview. Push messages through Nexa Push, our own push server: no Google, no Firebase, no other app. It is the normal way
 * for Android. A foreground service with a quiet lasting notification holds the connection, also while the app is closed
 * and after a restart of the phone. Put [NexaPushService] and [NexaPushStart] into your manifest, see the README.
 *
 * Android 13 and newer show messages only after the person allowed POST_NOTIFICATIONS.
 */
class NexaPush private constructor(internal val app: Context, private val client: NexaIdClient, internal val icon: Int) {
    private val kept = app.getSharedPreferences("nexaid_push_own", Context.MODE_PRIVATE)
    internal val direct = NexaPushDirect(app, client)
    private val taps = PushTaps(kept, client) { deviceId }

    /** On after [start], off after [stop]. */
    val isOn: Boolean get() = kept.getBoolean("on", false)

    /** Null until the phone is registered. */
    val deviceId: String? get() = direct.deviceId

    /** Every message, once, in the background. Give true when your app has shown it itself; otherwise the SDK shows title and body. */
    @Volatile var onMessage: (suspend (NexaMessage) -> Boolean)? = null

    /** True when the phone is connected, false when not. In the background. */
    var onConnected: ((Boolean) -> Unit)? by direct::onConnected

    /** What the lasting notification says. */
    var lastingText: String = "Ready for messages"

    /** Counts the calls of [stop]: a start that still waits for a network must not switch it on again after that. */
    private var stops = 0

    /**
     * Call it after sign-in and at every start of the app while somebody is signed in. Without a network it waits and goes on
     * as soon as there is one, so call it in a scope that lives as long as the app. A refusal of the server is thrown.
     */
    suspend fun start() {
        val before = synchronized(this) { stops }
        var attempt = 0
        while (true) {
            try {
                direct.register()
                break
            } catch (e: IOException) {
                if (e is NexaPushDirect.Refused || !Connection.notReached(e)) throw e
            }
            if (client.pauseBeforeTry(attempt++)) attempt = 0
            if (synchronized(this) { stops } != before) return
        }
        synchronized(this) {
            if (stops != before) return
            kept.edit().putBoolean("on", true).commit()
        }
        NexaPushService.start(this)
        taps.report()
    }

    /** Call it before signOut. Afterwards this phone gets no more messages, and the service ends. */
    suspend fun stop() {
        synchronized(this) {
            stops++
            kept.edit().putBoolean("on", false).commit()
        }
        NexaPushService.stop(this)
        direct.unregister()
    }

    suspend fun subscribe(vararg topics: String): JSONObject = client.subscribeToTopics(requireNotNull(deviceId) { "Call start first" }, topics.toList())

    suspend fun unsubscribe(topic: String): JSONObject = client.unsubscribeFromTopic(requireNotNull(deviceId) { "Call start first" }, topic)

    /**
     * Call it in onCreate and onNewIntent of the activity that opens. It counts the tap once and gives the link of the
     * message, or null. Any app can send your activity an intent: open only links that you expect.
     */
    fun opened(intent: Intent?): String? = taps.opened(intent)

    /** After every try to report a tap: null means the server has it. Comes on any thread. */
    var onOpenedReported: ((messageId: String, problem: Throwable?) -> Unit)? by taps::onReported

    companion object {
        internal const val LASTING = "nexa_push_on"
        internal const val MESSAGES = "nexa_push_messages"

        /** Also there when Android started the app only for the service. */
        @Volatile var current: NexaPush? = null
            private set

        /** Call it in Application.onCreate, with the tokens already set in [client]. [icon] is the small icon of the notifications: white on nothing. */
        fun install(context: Context, client: NexaIdClient, icon: Int): NexaPush {
            val app = context.applicationContext
            if (Build.VERSION.SDK_INT >= 26) {
                app.getSystemService(NotificationManager::class.java).createNotificationChannels(listOf(
                    NotificationChannel(LASTING, "Connection for messages", NotificationManager.IMPORTANCE_LOW),
                    NotificationChannel(MESSAGES, "Messages", NotificationManager.IMPORTANCE_HIGH),
                ))
            }
            return NexaPush(app, client, icon).also { current = it }
        }
    }
}
