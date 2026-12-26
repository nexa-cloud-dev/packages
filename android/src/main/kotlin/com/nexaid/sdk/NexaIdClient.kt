package com.nexaid.sdk

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.util.Base64
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/** Sent with every request, so that an API key can be restricted to your app. */
data class NexaIdAppIdentity(val packageName: String, val certificateSha1: String) {
    companion object {
        /** Reads the package name and the signing certificate of the running app. */
        fun of(context: Context): NexaIdAppIdentity? = try {
            val name = context.packageName
            val certificate = if (Build.VERSION.SDK_INT >= 28) {
                context.packageManager.getPackageInfo(name, PackageManager.GET_SIGNING_CERTIFICATES)
                    .signingInfo?.apkContentsSigners?.firstOrNull()
            } else {
                @Suppress("DEPRECATION")
                context.packageManager.getPackageInfo(name, PackageManager.GET_SIGNATURES).signatures?.firstOrNull()
            }
            certificate?.let {
                val sha1 = MessageDigest.getInstance("SHA-1").digest(it.toByteArray())
                NexaIdAppIdentity(name, sha1.joinToString("") { b -> "%02X".format(b) })
            }
        } catch (ignored: PackageManager.NameNotFoundException) {
            null
        }
    }
}

data class NexaIdConfig(
    val projectId: String,
    val apiKey: String,
    /** The local emulator on an Android emulator: http://10.0.2.2:4700 */
    val baseUrl: String = "https://nexaid.nexasoft.co.in",
    /** NexaIdAppIdentity.of(context). Needed when the API key is restricted to Android apps. */
    val app: NexaIdAppIdentity? = null
)

/** The server said no. [status] is the HTTP status. */
class NexaIdException(val status: Int, message: String) : IOException(message)

/** Keep it until the app is opened again with the answer. */
data class NexaSignInStart(val url: String, val state: String, val verifier: String, val link: Boolean = false)

/**
 * NexaID for Android: sign-in, database with live updates, realtime database, files, functions,
 * remote config and AI. All calls are suspend functions and safe to call from the main thread.
 */
class NexaIdClient(
    val config: NexaIdConfig,
    private val httpClient: OkHttpClient = OkHttpClient.Builder().pingInterval(20, TimeUnit.SECONDS).build()
) {
    private data class Tokens(val idToken: String, val refreshToken: String?, val renewAtMs: Long)

    private val tokens = AtomicReference<Tokens?>(null)
    private val renewing = Mutex()
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    private val projectUrl = "${config.baseUrl.trimEnd('/')}/v1/projects/${enc(config.projectId)}"

    val idToken: String? get() = tokens.get()?.idToken
    val refreshToken: String? get() = tokens.get()?.refreshToken

    /** Called on a background thread when the tokens change. Store them to keep the user signed in. */
    @Volatile
    var onTokensChanged: ((idToken: String?, refreshToken: String?) -> Unit)? = null

    private val connection = Connection()
    internal suspend fun pauseBeforeTry(attempt: Int): Boolean = connection.pause(attempt)

    /** False after a request or live connection did not reach the server, until one does. */
    val isOnline: Boolean get() = connection.online

    /** Called once when the connection is gone, and once when it is back. On a background thread. */
    var onConnectionChanged: ((online: Boolean) -> Unit)?
        get() = connection.onChanged
        set(value) { connection.onChanged = value }

    /**
     * Runs [job], and again while the server cannot be reached: after 1 second, then slower, at most 60 seconds apart, and
     * at once when the network is back. Every other error is thrown. Use it only for work that may run twice, such as reading.
     */
    suspend fun <T> retryWhileOffline(job: suspend () -> T): T {
        var attempt = 0
        while (true) {
            try {
                return job()
            } catch (e: NexaIdException) {
                throw e
            } catch (e: IOException) {
                if (connection.online) throw e
            }
            if (connection.pause(attempt++)) attempt = 0
        }
    }

    /** Signs in with tokens your app stored earlier; null signs out on this device. */
    fun setTokens(idToken: String?, refreshToken: String?) = keep(idToken, refreshToken, fresh = false)

    private fun keep(idToken: String?, refreshToken: String?, fresh: Boolean) {
        val id = idToken?.takeIf { it.isNotEmpty() }
        val refresh = refreshToken?.takeIf { it.isNotEmpty() }
        tokens.set(id?.let { Tokens(it, refresh, renewalTime(it, fresh)) })
        onTokensChanged?.invoke(id, refresh)
    }

    /** A minute before the token ends. A new token is judged by its lifetime, so a wrong clock does not matter. */
    private fun renewalTime(token: String, fresh: Boolean): Long = try {
        val payload = JSONObject(String(Base64.decode(token.split(".")[1], Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)))
        val now = System.currentTimeMillis()
        val life = (payload.getLong("exp") - payload.getLong("iat")) * 1000
        val left = if (fresh) life else minOf(life, payload.getLong("exp") * 1000 - now)
        now + left - minOf(60_000L, life / 2)
    } catch (ignored: RuntimeException) {
        Long.MAX_VALUE
    } catch (ignored: JSONException) {
        Long.MAX_VALUE
    }

    private suspend fun renewIfNeeded() {
        val before = tokens.get() ?: return
        if (before.refreshToken == null || System.currentTimeMillis() < before.renewAtMs) return
        renewing.withLock {
            // Another request may have fetched it while this one waited.
            if (tokens.get() === before) refreshSession()
        }
    }

    suspend fun request(path: String, method: String = "GET", body: JSONObject? = null): JSONObject {
        if (!NO_TOKEN_NEEDED.containsMatchIn(path)) renewIfNeeded()
        return withContext(Dispatchers.IO) {
            val json = (body ?: JSONObject()).toString().toRequestBody(jsonMedia)
            val request = Request.Builder().url("$projectUrl$path").apply {
                header("x-nexaid-api-key", config.apiKey)
                identity(this)
                idToken?.let { header("Authorization", "Bearer $it") }
                when (method.uppercase()) {
                    "POST" -> post(json)
                    "PUT" -> put(json)
                    "PATCH" -> patch(json)
                    "DELETE" -> delete()
                    else -> get()
                }
            }.build()
            val answered = try {
                httpClient.newCall(request).execute()
            } catch (e: IOException) {
                if (Connection.notReached(e)) connection.lost()
                throw e
            }
            connection.reached()
            answered.use { res ->
                val raw = res.body?.string().orEmpty()
                val answer = try {
                    if (raw.isEmpty()) JSONObject() else JSONObject(raw)
                } catch (ignored: JSONException) {
                    JSONObject()
                }
                if (!res.isSuccessful) {
                    val message = answer.optJSONObject("error")?.optString("message") ?: answer.optString("error")
                    throw NexaIdException(res.code, message.ifEmpty { "NexaID error ${res.code}" })
                }
                answer
            }
        }
    }

    private fun identity(builder: Request.Builder) {
        config.app?.let {
            builder.header("x-android-package", it.packageName)
            builder.header("x-android-cert", it.certificateSha1)
        }
    }

    // --- Sign-in -------------------------------------------------------------------------------

    private suspend fun signInWith(path: String, body: JSONObject): JSONObject =
        request(path, "POST", body).also { keep(it.optString("idToken"), it.optString("refreshToken"), fresh = true) }

    suspend fun signUp(email: String, password: String, displayName: String? = null): JSONObject =
        signInWith("/auth/signup", JSONObject().put("email", email).put("password", password).put("acceptTerms", true).putOpt("displayName", displayName))

    suspend fun signIn(email: String, password: String, totpCode: String? = null): JSONObject =
        signInWith("/auth/signin", JSONObject().put("email", email).put("password", password).putOpt("totpCode", totpCode))

    /** Turn "Anonymous Guest" on in the console first. */
    suspend fun signInAnonymously(): JSONObject = signInWith("/auth/signin-anonymously", JSONObject())

    suspend fun sendPhoneCode(phoneNumber: String): JSONObject =
        request("/auth/send-otp", "POST", JSONObject().put("phoneNumber", phoneNumber))

    suspend fun signInWithPhoneCode(phoneNumber: String, code: String): JSONObject =
        signInWith("/auth/verify-otp", JSONObject().put("phoneNumber", phoneNumber).put("otp", code))

    /**
     * Sign in with a Nexa account. Open the url in the browser, and give the address your app is opened with to
     * [finishNexaSignIn]. [redirectUri] starts with your package name: com.example.app://nexa
     * With [link] the Nexa account is linked to the user who is signed in now.
     */
    suspend fun beginNexaSignIn(redirectUri: String, link: Boolean = false): NexaSignInStart {
        if (link) renewIfNeeded()
        val res = request("/auth/nexa/begin", "POST", JSONObject().put("redirectUri", redirectUri).put("link", link))
        return NexaSignInStart(res.getString("url"), res.getString("state"), res.getString("verifier"), link)
    }

    suspend fun finishNexaSignIn(callbackUrl: String, start: NexaSignInStart): JSONObject {
        fun value(name: String): String =
            Regex("[?&]$name=([^&#]*)").find(callbackUrl)?.groupValues?.get(1)?.let { URLDecoder.decode(it, "UTF-8") }.orEmpty()
        if (value("nexa_state") != start.state) throw NexaIdException(400, "This is not the sign-in that was started")
        if (value("nexa_code").isEmpty()) throw NexaIdException(400, value("nexa_error").ifEmpty { "SIGN_IN_FAILED" })
        if (start.link) renewIfNeeded()
        val res = request("/auth/nexa/finish", "POST", JSONObject().put("code", value("nexa_code")).put("verifier", start.verifier))
        if (res.has("idToken")) keep(res.optString("idToken"), res.optString("refreshToken"), fresh = true)
        return res
    }

    suspend fun sendPasswordReset(email: String): JSONObject =
        request("/auth/forgot-password", "POST", JSONObject().put("email", email))

    suspend fun refreshSession(): JSONObject {
        val current = refreshToken ?: throw NexaIdException(401, "Nobody is signed in")
        return signInWith("/auth/refresh", JSONObject().put("refreshToken", current))
    }

    suspend fun getUser(): JSONObject = request("/auth/user")

    suspend fun signOut() {
        try {
            if (idToken != null) request("/auth/signout", "POST")
        } catch (ignored: IOException) {
            // Without a connection the user is signed out on this device all the same.
        }
        keep(null, null, fresh = false)
    }

    // --- Database ------------------------------------------------------------------------------

    private fun docPath(collection: String, docId: String? = null) =
        "/databases/default/documents/${enc(collection)}${docId?.let { "/${enc(it)}" }.orEmpty()}"

    /** For subcollections, [collection] is a path such as "posts/p1/comments". */
    suspend fun getDoc(collection: String, docId: String): JSONObject = request(docPath(collection, docId))

    suspend fun addDoc(collection: String, data: JSONObject): JSONObject = request(docPath(collection), "POST", data)

    suspend fun setDoc(collection: String, docId: String, data: JSONObject, merge: Boolean = false): JSONObject =
        request(docPath(collection, docId) + if (merge) "?merge=true" else "", "PUT", data)

    suspend fun updateDoc(collection: String, docId: String, data: JSONObject): JSONObject = request(docPath(collection, docId), "PATCH", data)

    suspend fun deleteDoc(collection: String, docId: String): JSONObject = request(docPath(collection, docId), "DELETE")

    suspend fun runQuery(
        collection: String,
        where: JSONArray = JSONArray(),
        orderBy: JSONArray = JSONArray(),
        limit: Int? = null,
        startAfter: String? = null
    ): JSONObject {
        val body = JSONObject().put("collection", collection)
        if (where.length() > 0) body.put("where", where)
        if (orderBy.length() > 0) body.put("orderBy", orderBy)
        body.putOpt("limit", limit).putOpt("startAfter", startAfter)
        return request("/databases/default:runQuery", "POST", body)
    }

    suspend fun commitBatch(writes: JSONArray): JSONObject =
        request("/databases/default:commit", "POST", JSONObject().put("writes", writes))

    /**
     * The documents now, and again after every change. Connects again by itself; the flow fails when the
     * security rules do not allow it.
     */
    fun onSnapshot(
        collection: String,
        where: JSONArray = JSONArray(),
        orderBy: JSONArray = JSONArray(),
        limit: Int? = null,
        docId: String? = null
    ): Flow<JSONObject> = callbackFlow {
        val subscription = "android_${System.nanoTime()}"
        val current = AtomicReference<WebSocket?>(null)
        val attempt = AtomicInteger()

        fun connect(wait: Boolean) {
            launch {
                if (wait && connection.pause(attempt.getAndIncrement())) attempt.set(0)
                try {
                    renewIfNeeded()
                } catch (e: CancellationException) {
                    throw e
                } catch (ignored: IOException) {
                    // The server decides below.
                }
                val token = idToken?.let { "&token=${enc(it)}" }.orEmpty()
                val url = "${projectUrl.replaceFirst("http", "ws")}/realtime/ws?key=${enc(config.apiKey)}$token"
                val request = Request.Builder().url(url).also { identity(it) }.build()
                current.set(httpClient.newWebSocket(request, object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        connection.reached()
                        val message = JSONObject().put("type", "subscribe_collection").put("subscriptionId", subscription).put("collection", collection)
                        if (where.length() > 0) message.put("where", where)
                        if (orderBy.length() > 0) message.put("orderBy", orderBy)
                        message.putOpt("limit", limit).putOpt("docId", docId)
                        webSocket.send(message.toString())
                    }

                    override fun onMessage(webSocket: WebSocket, text: String) {
                        val message = try { JSONObject(text) } catch (ignored: JSONException) { return }
                        if (message.optString("subscriptionId") != subscription) return
                        attempt.set(0)
                        when (message.optString("type")) {
                            "snapshot" -> trySend(message)
                            "snapshot_error" -> this@callbackFlow.close(NexaIdException(403, message.optString("message", "PERMISSION_DENIED")))
                        }
                    }

                    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                        webSocket.close(1000, null)
                    }

                    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = connect(wait = true)

                    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                        val status = response?.code ?: 0
                        if (response == null && t is IOException) connection.liveLost()
                        if (status == 401 || status == 403) this@callbackFlow.close(NexaIdException(status, "The live connection was refused")) else connect(wait = true)
                    }
                }))
            }
        }

        connect(wait = false)
        awaitClose { current.get()?.close(1000, null) }
    }

    // --- Realtime database, files, functions, config, AI ----------------------------------------

    suspend fun readRealtime(): JSONObject = request("/rtdb")

    /** Replaces the given top-level keys and keeps the others. */
    suspend fun mergeRealtime(patch: JSONObject): JSONObject = request("/rtdb", "PUT", patch)

    suspend fun listFiles(): JSONObject = request("/storage")

    suspend fun uploadFile(name: String, bytes: ByteArray, contentType: String = "application/octet-stream"): JSONObject =
        request("/storage", "POST", JSONObject().put("name", name).put("contentType", contentType).put("contentBase64", Base64.encodeToString(bytes, Base64.NO_WRAP)))

    suspend fun getDownloadUrl(fileId: String): String = request("/storage/${enc(fileId)}/signed-url").getString("signedUrl")

    suspend fun invokeFunction(name: String, payload: JSONObject = JSONObject()): JSONObject =
        request("/functions/${enc(name)}", "POST", JSONObject().put("payload", payload))

    suspend fun getRemoteConfig(userId: String? = null): JSONObject =
        request("/remote-config${userId?.let { "?userId=${enc(it)}" }.orEmpty()}")

    /** Asks an AI model with a key that stays on the server (Console > Credentials > AI provider keys). */
    suspend fun generateAI(keyName: String, prompt: String): JSONObject =
        request("/ai/${enc(keyName)}/generate", "POST", JSONObject().put("prompt", prompt))

    // --- Payments, invoices, privacy ------------------------------------------------------------

    /** Prices from Console > Payments, in paise. */
    suspend fun getPrices(): JSONArray = request("/payments/prices").getJSONArray("prices")

    /**
     * [items] are IDs from the price list with a quantity. Open "checkoutUrl" in a Custom Tab. [returnUrl], such as
     * com.example.app://paid, brings the person back to the app; then call [confirmOrder].
     */
    suspend fun createOrder(items: Map<String, Int>, returnUrl: String? = null, phone: String? = null, provider: String? = null, requestId: String? = null): JSONObject {
        val list = JSONArray()
        for ((id, quantity) in items) list.put(JSONObject().put("id", id).put("quantity", quantity))
        val body = JSONObject().put("items", list).putOpt("returnUrl", returnUrl).putOpt("provider", provider).putOpt("requestId", requestId)
        if (phone != null) body.put("customer", JSONObject().put("phone", phone))
        return request("/payments/orders", "POST", body).getJSONObject("order")
    }

    /** Asks the payment provider whether the order is paid. */
    suspend fun confirmOrder(orderId: String): JSONObject = request("/payments/orders/${enc(orderId)}/confirm", "POST", JSONObject()).getJSONObject("order")

    suspend fun listOrders(): JSONArray = request("/payments/orders").getJSONArray("orders")

    suspend fun listInvoices(): JSONArray = request("/invoices").getJSONArray("invoices")

    /** An address that opens the PDF for 15 minutes. */
    suspend fun getInvoicePdfUrl(invoiceId: String): String = request("/invoices/${enc(invoiceId)}/link").getString("url")

    /** Grievance contact, privacy policy and what people are asked. */
    suspend fun getPrivacyInfo(): JSONObject = request("/privacy")

    suspend fun getConsents(): JSONObject = request("/privacy/consents")

    /** [version] is the version of the text the person saw. */
    suspend fun setConsent(purpose: String, granted: Boolean, version: Int): JSONObject =
        request("/privacy/consents", "POST", JSONObject().put("purpose", purpose).put("granted", granted).put("version", version))

    suspend fun exportMyData(): JSONObject = request("/privacy/export")

    /** Deletes the account and all data of the user. This cannot be undone. */
    suspend fun eraseMyData(): JSONObject {
        val done = request("/privacy/erase", "POST", JSONObject().put("confirm", "DELETE"))
        keep(null, null, fresh = false)
        return done
    }

    // --- Push messages ------------------------------------------------------------------------------
    // NexaPush (or NexaPushFirebase) does all of this for you and remembers the device. These are the plain calls.

    /** Exactly one of [installationId] (from onRegistered) and [token] (from getToken). With [deviceId] the old entry is replaced. */
    suspend fun registerPushDevice(packageName: String, installationId: String? = null, token: String? = null, deviceId: String? = null, language: String? = null, appVersion: String? = null): JSONObject =
        request("/messaging/devices", "POST", JSONObject().put("platform", "android").put("packageName", packageName).putOpt("installationId", installationId)
            .putOpt("token", token).putOpt("deviceId", deviceId).putOpt("language", language).putOpt("appVersion", appVersion)).getJSONObject("device")

    suspend fun listPushDevices(): JSONArray = request("/messaging/devices").getJSONArray("devices")

    suspend fun removePushDevice(deviceId: String) { request("/messaging/devices/${enc(deviceId)}", "DELETE") }

    suspend fun subscribeToTopics(deviceId: String, topics: List<String>): JSONObject =
        request("/messaging/devices/${enc(deviceId)}/topics", "POST", JSONObject().put("topics", JSONArray(topics))).getJSONObject("device")

    suspend fun unsubscribeFromTopic(deviceId: String, topic: String): JSONObject =
        request("/messaging/devices/${enc(deviceId)}/topics/${enc(topic)}", "DELETE").getJSONObject("device")

    /** Only when a person really tapped the message. */
    suspend fun reportPushOpened(messageId: String, deviceId: String): Boolean =
        request("/messaging/messages/${enc(messageId)}/opened", "POST", JSONObject().put("deviceId", deviceId)).getBoolean("counted")

    private companion object {
        // Leaving the list of phones and reporting a tap also work when the sign-in has ended by itself.
        val NO_TOKEN_NEEDED = Regex("^/auth/(refresh|sign|forgot|reset|verify|resend|send-otp|nexa/)|^/messaging/(devices/[^/]+|messages/[^/]+/opened)$")

        /** URLEncoder writes a space as "+", which in a path means a plus sign. */
        fun enc(text: String): String = URLEncoder.encode(text, "UTF-8").replace("+", "%20")
    }
}
