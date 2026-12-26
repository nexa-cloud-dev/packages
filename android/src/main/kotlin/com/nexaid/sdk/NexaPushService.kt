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
        if (Build.VERSION.SDK_INT >= 34) startForeground(ID, lasting, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE) else startForeground(ID, lasting)
        if (!push.isOn) {
            stopSelf()
            return START_NOT_STICKY
        }
        nextLook()
        if (listening?.isActive == true) {
            if (System.currentTimeMillis() - push.direct.lastHeardAt > 600_000) push.direct.reconnect()
            return START_STICKY
        }
        if (Build.VERSION.SDK_INT >= 24 && listening == null) getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(changes)
        listening = scope.launch {
            push.direct.listen { m -> if (push.onMessage?.invoke(m) != true) show(push, m) }
        }
        return START_STICKY
    }

    /** A phone that sleeps does not notice a dead line. Every 15 minutes it looks. */
    private fun nextLook() = getSystemService(AlarmManager::class.java).setAndAllowWhileIdle(
        AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + 900_000,
        PendingIntent.getBroadcast(this, ID, Intent(this, NexaPushStart::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT),
    )

    @Suppress("DEPRECATION")
    private fun builder(push: NexaPush, channel: String) = (if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, channel) else Notification.Builder(this)).setSmallIcon(push.icon)

    private fun open(push: NexaPush, code: Int, m: NexaMessage?): PendingIntent? {
        val start = packageManager.getLaunchIntentForPackage(packageName) ?: return null
        start.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        if (m != null) start.putExtra("nexa_message_id", m.id).putExtra("nexa_link", m.link)
        return PendingIntent.getActivity(this, code, start, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    private fun show(push: NexaPush, m: NexaMessage) {
        if (m.title == null && m.body == null) return
        val all = getSystemService(NotificationManager::class.java)
        // A channel that the app does not have would swallow the message.
        val channel = if (Build.VERSION.SDK_INT >= 26) m.channelId?.takeIf { all.getNotificationChannel(it) != null } ?: NexaPush.MESSAGES else NexaPush.MESSAGES
        all.notify(m.tag, 0, builder(push, channel).setContentTitle(m.title).setContentText(m.body).setStyle(Notification.BigTextStyle().bigText(m.body))
            .setContentIntent(open(push, m.id.hashCode(), m)).setAutoCancel(true).build())
    }

    override fun onDestroy() {
        if (Build.VERSION.SDK_INT >= 24 && listening != null) getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(changes)
        scope.cancel()
        super.onDestroy()
    }

    internal companion object {
        const val ID = 0x6e6578
        fun start(push: NexaPush) {
            if (!push.isOn) return
            val service = Intent(push.app, NexaPushService::class.java)
            // Android does not always let a closed app start a service. Then the next look or the next start of the app does it.
            try {
                if (Build.VERSION.SDK_INT >= 26) push.app.startForegroundService(service) else push.app.startService(service)
            } catch (e: IllegalStateException) {
                Log.i("nexaid", "Nexa Push could not start now: ${e.javaClass.simpleName}")
            }
        }
        fun stop(push: NexaPush) { push.app.stopService(Intent(push.app, NexaPushService::class.java)) }
    }
}

/** After a restart of the phone, after an update of the app, and every 15 minutes. */
class NexaPushStart : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        NexaPush.current?.let { NexaPushService.start(it) }
    }
}
