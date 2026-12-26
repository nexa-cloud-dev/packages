package com.nexaid.sdk

import android.content.Intent
import android.content.SharedPreferences
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Counts taps on messages, for both ways a message can come. */
internal class PushTaps(private val kept: SharedPreferences, private val client: NexaIdClient, private val device: () -> String?) {
    /**
     * Call it in onCreate and onNewIntent of the activity that opens. It counts the tap once and gives the link of the
     * message at once, or null. Any app can send your activity an intent: open only links that you expect.
     *
     * The tap is written down first and then reported in the background. After a failure it is tried again: after 2 and
     * 10 seconds, with the next tap and with the next [register], for 7 days. [onReported] tells you what happened.
     */
    fun opened(intent: Intent?): String? {
        val message = intent?.getStringExtra("nexa_message_id") ?: return null
        val link = intent.getStringExtra("nexa_link")
        intent.removeExtra("nexa_message_id")
        device()?.let { device ->
            change { it.filter { tap -> tap.message != message }.takeLast(49) + Tap(message, device, System.currentTimeMillis()) }
            report()
        }
        return link
    }

    /** After every try: null means the server has it. Otherwise the reason; the SDK tries again unless the server said no. Comes on any thread. */
    var onReported: ((messageId: String, problem: Throwable?) -> Unit)? = null

    private data class Tap(val message: String, val device: String, val at: Long)
    private val work = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val reporting = Mutex()

    private fun taps(): List<Tap> = kept.getString("taps", null).orEmpty().lines().mapNotNull { line ->
        val p = line.split(' ')
        if (p.size == 3) Tap(p[0], p[1], p[2].toLongOrNull() ?: 0) else null
    }
    @Synchronized private fun change(next: (List<Tap>) -> List<Tap>) {
        // commit: the process can be gone a moment later.
        kept.edit().putString("taps", next(taps()).joinToString("\n") { "${it.message} ${it.device} ${it.at}" }).commit()
    }

    fun report() { work.launch { reportTaps() } }
    private suspend fun reportTaps() = reporting.withLock {
        for (pause in longArrayOf(0, 2_000, 10_000)) {
            if (taps().isEmpty()) return@withLock
            delay(pause)
            for (tap in taps()) {
                val problem = try {
                    client.reportPushOpened(tap.message, tap.device)
                    null
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    e
                }
                // No again would stay no. 401: signed out for the moment.
                val refused = problem is NexaIdException && problem.status in 400..499 && problem.status !in setOf(401, 408, 429)
                val old = System.currentTimeMillis() - tap.at > 7 * 86_400_000L
                if (problem == null || refused || old) change { all -> all - tap }
                onReported?.invoke(tap.message, problem)
            }
        }
    }
}
