import java.util.Properties
import java.io.FileInputStream
import org.gradle.internal.os.OperatingSystem
import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// The version lives only in desktop/package.json (release workflows stamp it from the tag).
// versionCode stays here: it is a counter.
val appVersionName: String = Regex("\"version\"\\s*:\\s*\"([^\"]+)\"")
    .find(rootProject.file("desktop/package.json").readText())?.groupValues?.get(1)
    ?: throw GradleException("desktop/package.json has no \"version\"")

val keystorePropertiesFile = rootProject.file("keystore.properties")
val keystoreProperties = Properties().apply {
    if (keystorePropertiesFile.exists()) load(FileInputStream(keystorePropertiesFile))
}

// Diagnostic producer adapter for AGP's generated-sources API. The API carries
// dependency edges to EVERY asset/JNI reader (including lint), rather than a
// brittle list of internal task names. Default builds do not register this task.
abstract class SpeedPayloadTask : org.gradle.api.DefaultTask() {
    @get:org.gradle.api.tasks.InputDirectory abstract val webDirectory: org.gradle.api.file.DirectoryProperty
    @get:org.gradle.api.tasks.InputDirectory abstract val backendDirectory: org.gradle.api.file.DirectoryProperty
    @get:org.gradle.api.tasks.InputDirectory abstract val runtimeDirectory: org.gradle.api.file.DirectoryProperty
    @get:org.gradle.api.tasks.OutputDirectory abstract val assetDirectory: org.gradle.api.file.DirectoryProperty
    @get:org.gradle.api.tasks.OutputDirectory abstract val nativeDirectory: org.gradle.api.file.DirectoryProperty
    @get:javax.inject.Inject abstract val fileOperations: org.gradle.api.file.FileSystemOperations

    @org.gradle.api.tasks.TaskAction
    fun materialize() {
        fileOperations.sync {
            from(webDirectory) { into("web") }
            from(backendDirectory)
            from(runtimeDirectory.dir("assets"))
            into(assetDirectory)
        }
        fileOperations.sync {
            from(runtimeDirectory.dir("jniLibs"))
            into(nativeDirectory)
        }
    }
}

// WHY: benchmark only. Defaults retain the current production task graph; the
// opt-in connects expensive generated payloads to packaging, not JVM tests.
val ciPackagingDependencies = providers.gradleProperty("ciPackagingDependencies")
    .map { it.toBooleanStrict() }.orElse(false).get()

android {
    namespace = "com.youcoded.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.youcoded.app"
        minSdk = 28
        targetSdk = 35
        versionCode = 21
        versionName = appVersionName
        // Empty in every build but a Mesh trial build of the dev app (debug below).
        buildConfigField("String", "MESH_TRIAL_RELAY", "\"\"")
        // WHY: the bundled programs (app/runtime/build-runtime.sh) are arm64 only, but ML Kit brings
        // native libs for all four ABIs, so the APK would advertise armeabi-v7a, x86 and x86_64 too and
        // install on phones it cannot run on. Filtering makes that honest at install time.
        ndk {
            abiFilters += listOf("arm64-v8a")
        }
    }

    signingConfigs {
        create("release") {
            storeFile = file(keystoreProperties.getProperty("storeFile", "release-keystore.jks"))
            storePassword = keystoreProperties.getProperty("storePassword", "")
            keyAlias = keystoreProperties.getProperty("keyAlias", "youcoded")
            keyPassword = keystoreProperties.getProperty("keyPassword", "")
        }

        // A committed app/debug.keystore gives CI dev builds one signature, so upgrades keep data.
        getByName("debug") {
            val stableDebugKeystore = file("debug.keystore")
            if (stableDebugKeystore.exists()) {
                storeFile = stableDebugKeystore
                storePassword = "android"
                keyAlias = "androiddebugkey"
                keyPassword = "android"
            }
        }
    }

    buildTypes {
        // Dev installs as a separate app beside the release; the namespace stays.
        debug {
            applicationIdSuffix = ".dev"
            versionNameSuffix = "-dev"
            // A Mesh trial build: -PmeshTrialFile=<file outside the repo> holding the trial relay's ws:// address.
            val meshTrial = providers.gradleProperty("meshTrialFile").orNull?.let { file(it).readText().trim() }.orEmpty()
            require(meshTrial.isEmpty() || Regex("ws://100\\.[0-9.]+:[0-9]+").matches(meshTrial)) { "meshTrialFile must hold ws://100.x.y.z:port" }
            resValue("string", "app_name", if (meshTrial.isEmpty()) "YouCoded Dev" else "YouCoded Mesh test")
            if (meshTrial.isNotEmpty()) buildConfigField("String", "MESH_TRIAL_RELAY", "\"$meshTrial\"")
            // A different backend port, or the Dev app collides with the released one and hangs on "Connecting...".
            buildConfigField("int", "BRIDGE_PORT", "9951")
            // Shrunk by R8 like the release, so the tested copy runs the code that ships. It stays debuggable.
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            signingConfig = signingConfigs.getByName("release")
            resValue("string", "app_name", "YouCoded")
            buildConfigField("int", "BRIDGE_PORT", "9901")
        }
    }

    // The bundled programs ship as jniLibs and must stay files on disk: only that folder may execute.
    packaging {
        jniLibs {
            useLegacyPackaging = true
            keepDebugSymbols += "**/*.so"
        }
    }

    // The runtime's programs name their package's files folder (/data/data/<applicationId>/files/usr/lib),
    // so each variant gets its own build of them (runtimeTasks below); the backend is the same for all.
    sourceSets {
        if (!ciPackagingDependencies) getByName("main").assets.srcDir(layout.buildDirectory.dir("backend-assets"))
        for (variant in listOf("debug", "release").filter { !ciPackagingDependencies }) {
            getByName(variant).jniLibs.srcDir(layout.buildDirectory.dir("runtime/$variant/jniLibs"))
            getByName(variant).assets.srcDir(layout.buildDirectory.dir("runtime/$variant/assets"))
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        // The stubbed android.jar then returns defaults instead of throwing, in EVERY JVM test (Log calls
        // need it). org.json comes from the real test dependency.
        unitTests.isReturnDefaultValues = true
    }
}

// Kotlin 2.4 removed `kotlinOptions`. Keep in step with compileOptions above.
kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

// Builds the page into assets/web (gitignored) before every APK: without it the app is a black screen.
// Gradle skips it while desktop/src is unchanged.
val bundleWebUi = tasks.register<Exec>("bundleWebUi") {
    description = "Build React UI from desktop/ and copy it into app/src/main/assets/web/"
    group = "build"

    val repoRoot = rootProject.projectDir  // youcoded/
    val desktopDir = File(repoRoot, "desktop")
    val script = File(repoRoot, "scripts/build-web-ui.sh")
    val outputDir = file("src/main/assets/web")

    workingDir = repoRoot

    // Inputs: anything that affects the built bundle. If none of these changed
    // since the last run, Gradle marks the task UP-TO-DATE and skips it.
    inputs.dir(File(desktopDir, "src")).withPropertyName("desktopSrc")
    inputs.file(File(desktopDir, "package.json")).withPropertyName("packageJson")
    inputs.file(File(desktopDir, "package-lock.json")).withPropertyName("packageLockJson")
    inputs.files(
        File(desktopDir, "vite.config.ts"),
        File(desktopDir, "tsconfig.json"),
        File(desktopDir, "tsconfig.node.json"),
        File(desktopDir, "index.html"),
    ).withPropertyName("buildConfig").optional()
    inputs.file(script).withPropertyName("script")
    outputs.dir(outputDir).withPropertyName("webBundle")

    if (OperatingSystem.current().isWindows) {
        // On Windows bash may not be on PATH: fall back to Git for Windows.
        val pathBash = (System.getenv("PATH") ?: "")
            .split(File.pathSeparator)
            .asSequence()
            .filter { it.isNotBlank() }
            .map { File(it, "bash.exe") }
            .firstOrNull { it.isFile }
        val bashExe = pathBash
            ?: File("C:\\Program Files\\Git\\usr\\bin\\bash.exe").takeIf { it.isFile }
            ?: throw GradleException(
                "bash.exe not found on PATH or at the standard Git for Windows location. " +
                "Install Git for Windows, or run `bash scripts/build-web-ui.sh` manually before assembling."
            )
        commandLine = listOf(bashExe.absolutePath, script.absolutePath)
    } else {
        commandLine = listOf("bash", script.absolutePath)
    }
}

// preBuild covers every variant and task that produces an APK or AAB.
if (!ciPackagingDependencies) {
    tasks.matching { it.name == "preBuild" }.configureEach {
        dependsOn(bundleWebUi)
    }
}

// The programs and the backend are cached by Gradle: rebuilt when scripts, pins or desktop source change.
fun bashCommand(script: File, vararg args: String): List<String> = listOf("bash", script.absolutePath) + args

val buildBackend = tasks.register<Exec>("buildBackend") {
    description = "Pack the desktop backend for the phone (app/runtime/build-backend.sh)"
    group = "build"
    // The backend compiles with the desktop's dependencies, which bundleWebUi installs, so it runs first.
    dependsOn(bundleWebUi)
    val repoRoot = rootProject.projectDir
    val script = file("runtime/build-backend.sh")
    val out = layout.buildDirectory.dir("backend").get().asFile
    val assetsOut = layout.buildDirectory.dir("backend-assets").get().asFile
    inputs.file(script)
    inputs.file(file("runtime/bundle-backend.mjs"))
    inputs.file(file("runtime/preserve-npm-legal.py"))
    inputs.dir(File(repoRoot, "desktop/src/main"))
    inputs.dir(File(repoRoot, "desktop/src/shared"))
    inputs.dir(File(repoRoot, "desktop/hook-scripts"))
    // The backend also takes some renderer modules, the skill registry and these files: all are inputs.
    inputs.dir(File(repoRoot, "desktop/src/renderer"))
    inputs.file(File(repoRoot, "desktop/package.json"))
    inputs.file(File(repoRoot, "desktop/scripts/install-hooks.js"))
    inputs.file(File(repoRoot, "desktop/tsconfig.json"))
    inputs.file(File(repoRoot, "desktop/package-lock.json"))
    outputs.dir(assetsOut)
    commandLine(bashCommand(script, out.absolutePath))
    doLast {
        assetsOut.mkdirs()
        File(out, "backend.tgz").copyTo(File(assetsOut, "backend.tgz"), overwrite = true)
    }
}

val runtimeTasks = mutableMapOf<String, org.gradle.api.tasks.TaskProvider<Exec>>()
val variantAppIds = mapOf("Debug" to "com.youcoded.app.dev", "Release" to "com.youcoded.app")
for ((variant, appId) in variantAppIds) {
    val runtimeTask = tasks.register<Exec>("buildRuntime$variant") {
        description = "Build the phone's programs for $appId (app/runtime/build-runtime.sh)"
        group = "build"
        val out = layout.buildDirectory.dir("runtime/${variant.replaceFirstChar { it.lowercase() }}").get().asFile
        dependsOn(bundleWebUi) // node-pty source is an exact runtime build input too.
        // WHY: Python tests generate bytecode inside this source directory.
        // It is neither authored runtime input nor included in source evidence;
        // treating it as input can rebuild every native variant spuriously.
        inputs.files(fileTree("runtime") { exclude("**/__pycache__/**", "**/*.pyc") })
        // WHY: native headers/sources and lock/config changes must invalidate runtime evidence too.
        inputs.files(rootProject.file("desktop/package.json"), rootProject.file("desktop/package-lock.json"),
            rootProject.file("gradle.properties"), rootProject.file("build.gradle.kts"), rootProject.file("settings.gradle.kts"))
        inputs.dir(rootProject.file("desktop/node_modules/node-pty/src"))
        inputs.dir(rootProject.file("desktop/node_modules/node-pty/third_party"))
        inputs.dir(rootProject.file("desktop/node_modules/node-pty/node_modules/node-addon-api"))
        inputs.property("collectSources", providers.environmentVariable("YOUCODED_COLLECT_SOURCES").orElse("0"))
        inputs.dir(file("src/main/kotlin/com/youcoded/app/runtime"))
        inputs.files(rootProject.file("LICENSE"), rootProject.file("TERMS.md"), file("build.gradle.kts"))
        outputs.dir(out)
        commandLine(bashCommand(file("runtime/build-runtime.sh"), appId, out.absolutePath))
    }
    runtimeTasks[variant] = runtimeTask
    if (!ciPackagingDependencies) {
        tasks.matching { it.name == "pre${variant}Build" }.configureEach {
            dependsOn(runtimeTask, buildBackend)
        }
    }
}

if (ciPackagingDependencies) {
    androidComponents.onVariants { variant ->
        val capital = variant.name.replaceFirstChar { it.uppercaseChar() }
        val payload = tasks.register<SpeedPayloadTask>("materialize${capital}SpeedPayload") {
            dependsOn(bundleWebUi, buildBackend, runtimeTasks.getValue(capital))
            webDirectory.set(layout.projectDirectory.dir("src/main/assets/web"))
            backendDirectory.set(layout.buildDirectory.dir("backend-assets"))
            runtimeDirectory.set(layout.buildDirectory.dir("runtime/${variant.name}"))
            assetDirectory.set(layout.buildDirectory.dir("speed-payload/${variant.name}/assets"))
            nativeDirectory.set(layout.buildDirectory.dir("speed-payload/${variant.name}/jniLibs"))
        }
        // WHY: public AGP source registration propagates producer dependencies
        // to merge, lint and future consumers without guessing task names.
        variant.sources.assets?.addGeneratedSourceDirectory(payload, SpeedPayloadTask::assetDirectory)
        variant.sources.jniLibs?.addGeneratedSourceDirectory(payload, SpeedPayloadTask::nativeDirectory)
        // Lint reads the generated asset roots, so its whole task family runs after the producer. Longest
        // variant name first, so a longer one is not matched by a shorter prefix.
        tasks.matching { task ->
            task.name.contains("lint", ignoreCase = true) &&
                variantAppIds.keys.sortedByDescending { it.length }.firstOrNull {
                    task.name.contains(it, ignoreCase = true)
                } == capital
        }.configureEach {
            dependsOn(payload)
        }
    }
}

dependencies {
    // Compose BOM
    val composeBom = platform("androidx.compose:compose-bom:2024.12.01")
    implementation(composeBom)
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-core")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")

    // Serves the bundled page over https://appassets.androidplatform.net instead of file://.
    implementation("androidx.webkit:webkit:1.12.1")



    // Unpacking the backend and data files the app ships (RuntimeInstaller.kt).
    implementation("org.apache.commons:commons-compress:1.28.0")

    // Security: encrypted credential storage for paired device passwords
    implementation("androidx.security:security-crypto:1.1.0-alpha06")

    // QR code scanning for remote desktop pairing
    implementation("com.google.mlkit:barcode-scanning:17.3.0")
    implementation("androidx.camera:camera-core:1.4.1")
    implementation("androidx.camera:camera-camera2:1.4.1")
    implementation("androidx.camera:camera-lifecycle:1.4.1")
    implementation("androidx.camera:camera-view:1.4.1")

    debugImplementation("androidx.compose.ui:ui-tooling")

    // Unit tests
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20260719")
}
