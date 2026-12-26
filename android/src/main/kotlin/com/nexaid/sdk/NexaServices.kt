package com.nexaid.sdk

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import org.json.JSONException
import org.json.JSONObject

/**
 * nexaid-services.json from the NexaID console, under Messaging, Android. It takes the place of google-services.json and
 * of Google's Gradle plugin. The app brings firebase-messaging along.
 */
class NexaServices private constructor(val config: NexaIdConfig, private val firebase: FirebaseOptions) {
    /** Call it in Application.onCreate: messages also arrive while no screen of the app is open. */
    fun startFirebase(context: Context) {
        val running = FirebaseApp.getApps(context).firstOrNull { it.name == FirebaseApp.DEFAULT_APP_NAME }
        if (running == null) {
            FirebaseApp.initializeApp(context, firebase)
            return
        }
        check(running.options.applicationId == firebase.applicationId) {
            "This app already uses another Firebase project (${running.options.projectId}). Messages work with one only: connect that project in the NexaID console."
        }
    }

    companion object {
        const val FILE = "nexaid-services.json"

        /** Reads app/src/main/assets/nexaid-services.json, or the text you give. */
        fun read(context: Context, text: String = context.assets.open(FILE).bufferedReader().use { it.readText() }): NexaServices {
            try {
                val file = JSONObject(text)
                val name = file.getString("packageName")
                require(name == context.packageName) { "This $FILE is for $name, but this app is ${context.packageName}." }
                val nexaid = file.getJSONObject("nexaid")
                val firebase = file.getJSONObject("firebase")
                return NexaServices(
                    NexaIdConfig(nexaid.getString("projectId"), nexaid.getString("apiKey"), nexaid.getString("baseUrl"), NexaIdAppIdentity.of(context)),
                    FirebaseOptions.Builder().setProjectId(firebase.getString("projectId")).setApplicationId(firebase.getString("applicationId"))
                        .setApiKey(firebase.getString("apiKey")).setGcmSenderId(firebase.getString("senderId")).build(),
                )
            } catch (e: JSONException) {
                throw IllegalArgumentException("This is not a $FILE from the NexaID console.", e)
            }
        }
    }
}
