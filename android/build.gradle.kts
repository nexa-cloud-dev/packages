plugins {
    id("com.android.library") version "9.5.3" // brings Kotlin with it
    id("com.vanniktech.maven.publish") version "0.37.0"
}

group = "io.github.nexa-cloud-dev"
version = "1.0.0-beta01"

android {
    namespace = "com.nexaid.sdk"
    compileSdk = 36
    defaultConfig {
        minSdk = 23
        consumerProguardFiles("consumer-rules.pro")
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    // Not newer: 5.4 and later force every app to a compileSdk of 36 or 37.
    api("com.squareup.okhttp3:okhttp:5.3.2")
    api("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    // Only for NexaServices.kt. The app brings its own firebase-messaging along, or none.
    compileOnly("com.google.firebase:firebase-common:23.0.0")
}

mavenPublishing {
    publishToMavenCentral()
    signAllPublications()
    coordinates(group.toString(), "nexaid-sdk", version.toString())
    pom {
        name = "NexaID SDK for Android"
        description = "Sign-in, database, realtime database, files, functions, push messages and AI of NexaID."
        url = "https://nexaid.nexasoft.co.in/docs/android"
        licenses {
            license {
                name = "Apache-2.0"
                url = "https://www.apache.org/licenses/LICENSE-2.0.txt"
            }
        }
        developers {
            developer {
                id = "nexasoft"
                name = "Nexasoft"
                url = "https://nexaid.nexasoft.co.in"
            }
        }
        scm {
            url = "https://github.com/nexa-cloud-dev/packages"
            connection = "scm:git:https://github.com/nexa-cloud-dev/packages.git"
            developerConnection = "scm:git:ssh://git@github.com/nexa-cloud-dev/packages.git"
        }
    }
}
