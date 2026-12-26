package com.nexaid.sdk

import android.content.Context
import android.content.Intent
import org.json.JSONObject
import java.util.Locale

/**
 * Optional: push messages through your own Firebase project, for apps that want it. [NexaPush] needs neither Google nor Firebase.
 * Use one of the two on a phone, so that no message comes twice. The app brings firebase-messaging along; this class tells NexaID which
 * phone belongs to the signed-in user. Android 13 and newer show messages only after the person allowed POST_NOTIFICATIONS.
 */
class NexaPushFirebase(context: Context, private val client: NexaIdClient) {
    private val app = context.applicationContext
    private val kept = app.getSharedPreferences("nexaid_push", Context.MODE_PRIVATE)
    private val taps = PushTaps(kept, client) { deviceId }

    /** Null until the phone is registered. */
    val deviceId: String? get() = kept.getString("device", null)

    /** What Firebase gave last. Call it in onRegistered (`isInstallationId = true`) or onNewToken (`false`), also before sign-in. */
    fun keep(value: String, isInstallationId: Boolean) {
        kept.edit().putString("value", value).putBoolean("fid", isInstallationId).apply()
    }

    /** Call it after sign-in, at every start of the app and after [keep]. False when Firebase has not given anything yet. */
    suspend fun register(): Boolean {
        val value = kept.getString("value", null) ?: return false
        val fid = kept.getBoolean("fid", true)
        @Suppress("DEPRECATION")
        val version = app.packageManager.getPackageInfo(app.packageName, 0).versionName
        val device = client.registerPushDevice(
            app.packageName, installationId = if (fid) value else null, token = if (fid) null else value, deviceId = deviceId,
            language = Locale.getDefault().toLanguageTag(), appVersion = version,
        )
        kept.edit().putString("device", device.getString("id")).apply()
        taps.report()
        return true
    }

    /** Call it before signOut. Afterwards this phone gets no more messages of this person. */
    suspend fun unregister() {
        val id = deviceId ?: return
        kept.edit().remove("device").apply()
        client.removePushDevice(id)
    }

    suspend fun subscribe(vararg topics: String): JSONObject = client.subscribeToTopics(requireNotNull(deviceId) { "Call register first" }, topics.toList())

    suspend fun unsubscribe(topic: String): JSONObject = client.unsubscribeFromTopic(requireNotNull(deviceId) { "Call register first" }, topic)

    /** The link of the tapped message, or null. See [NexaPush.opened]. */
    suspend fun opened(intent: Intent?): String? = taps.opened(intent)

    /** After every try: null means the server has it. Otherwise the reason; the SDK tries again unless the server said no. Comes on any thread. */
    var onOpenedReported: ((messageId: String, problem: Throwable?) -> Unit)? by taps::onReported
}
