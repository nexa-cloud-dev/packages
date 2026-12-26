package com.nexatest.push

import com.nexaid.sdk.NexaIdClient
import com.nexaid.sdk.NexaIdConfig
import com.nexaid.sdk.NexaIdException
import java.net.URL
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject

/** Sign-in, database, live updates and files, as an app uses them. */
class Features {
    private val c = NexaIdClient(NexaIdConfig("p", "k", "http://10.0.2.2:8788"))
    private suspend fun step(name: String, job: suspend () -> Boolean) {
        val ok = try { withTimeout(60_000) { job() } } catch (e: Exception) { say("problem $name: $e"); false }
        say("feature ${if (ok) "PASS" else "FAIL"} $name")
    }
    private suspend fun status(job: suspend () -> Unit): Int = try { job(); 200 } catch (e: NexaIdException) { e.status }

    suspend fun all() {
        step("a wrong password is refused") { status { c.signIn("asha@example.com", "wrong") } == 401 }
        step("sign-in") { c.signIn("asha@example.com", "Str0ng!Password"); c.getUser().getJSONObject("user").getString("uid") == "u1" }
        step("new token") { val old = c.idToken; c.refreshSession(); c.idToken != old && c.getUser().has("user") }
        step("write, read, change a document") {
            c.setDoc("notes", "a", JSONObject().put("n", 1).put("text", "नमस्ते 🙂"))
            c.updateDoc("notes", "a", JSONObject().put("n", 2))
            val d = c.getDoc("notes", "a").getJSONObject("data")
            d.getInt("n") == 2 && d.getString("text") == "नमस्ते 🙂"
        }
        step("several changes and a query") {
            val writes = JSONArray()
            for (i in 1..5) writes.put(JSONObject().put("op", "set").put("collection", "notes").put("docId", "b$i").put("data", JSONObject().put("n", 10 + i)))
            c.commitBatch(writes)
            c.runQuery("notes", JSONArray().put(JSONObject().put("field", "n").put("op", ">").put("value", 11)), limit = 3).getJSONArray("documents").length() == 3
        }
        step("live update, also after the connection broke") {
            coroutineScope {
                val ready = CompletableDeferred<Unit>()
                val seen = async { c.onSnapshot("notes", docId = "live").first { ready.complete(Unit); it.toString().contains("second") } }
                ready.await()
                // The server closes every live connection when it gets this document.
                c.setDoc("notes", "cut", JSONObject())
                c.setDoc("notes", "live", JSONObject().put("text", "second"))
                seen.await(); true
            }
        }
        step("file of 100 KB, up and down") {
            val bytes = ByteArray(100_000) { (it * 31 + it / 251).toByte() }
            val id = c.uploadFile("a.bin", bytes).getJSONObject("file").getString("id")
            URL(URL(c.config.baseUrl), c.getDownloadUrl(id)).readBytes().contentEquals(bytes)
        }
        step("the rules say no: a clean error") { status { c.getDoc("closed", "x") } == 403 }
        step("delete, and sign-out") { c.deleteDoc("notes", "a"); status { c.getDoc("notes", "a") } == 404 && run { c.signOut(); c.idToken == null && status { c.getUser() } == 401 } }
        say("features done")
    }
}
