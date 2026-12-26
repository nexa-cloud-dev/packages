plugins { id("com.android.application") }

android {
    namespace = "com.nexatest.push"
    compileSdk = 36
    defaultConfig {
        minSdk = 23
        targetSdk = 36
        versionCode = 1
        versionName = "1"
    }
    buildTypes {
        // As it goes to people: made smaller by R8.
        release {
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            signingConfig = signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}
dependencies { implementation("io.github.nexa-cloud-dev:nexaid-sdk:1.0.0-beta01") }
