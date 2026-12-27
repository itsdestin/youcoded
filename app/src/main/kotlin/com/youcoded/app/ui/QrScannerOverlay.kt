package com.youcoded.app.ui

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import android.view.ViewGroup
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.youcoded.app.ui.theme.CascadiaMono
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.common.InputImage
import java.util.concurrent.Executors

/**
 * The camera is bound to the Activity, so removing the overlay does not stop it: release everything
 * here, each step isolated.
 */
internal class QrScannerSession(
    private val unbindCamera: () -> Unit,
    private val closeScanner: () -> Unit,
    private val shutdownExecutor: () -> Unit,
) {
    @Volatile var released = false
        private set

    fun release() {
        if (released) return
        released = true
        runCatching(unbindCamera)
        runCatching(closeScanner)
        runCatching(shutdownExecutor)
    }
}

/**
 * What a scan is for. WHY (2026-12-07): the scanner only ever accepted codes starting with "http" (the computer-pairing link). The Mesh
 * "Join" code starts with "youcoded-pair:", so without a kind it would be scanned and then silently ignored. Each kind accepts only its own
 * shape and has its own words; anything else is never handed to the page. The page still treats what it gets as untrusted text.
 * Plain enum, no Android types, so a unit test can pin it.
 */
enum class QrScanKind(val title: String, val hint: String, private val prefix: String, private val maxLen: Int) {
    PAIR_COMPUTER("Scan your computer’s QR code", "Point the camera at the QR code in YouCoded’s settings on your computer", "http", 2048),
    MESH_DEVICE("Scan the code", "Point the camera at the code on your other device", "youcoded-pair:", 512);

    fun accepts(raw: String): Boolean = raw.length <= maxLen && raw.trimStart().startsWith(prefix, ignoreCase = true)

    companion object {
        /** The page names the kind; anything unknown or missing keeps the old computer-pairing behaviour. */
        fun fromWire(s: String?): QrScanKind = if (s == "mesh-device") MESH_DEVICE else PAIR_COMPUTER
    }
}

/** Full-screen CameraX + ML Kit scanner: onScanned(url) or onDismiss. */
@SuppressLint("UnsafeOptInUsageError")
@Composable
fun QrScannerOverlay(
    onScanned: (String) -> Unit,
    onDismiss: () -> Unit,
    kind: QrScanKind = QrScanKind.PAIR_COMPUTER,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    var hasCameraPermission by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        )
    }

    var cameraFailed by remember { mutableStateOf(false) }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted -> hasCameraPermission = granted }

    LaunchedEffect(Unit) {
        if (!hasCameraPermission) {
            permissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    // Back closes the scanner, not what is behind it: registered after the activity's own callback, so it wins.
    BackHandler { onDismiss() }

    // Permission may be granted in the phone's settings while this is open.
    DisposableEffect(lifecycleOwner) {
        val watcher = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                hasCameraPermission = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
            }
        }
        lifecycleOwner.lifecycle.addObserver(watcher)
        onDispose { lifecycleOwner.lifecycle.removeObserver(watcher) }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black),
    ) {
        if (hasCameraPermission && !cameraFailed) {
            var scanned by remember { mutableStateOf(false) }

            // WHY: created once per open and closed in onDispose below. Before, every open made a
            // new analysis thread and ML Kit client that were never cleaned up.
            val analysisExecutor = remember { Executors.newSingleThreadExecutor() }
            val barcodeScanner = remember { BarcodeScanning.getClient() }
            var boundProvider by remember { mutableStateOf<ProcessCameraProvider?>(null) }
            val session = remember {
                QrScannerSession(
                    unbindCamera = { boundProvider?.unbindAll() },
                    closeScanner = { barcodeScanner.close() },
                    shutdownExecutor = { analysisExecutor.shutdown() },
                )
            }
            // WHY: runs when the overlay leaves the screen (scan done, Close, or permission lost)
            // so the camera stops with it rather than with the activity.
            DisposableEffect(Unit) {
                onDispose { session.release() }
            }

            AndroidView(
                factory = { ctx ->
                    val previewView = PreviewView(ctx).apply {
                        layoutParams = ViewGroup.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT,
                        )
                    }

                    val cameraProviderFuture = ProcessCameraProvider.getInstance(ctx)
                    cameraProviderFuture.addListener({
                        // WHY: the overlay may already be gone by the time the camera service
                        // answers; binding then would start a camera nobody can see or stop.
                        if (session.released) return@addListener
                        val preview = Preview.Builder().build().also {
                            it.surfaceProvider = previewView.surfaceProvider
                        }

                        val analysis = ImageAnalysis.Builder()
                            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                            .build()
                            .also { imageAnalysis ->
                                imageAnalysis.setAnalyzer(analysisExecutor) { imageProxy ->
                                    val mediaImage = imageProxy.image
                                    // WHY: a frame already in flight when the overlay closes must not
                                    // reach the closed barcode reader; drop it and free the frame.
                                    if (session.released) {
                                        imageProxy.close()
                                    } else if (mediaImage != null && !scanned) {
                                        val image = InputImage.fromMediaImage(
                                            mediaImage, imageProxy.imageInfo.rotationDegrees
                                        )
                                        barcodeScanner.process(image)
                                            .addOnSuccessListener { barcodes ->
                                                for (barcode in barcodes) {
                                                    val rawValue = barcode.rawValue
                                                    if (rawValue != null && kind.accepts(rawValue) && !scanned) {
                                                        scanned = true
                                                        onScanned(rawValue)
                                                    }
                                                }
                                            }
                                            .addOnCompleteListener {
                                                imageProxy.close()
                                            }
                                    } else {
                                        imageProxy.close()
                                    }
                                }
                            }

                        try {
                            // WHY: .get() moved inside the try so a camera-service failure is logged
                            // instead of crashing the app (same review finding).
                            val cameraProvider = cameraProviderFuture.get()
                            boundProvider = cameraProvider
                            cameraProvider.unbindAll()
                            cameraProvider.bindToLifecycle(
                                lifecycleOwner,
                                CameraSelector.DEFAULT_BACK_CAMERA,
                                preview,
                                analysis,
                            )
                        } catch (e: Exception) {
                            android.util.Log.e("QrScanner", "Camera binding failed", e)
                            cameraFailed = true
                        }
                    }, ContextCompat.getMainExecutor(ctx))

                    previewView
                },
                modifier = Modifier.fillMaxSize(),
            )

            // Overlay UI
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .padding(24.dp),
                verticalArrangement = Arrangement.SpaceBetween,
            ) {
                // Header
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        Icons.Default.Close,
                        contentDescription = "Close",
                        tint = Color.White,
                        modifier = Modifier
                            .size(24.dp)
                            .clickable { onDismiss() },
                    )
                    Spacer(Modifier.width(12.dp))
                    Text(
                        kind.title,
                        fontSize = 16.sp,
                        fontFamily = CascadiaMono,
                        color = Color.White,
                    )
                }

                // Center target area
                Box(
                    modifier = Modifier
                        .align(Alignment.CenterHorizontally)
                        .size(200.dp)
                        .border(2.dp, Color.White.copy(alpha = 0.5f), RoundedCornerShape(12.dp)),
                )

                // Footer hint
                Text(
                    kind.hint,
                    fontSize = 12.sp,
                    fontFamily = CascadiaMono,
                    color = Color.White.copy(alpha = 0.7f),
                    modifier = Modifier.align(Alignment.CenterHorizontally),
                )
            }
        } else {
            // No camera permission, or the camera did not start
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Text(
                    if (cameraFailed) "The camera didn’t start. Use Enter manually." else "Camera permission required",
                    fontSize = 14.sp,
                    fontFamily = CascadiaMono,
                    color = Color(0xFF999999),
                )
                if (!cameraFailed) {
                    Spacer(Modifier.height(8.dp))
                    Text(
                        // Once refused twice Android never asks again, so say both ways on.
                        "Or close this and use Enter manually.",
                        fontSize = 12.sp,
                        fontFamily = CascadiaMono,
                        color = Color(0xFF999999),
                    )
                    Spacer(Modifier.height(16.dp))
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background(Color(0xFF333333))
                            .clickable {
                                // A phone without that screen: the button does nothing, the line above names the other way.
                                runCatching {
                                    context.startActivity(
                                        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))
                                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                                    )
                                }
                            }
                            .padding(horizontal = 16.dp, vertical = 10.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            "Open phone settings",
                            fontSize = 13.sp,
                            fontFamily = CascadiaMono,
                            color = Color(0xFFE0E0E0),
                        )
                    }
                }
                Spacer(Modifier.height(8.dp))
                Box(
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .background(Color(0xFF333333))
                        .clickable { onDismiss() }
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        "Close",
                        fontSize = 13.sp,
                        fontFamily = CascadiaMono,
                        color = Color(0xFFE0E0E0),
                    )
                }
            }
        }
    }
}
