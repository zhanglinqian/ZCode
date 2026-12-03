plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

val releaseKeystore = System.getenv("FENJUE_ANDROID_KEYSTORE")?.trim().orEmpty()
val releaseStorePassword = System.getenv("FENJUE_ANDROID_STORE_PASSWORD")?.trim().orEmpty()
val releaseKeyAlias = System.getenv("FENJUE_ANDROID_KEY_ALIAS")?.trim().orEmpty()
val releaseKeyPassword = System.getenv("FENJUE_ANDROID_KEY_PASSWORD")?.trim().orEmpty()
val hasReleaseSigning = releaseKeystore.isNotEmpty() &&
    releaseStorePassword.isNotEmpty() &&
    releaseKeyAlias.isNotEmpty() &&
    releaseKeyPassword.isNotEmpty() &&
    file(releaseKeystore).isFile

// release 不能沿用 Flutter 模板的 debug key；缺少发布凭据时在打包前明确拒绝。
gradle.taskGraph.whenReady {
    if (allTasks.any { it.name.contains("Release", ignoreCase = true) } && !hasReleaseSigning) {
        throw GradleException(
            "Android release signing is not configured. Set FENJUE_ANDROID_KEYSTORE, " +
                "FENJUE_ANDROID_STORE_PASSWORD, FENJUE_ANDROID_KEY_ALIAS, and " +
                "FENJUE_ANDROID_KEY_PASSWORD to an external keystore."
        )
    }
}

android {
    namespace = "dev.fenjue.fenjue_mobile"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        // TODO: Specify your own unique Application ID (https://developer.android.com/studio/build/application-id.html).
        applicationId = "dev.fenjue.fenjue_mobile"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(releaseKeystore)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            signingConfig = if (hasReleaseSigning) {
                signingConfigs.getByName("release")
            } else {
                null
            }
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}

dependencies { implementation("androidx.core:core:1.18.0") }
