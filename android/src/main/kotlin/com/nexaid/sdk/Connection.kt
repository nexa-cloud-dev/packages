package com.nexaid.sdk

import android.util.Log
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.Dispatchers
import java.io.IOException
import java.io.InterruptedIOException
import java.net.NetworkInterface
import java.util.Collections
import kotlin.random.Random

/** Knows whether the server can be reached, and says how long to wait before the next try. */
internal class Connection {
    @Volatile var online = true
        private set
    @Volatile var onChanged: ((Boolean) -> Unit)? = null
    /** Counts up: everybody who waits tries again now. */
    private val wake = MutableStateFlow(0L)

    @Volatile private var reachedAt = 0L

    fun reached() {
        reachedAt = System.currentTimeMillis()
        if (change(true)) wake.update { it + 1 }
    }
    fun lost() { change(false) }

    /** Some networks let requests through and live connections not. That is not offline: a request must not start them again each time. */
    fun liveLost() { if (System.currentTimeMillis() - reachedAt >= 30_000) lost() }

    private fun change(now: Boolean): Boolean {
        synchronized(this) {
            if (online == now) return false
            online = now
        }
        Log.i("NexaID", if (now) "Online again" else "Offline. Trying again by itself.")
        onChanged?.invoke(now)
        return true
    }

    /**
     * True: it ended early, because the phone has another network or a request went through. Then the counting starts again.
     * It looks at the addresses of the phone once a second and sends nothing.
     */
    suspend fun pause(attempt: Int): Boolean {
        val woken = wake.value
        return withTimeoutOrNull(backoff(attempt)) {
            val watch = launch {
                var before = addresses()
                while (true) {
                    delay(1_000)
                    val now = addresses()
                    if (now.isNotEmpty() && now != before) wake.update { it + 1 }
                    before = now
                }
            }
            wake.first { it != woken }
            watch.cancel()
            true
        } ?: false
    }

    private suspend fun addresses(): String = withContext(Dispatchers.IO) {
        try {
            Collections.list(NetworkInterface.getNetworkInterfaces() ?: Collections.emptyEnumeration()).filter { it.isUp && !it.isLoopback }
                .flatMap { i -> Collections.list(i.inetAddresses).map { "${it.hostAddress}" } }.sorted().joinToString(" ")
        } catch (ignored: IOException) {
            ""
        }
    }

    companion object {
        /** 1, 2, 4 ... 60 seconds, each up to a quarter shorter, so that many phones do not come back in the same moment. */
        fun backoff(attempt: Int): Long {
            val full = if (attempt >= 6) 60_000L else 1_000L shl attempt
            return full - Random.nextLong(full / 4 + 1)
        }

        /** The server was not reached at all. An answer that took too long is something else. */
        fun notReached(e: Throwable): Boolean = e is IOException && e !is NexaIdException && e !is InterruptedIOException
    }
}
