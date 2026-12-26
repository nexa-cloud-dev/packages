package com.nexaid.sdk

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Holds the connection to Nexa Push while the app is closed. [NexaPush.start] starts it. */
class NexaPushService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var listening: Job? = null
    private var network: Network? = null
    private var watching = false
    private val changes = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(now: Network) {
            val before = network
            network = now
            // The first call only tells the network that is there already.
            if (before != now && watching) NexaPush.current?.direct?.reconnect()
            watching = true
        }
        override fun onLost(gone: Network) {
            network = null
            NexaPush.current?.direct?.reconnect()
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val push = NexaPush.current
        if (push == null) {
            Log.i("nexaid", "NexaPush.install must be called in Application.onCreate")
            stopSelf()
            return START_NOT_STICKY
        }
        // Android demands this within seconds of every start, also when the service ends at once.
        val lasting = builder(push, NexaPush.LASTING).setContentTitle(push.lastingText).setOngoing(true).setContentIntent(open(push, 0, null)).build()
        try {
            if (Build.VERSION.SDK_INT >= 34) startForeground(ID, lasting, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE) else startForeground(ID, lasting)
        } catch (e: IllegalStateException) {
            // Android 12 and newer may refuse this after they ended the process and started the service again by themselves.
            // Then it listens as long as Android lets it, and NexaPushStart looks for messages, until somebody opens the app.
            Log.i("nexaid", "Nexa Push has no lasting connection now: ${e.javaClass.simpleName}")
        }
        if (!push.isOn) {
            stopSelf()
            return START_NOT_STICKY
        }
        nextLook(this)
        if (listening?.isActive == true) {
            if (System.currentTimeMillis() - push.direct.lastHeardAt > 600_000) push.direct.reconnect()
            return START_STICKY
        }
        if (Build.VERSION.SDK_INT >= 24 && listening == null) getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(changes)
        listening = scope.launch {
            push.direct.listen { m -> deliver(push, m) }
        }
        running = true
        return START_STICKY
    }

    override fun onDestroy() {
        if (Build.VERSION.SDK_INT >= 24 && listening != null) getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(changes)
        running = false
        scope.cancel()
        super.onDestroy()
    }

    internal companion object {
        const val ID = 0x6e6578
        /** The service holds the connection now. */
        @Volatile var running = false
            private set

        /** False: Android does not let the app start it now, because it is closed. */
        fun start(push: NexaPush): Boolean {
            if (!push.isOn) return true
            val service = Intent(push.app, NexaPushService::class.java)
            return try {
                if (Build.VERSION.SDK_INT >= 26) push.app.startForegroundService(service) else push.app.startService(service)
                true
            } catch (e: IllegalStateException) {
                Log.i("nexaid", "Nexa Push could not start now: ${e.javaClass.simpleName}")
                false
            }
        }
        fun stop(push: NexaPush) { push.app.stopService(Intent(push.app, NexaPushService::class.java)) }

        /** A phone that sleeps does not notice a dead line. Every 15 minutes it looks. */
        fun nextLook(app: Context) = app.getSystemService(AlarmManager::class.java).setAndAllowWhileIdle(
            AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + 900_000,
            PendingIntent.getBroadcast(app, ID, Intent(app, NexaPushStart::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT),
        )

        @Suppress("DEPRECATION")
        private fun builder(push: NexaPush, channel: String) = (if (Build.VERSION.SDK_INT >= 26) Notification.Builder(push.app, channel) else Notification.Builder(push.app)).setSmallIcon(push.icon)

        private fun open(push: NexaPush, code: Int, m: NexaMessage?): PendingIntent? {
            val start = push.app.packageManager.getLaunchIntentForPackage(push.app.packageName) ?: return null
            start.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            if (m != null) start.putExtra("nexa_message_id", m.id).putExtra("nexa_link", m.link)
            return PendingIntent.getActivity(push.app, code, start, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }

        suspend fun deliver(push: NexaPush, m: NexaMessage) {
            if (push.onMessage?.invoke(m) == true || (m.title == null && m.body == null)) return
            val all = push.app.getSystemService(NotificationManager::class.java)
            // A channel that the app does not have would swallow the message.
            val channel = if (Build.VERSION.SDK_INT >= 26) m.channelId?.takeIf { all.getNotificationChannel(it) != null } ?: NexaPush.MESSAGES else NexaPush.MESSAGES
            all.notify(m.tag, 0, builder(push, channel).setContentTitle(m.title).setContentText(m.body).setStyle(Notification.BigTextStyle().bigText(m.body))
                .setContentIntent(open(push, m.id.hashCode(), m)).setAutoCancel(true).build())
        }
    }
}

/** After a restart of the phone, after an update of the app, and every 15 minutes. */
class NexaPushStart : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val push = NexaPush.current ?: return
        if (NexaPushService.start(push)) return
        if (NexaPushService.running) {
            if (System.currentTimeMillis() - push.direct.lastHeardAt > 600_000) push.direct.reconnect()
            NexaPushService.nextLook(push.app)
            return
        }
        // The service may not run now. Android gives a receiver some seconds: enough to fetch what waits on the server.
        NexaPushService.nextLook(push.app)
        val time = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                withTimeoutOrNull(8_000) { push.direct.listen { m -> NexaPushService.deliver(push, m) } }
            } finally {
                time.finish()
            }
        }
    }
}
