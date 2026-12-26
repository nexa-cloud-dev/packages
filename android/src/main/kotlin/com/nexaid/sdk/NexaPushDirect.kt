package com.nexaid.sdk

import android.content.Context
import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.math.BigInteger
import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Locale
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** A message that came through Nexa Push. Show it with [tag] as the tag, so that a second copy takes the place of the first. */
data class NexaMessage(
    val id: String, val title: String?, val body: String?, val image: String?, val link: String?, val channelId: String?, val tag: String,
    val data: Map<String, String>, val sentAtMs: Long,
)

/**
 * Preview. Messages without Firebase and without another app: this app holds the connection to Nexa Push itself.
 *
 * Android ends the connection of an app that is not open, unless a foreground service with a lasting notification runs
 * [listen]. Without one, messages wait on the server, up to 24 hours, and come with the next [listen].
 */
class NexaPushDirect(context: Context, private val client: NexaIdClient) {
    private val app = context.applicationContext
    // Not in a backup: two phones with the same credential would throw each other out.
    private val file = File(app.noBackupFilesDir, "nexa_push.json")
    private val lock = Mutex()
    private val base = "${client.config.baseUrl.trimEnd('/')}/push/v1"
    private val http = OkHttpClient.Builder().connectTimeout(20, TimeUnit.SECONDS).readTimeout(30, TimeUnit.SECONDS).followRedirects(false).build()

    internal class Refused(val status: Int, val code: String, val retryAfterMs: Long) : IOException("Nexa Push: $status $code")

    /** Null until [register] was successful. */
    val deviceId: String? get() = read().optString("device").ifEmpty { null }

    private fun read(): JSONObject = synchronized(file) { try { JSONObject(file.readText()) } catch (ignored: IOException) { JSONObject() } catch (ignored: JSONException) { JSONObject() } }
    private fun change(edit: (JSONObject) -> Unit): JSONObject = synchronized(file) {
        val now = read().also(edit)
        // First complete, then in its place: a phone that switches off in between keeps the old one.
        val next = File(file.path + ".new")
        next.writeText(now.toString())
        if (!next.renameTo(file)) throw IOException("The state of Nexa Push cannot be saved")
        now
    }

    private suspend fun call(method: String, path: String, phone: String?, body: JSONObject? = null): JSONObject = withContext(Dispatchers.IO) {
        val sent = if (method == "GET") null else (body ?: JSONObject()).toString().toRequestBody("application/json".toMediaType())
        val request = Request.Builder().url(base + path).method(method, sent).apply { phone?.let { header("Authorization", "Bearer $it") } }.build()
        http.newCall(request).execute().use { r ->
            val text = r.body.string()
            if (!r.isSuccessful) throw refusal(r.code, text, r.header("Retry-After"))
            if (text.isEmpty()) JSONObject() else JSONObject(text)
        }
    }
    private fun refusal(status: Int, text: String, retryAfter: String?): Refused {
        val code = try { JSONObject(text).optString("error") } catch (ignored: JSONException) { "" }
        return Refused(status, code, minOf(3_600L, retryAfter?.toLongOrNull() ?: 0) * 1000)
    }

    /** Call it after sign-in and at every start of the app. The project must have an active key: Console > Messaging > Android > Nexa Push. */
    suspend fun register() = lock.withLock { registerNow() }

    private suspend fun registerNow() {
        val key = client.request("/messaging/nexa-push-key").getString("publicKey")
        var now = read()
        if (!now.has("private")) {
            val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
            now = change {
                it.put("private", text(pair.private.encoded)).put("public", text(point(pair.public as ECPublicKey)))
                    .put("auth", text(ByteArray(16).also(SecureRandom()::nextBytes))).put("token", UUID.randomUUID().toString())
            }
        }
        suspend fun phone(): String = read().optString("phone").ifEmpty {
            call("POST", "/phones", null).getString("phone").also { made -> change { it.put("phone", made) } }
        }
        suspend fun endpoint(): String = call("POST", "/phone/apps", phone(), JSONObject().put("token", now.getString("token")).put("packageName", app.packageName).put("vapid", key)).getString("endpoint")
        val endpoint = try { endpoint() } catch (e: Refused) {
            if (e.status != 401) throw e
            // The server has forgotten this phone, for example after 90 days. It starts again.
            change { it.remove("phone") }
            endpoint()
        }
        @Suppress("DEPRECATION")
        val version = app.packageManager.getPackageInfo(app.packageName, 0).versionName
        val device = client.request(
            "/messaging/devices", "POST",
            JSONObject().put("platform", "android").put("packageName", app.packageName).putOpt("deviceId", now.optString("device").ifEmpty { null })
                .put("language", Locale.getDefault().toLanguageTag()).putOpt("appVersion", version)
                .put("nexaPush", JSONObject().put("endpoint", endpoint).put("p256dh", now.getString("public")).put("auth", now.getString("auth")).put("key", key)),
        ).getJSONObject("device")
        change { it.put("device", device.getString("id")) }
    }

    /** Call it before signOut. Afterwards this phone gets no more messages. */
    suspend fun unregister() = lock.withLock {
        val now = read()
        withContext(Dispatchers.IO) { file.delete() }
        val phone = now.optString("phone")
        // Each on its own: one that fails must not keep the other from happening.
        val first = runCatching { if (phone.isNotEmpty()) call("DELETE", "/phone", phone) }
        now.optString("device").ifEmpty { null }?.let { client.removePushDevice(it) }
        first.exceptionOrNull()?.takeIf { it !is Refused }?.let { throw it }
        Unit
    }

    /** When the server was last heard, in System.currentTimeMillis. It sends something every 4 minutes. Older than 10 minutes: call [reconnect]. */
    @Volatile var lastHeardAt: Long = 0
        private set

    /** Something to know for a settings page: connected or not. On a background thread. */
    @Volatile var onConnected: ((Boolean) -> Unit)? = null

    private val current = AtomicReference<Call?>(null)

    /**
     * Call it when the phone has another network, from a ConnectivityManager callback: a phone is not told that the old
     * connection is dead. [listen] connects again at once.
     */
    fun reconnect() {
        hurry = true
        current.get()?.cancel()
    }
    @Volatile private var hurry = false

    /**
     * Holds the connection until its coroutine is cancelled, and connects again by itself. [onMessage] gets every message once.
     * A message counts as delivered when [onMessage] has returned; when the app ends before that, it comes again.
     */
    suspend fun listen(onMessage: suspend (NexaMessage) -> Unit) {
        var attempt = 0
        while (true) {
            var atLeast = 0L
            try {
                val phone = read().optString("phone")
                if (phone.isEmpty()) throw IllegalStateException("Call register first")
                // A ping comes every 4 minutes. Two that are missing mean a dead line.
                val live = Line(http.newBuilder().readTimeout(10, TimeUnit.MINUTES).build().newCall(Request.Builder().url("$base/phone/messages").header("Authorization", "Bearer $phone").build()))
                atLeast = live.hold(onMessage, phone) { attempt = 0 }
            } catch (e: Refused) {
                if (e.status == 401) {
                    change { it.remove("phone") }
                    // Without a sign-in or a connection it cannot register now; the next round tries again.
                    try { register() } catch (ignored: IOException) { }
                }
                atLeast = e.retryAfterMs
            } catch (ignored: IOException) {
                // The line is dead. Again below.
            } finally {
                onConnected?.invoke(false)
            }
            if (hurry) { hurry = false; attempt = 0; continue }
            if (atLeast > 0) delay(atLeast)
            if (client.pauseBeforeTry(attempt++)) attempt = 0
        }
    }

    private inner class Line(private val call: Call) {
        /** Gives how long the server wants us to wait before the next connection. */
        init { current.set(call) }

        suspend fun hold(onMessage: suspend (NexaMessage) -> Unit, phone: String, working: () -> Unit): Long {
            val r = runInterruptible(Dispatchers.IO) { call.execute() }
            try {
                if (!r.isSuccessful) throw refusal(r.code, runInterruptible(Dispatchers.IO) { r.body.string() }, r.header("Retry-After"))
                val source = r.body.source()
                while (true) {
                    val raw = runInterruptible(Dispatchers.IO) { if (source.exhausted()) null else source.readUtf8LineStrict(65_536) } ?: return 0
                    lastHeardAt = System.currentTimeMillis()
                    val line = try { JSONObject(raw) } catch (ignored: JSONException) { continue }
                    when (line.optString("t")) {
                        "hello" -> { working(); onConnected?.invoke(true) }
                        "message" -> { working(); deliver(line, onMessage, phone) }
                        "again" -> return line.optLong("afterMs").coerceIn(0, 60_000)
                        // Another connection with this credential: another phone has a copy of it, or this app listens twice.
                        "replaced" -> return 60_000
                    }
                }
            } finally {
                current.compareAndSet(call, null)
                call.cancel()
                r.close()
            }
        }
    }

    private suspend fun deliver(line: JSONObject, onMessage: suspend (NexaMessage) -> Unit, phone: String) {
        val now = read()
        val id = line.getString("id")
        val seen = now.optJSONArray("seen") ?: JSONArray()
        if ((0 until seen.length()).none { seen.getString(it) == id }) {
            val message = if (line.optString("app") != now.optString("token")) null else try {
                parse(decrypt(Base64.decode(line.getString("body"), Base64.DEFAULT), now), line.optLong("at"))
            } catch (ignored: GeneralSecurityException) { null } catch (ignored: JSONException) { null } catch (ignored: IllegalArgumentException) { null }
            // What cannot be read will not be readable later either.
            if (message != null) onMessage(message)
            change { all -> all.put("seen", JSONArray((0 until seen.length()).map { seen.getString(it) }.takeLast(199) + id)) }
        }
        // Not confirmed messages come again, and are recognised above.
        try { call("POST", "/phone/acks", phone, JSONObject().put("ids", JSONArray().put(id))) } catch (ignored: IOException) { }
    }

    private fun parse(raw: ByteArray, at: Long): NexaMessage {
        val m = JSONObject(raw.decodeToString())
        fun word(k: String) = m.optString(k).ifEmpty { null }
        val data = m.optJSONObject("data") ?: JSONObject()
        val id = m.getString("id")
        return NexaMessage(id, word("title"), word("body"), word("image"), word("link"), word("channelId"), word("tag") ?: id, data.keys().asSequence().associateWith { data.getString(it) }, at)
    }

    /** RFC 8291 and 8188: only this app has the key. The server in between cannot read the message. */
    private fun decrypt(sealed: ByteArray, state: JSONObject): ByteArray {
        require(sealed.size > 86 + 17 && sealed[20].toInt() == 65) { "Not a message" }
        val salt = sealed.copyOfRange(0, 16)
        val theirs = sealed.copyOfRange(21, 86)
        val mine = bytes(state.getString("public"))
        val keys = KeyFactory.getInstance("EC")
        val private = keys.generatePrivate(PKCS8EncodedKeySpec(bytes(state.getString("private"))))
        val curve = (keys.generatePublic(java.security.spec.X509EncodedKeySpec(CURVE + mine)) as ECPublicKey).params
        val public = keys.generatePublic(ECPublicKeySpec(ECPoint(BigInteger(1, theirs.copyOfRange(1, 33)), BigInteger(1, theirs.copyOfRange(33, 65))), curve))
        val shared = KeyAgreement.getInstance("ECDH").apply { init(private); doPhase(public, true) }.generateSecret()
        val ikm = hkdf(bytes(state.getString("auth")), shared, "WebPush: info\u0000".toByteArray() + mine + theirs, 32)
        val key = hkdf(salt, ikm, "Content-Encoding: aes128gcm\u0000".toByteArray(), 16)
        val nonce = hkdf(salt, ikm, "Content-Encoding: nonce\u0000".toByteArray(), 12)
        val open = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce)) }.doFinal(sealed, 86, sealed.size - 86)
        // The text, a 2, then only zeros.
        val end = open.indexOfLast { it.toInt() != 0 }
        require(end >= 0 && open[end].toInt() == 2) { "Not a whole message" }
        return open.copyOf(end)
    }
    private fun hkdf(salt: ByteArray, ikm: ByteArray, info: ByteArray, size: Int): ByteArray {
        fun mac(key: ByteArray, data: ByteArray) = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(key, "HmacSHA256")) }.doFinal(data)
        return mac(mac(salt, ikm), info + 1).copyOf(size)
    }

    private companion object {
        /** What stands before the 65 bytes of a P-256 key in the usual form of a public key. */
        val CURVE = byteArrayOf(0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86.toByte(), 0x48, 0xce.toByte(), 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86.toByte(), 0x48, 0xce.toByte(), 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00)
        fun point(key: ECPublicKey) = key.encoded.takeLast(65).toByteArray()
        fun text(b: ByteArray): String = Base64.encodeToString(b, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
        fun bytes(s: String): ByteArray = Base64.decode(s, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    }
}
