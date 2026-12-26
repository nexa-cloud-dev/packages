package com.nexatest.push

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.os.Bundle
import android.util.Log
import com.nexaid.sdk.NexaIdClient
import com.nexaid.sdk.NexaIdConfig
import com.nexaid.sdk.NexaPush
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

fun say(text: String) { Log.i("NEXATEST", text) }

/** The code of the guide, and lines for the computer that watches. */
class App : Application() {
    lateinit var push: NexaPush
        private set

    override fun onCreate() {
        super.onCreate()
        val nexaid = NexaIdClient(NexaIdConfig("p", "k", "http://10.0.2.2:8788"))
        push = NexaPush.install(this, nexaid, R.drawable.bell)
        push.onMessage = { say("got ${it.title}"); false }
        push.onConnected = { say("connected $it") }
        push.onOpenedReported = { id, problem -> say("tap $id ${problem ?: "counted"}") }
        say("process on=${push.isOn}")
    }
}

class Main : Activity() {
    private val push get() = (application as App).push
    override fun onCreate(state: Bundle?) { super.onCreate(state); look(intent) }
    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); look(intent) }
    private fun look(intent: Intent) {
        push.opened(intent)?.let { say("link $it") }
        val what = intent.getStringExtra("do") ?: return
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            try {
                if (what == "features") Features().all() else if (what == "start") { push.start(); say("started ${push.deviceId}") } else { push.stop(); say("stopped ${push.deviceId}") }
            } catch (e: Exception) { say("ERROR $e") }
        }
    }
}
