package com.powlshaw.app

import android.app.Activity
import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.res.Configuration
import android.database.Cursor
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.ProxyInfo
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.ViewTreeObserver
import android.view.Window
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResult
import androidx.annotation.MainThread
import androidx.core.content.FileProvider
import androidx.core.view.*
import androidx.lifecycle.Lifecycle
import app.tauri.annotation.*
import app.tauri.plugin.*
import java.io.Closeable
import java.io.File
import java.io.FileNotFoundException
import java.lang.ref.WeakReference
import java.net.URI
import java.net.URISyntaxException
import java.net.URLDecoder
import java.security.MessageDigest
import java.util.ArrayDeque
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONArray
import org.json.JSONObject

@InvokeArg
class VaultArgs {
    lateinit var op: String
    lateinit var key: String
    var value: String? = null
}

@InvokeArg
class BackInterceptArgs {
    var enabled = false
}

@InvokeArg
class SelectionMenuArgs {
    var enabled = false
    var sequence: Long? = null
}

@InvokeArg
class VolumeTurnArgs {
    var enabled = false
    var blocked: Boolean? = null
}

@InvokeArg
class TakePendingOAuthArgs {
    var nonce: String? = null
}

@InvokeArg
class SavePngArgs {
    var generation: Long = -1
    lateinit var filename: String
    lateinit var base64Png: String
    var bookKey: String? = null
    var scopeKey: String? = null
}

@InvokeArg
class ClearShareCacheArgs {
    var generation: Long = -1
    var bookKey: String? = null
    var scopeKey: String? = null
}

@InvokeArg
class ShareFileArgs {
    lateinit var path: String
    var filename: String? = null
    var mimeType: String? = null
}

@InvokeArg
class StorageGrantArgs {
    lateinit var uri: String
}

internal fun safeTop(statusVisible: Boolean, status: Int, cutout: Int, caption: Int): Int =
    maxOf(if (statusVisible) status else 0, cutout, caption)

// The deadline covers both queueing and provider I/O. A provider may ignore
// cancellation, so the timer must be independent of the two open workers.
internal class SafDescriptorQueue(
    private val workers: ThreadPoolExecutor,
    private val deadlines: ScheduledExecutorService,
    private val timeoutMs: Long = 15_000L,
) {
    fun <T : Closeable> submit(
        open: () -> T,
        cancel: () -> Unit,
        detach: (T) -> Int,
        closeFd: (Int) -> Unit,
        resolve: (Int) -> Unit,
        reject: () -> Unit,
    ) {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        fun remainingNanos() = deadline - System.nanoTime()
        val settled = AtomicBoolean()
        lateinit var alarm: ScheduledFuture<*>
        val task = Runnable {
            var claimed = false
            var fd = -1
            try {
                if (settled.get()) return@Runnable
                check(remainingNanos() > 0)
                open().use {
                    // A late reply stays owned by use, even if the timer is delayed.
                    check(remainingNanos() > 0)
                    if (!settled.compareAndSet(false, true)) return@Runnable
                    claimed = true
                    fd = detach(it)
                }
                resolve(fd)
            } catch (_: Exception) {
                // After detach we own the raw descriptor until resolve succeeds.
                if (fd >= 0) runCatching { closeFd(fd) }
                if (claimed || settled.compareAndSet(false, true)) reject()
            } finally {
                alarm.cancel(false)
            }
        }
        alarm = deadlines.schedule({
            if (settled.compareAndSet(false, true)) {
                val queued = workers.remove(task)
                try {
                    reject()
                } finally {
                    if (!queued) cancel()
                }
            }
        }, remainingNanos(), TimeUnit.NANOSECONDS)
        try {
            workers.execute(task)
            // The submitting thread could have paused between scheduling and enqueueing.
            if (settled.get()) workers.remove(task)
        } catch (_: RejectedExecutionException) {
            alarm.cancel(false)
            if (settled.compareAndSet(false, true)) reject()
        }
    }
}

internal data class InsetSnapshot(val values: List<Int>, val density: Float, val scale: Float)

// Main thread only. Each posted frame owns its latest complete snapshot, even
// when a burst returns to the previously delivered geometry before the flush.
internal class InsetFrames(
    private val post: (Runnable) -> Unit,
    private val cancel: (Runnable) -> Unit,
    private val refresh: (InsetSnapshot) -> InsetSnapshot?,
    private val deliver: (InsetSnapshot, (Boolean) -> Unit) -> Unit,
) {
    private var generation = 0L
    private var lastAttempt: InsetSnapshot? = null
    private var delivered: InsetSnapshot? = null
    private var pending: Frame? = null

    private inner class Frame(var latest: InsetSnapshot) : Runnable {
        override fun run() {
            if (pending !== this) return
            pending = null
            // Pixels may have returned to the previous tuple while the scale changed.
            val current = refresh(latest) ?: return invalidate()
            if (current != delivered) send(current)
        }
    }

    fun invalidate() {
        generation++
        pending?.let { cancel(it) }
        pending = null
        lastAttempt = null
        delivered = null
    }

    fun scaleChanged(density: Float, scale: Float): Boolean =
        lastAttempt?.let { it.density != density || it.scale != scale } ?: false

    fun submit(snapshot: InsetSnapshot) {
        if (scaleChanged(snapshot.density, snapshot.scale)) invalidate()
        val frame = pending
        when {
            frame != null -> frame.latest = snapshot
            lastAttempt == null -> send(snapshot)
            snapshot != delivered -> enqueue(snapshot)
        }
    }

    private fun enqueue(snapshot: InsetSnapshot) {
        val next = Frame(snapshot)
        pending = next
        post(next)
    }

    private fun send(snapshot: InsetSnapshot) {
        // A navigation or a newer evaluation supersedes this acknowledgement,
        // even if both documents have the same WebView and identical pixels.
        val request = ++generation
        lastAttempt = snapshot
        delivered = null
        deliver(snapshot) { applied ->
            if (request == generation) {
                if (applied) delivered = snapshot
                else if (pending == null) enqueue(snapshot)
            }
        }
    }
}

@InvokeArg
class ChromeArgs {
    lateinit var surfaceHex: String
    var isDarkIcons = true
    var hideStatusBar = false
    var reconcile = true
    var volumeTurnBlocked: Boolean? = null
    var revision = 0L
}

@InvokeArg
class PickArgs {
    var folder = false
    var multiple = true
    var persist = false
    var allFiles = false
}

internal object SafFolderFilter {
    const val MAX_SCAN_DEPTH = 16
    const val FILE_LIMIT = 5000

    private val extensions = setOf("epub", "txt", "md", "markdown", "cbz", "zip", "mobi", "azw3")
    private val mimeExtensions = mapOf(
        "application/epub+zip" to ".epub",
        "text/plain" to ".txt",
        "text/markdown" to ".md",
        "application/vnd.comicbook+zip" to ".cbz",
        "application/zip" to ".zip",
        "application/x-zip-compressed" to ".zip",
        "application/x-mobipocket-ebook" to ".mobi",
        "application/vnd.amazon.ebook" to ".azw3",
    )
    private val ignoredDirs = setOf(
        "android", "dcim", "__macosx", "node_modules", "\$recycle.bin",
        "system volume information", "lost+found",
    )
    private val unsafeChars = Regex("""[\p{Cc}:/\\]""")

    private fun fileLeaf(rawName: String?) = rawName.orEmpty()
        .substringAfterLast('/').substringAfterLast('\\').trimStart().trimEnd { it == '.' || it.isWhitespace() }

    fun ebookExtension(mimeType: String?): String? =
        mimeExtensions[mimeType.orEmpty().substringBefore(';').trim().lowercase()]

    fun isSupportedEbook(rawName: String?, mimeType: String?): Boolean {
        if (mimeType == DocumentsContract.Document.MIME_TYPE_DIR) return false
        val extension = fileLeaf(rawName).substringAfterLast('.', "")
        return if (extension.isEmpty()) ebookExtension(mimeType) != null else extension.lowercase() in extensions
    }

    fun isIgnoredDirName(rawName: String?): Boolean {
        val name = rawName.orEmpty().trim()
        return name.startsWith('.') || name.lowercase() in ignoredDirs
    }

    fun sanitizeFileName(rawName: String?, mimeType: String? = null): String {
        val name = fileLeaf(rawName).replace(unsafeChars, "_").ifBlank { "book" }
        return if ('.' in name) name else name + ebookExtension(mimeType).orEmpty()
    }

    fun sanitizeSubfolderName(rawName: String?): String = rawName.orEmpty().trim()
        .replace(unsafeChars, "_").takeUnless { it.isBlank() || it == "." || it == ".." } ?: "folder"

    fun extractTreeRootName(treeDocId: String?, displayName: String? = null): String {
        fun clean(value: String?) = value.orEmpty().filterNot { it.isISOControl() }.trim()

        return clean(displayName).ifBlank {
            val path = treeDocId.orEmpty().substringAfterLast(':').trim().trimEnd('/')
            clean(path.substringAfterLast('/')).ifBlank { "已选文件夹" }
        }
    }

    fun atFileLimit(fileCount: Int) = fileCount >= FILE_LIMIT
}

internal fun isValidDeleteUri(value: String?): Boolean {
    if (value.isNullOrBlank() || !value.startsWith("content://")) return false
    if (value.any { it.isISOControl() }) return false
    val uri = try {
        URI(value)
    } catch (_: URISyntaxException) {
        return false
    }
    // Check decoded components too, so an escaped line break or NUL cannot reach the provider.
    return !uri.authority.isNullOrBlank() && uri.path.orEmpty().trim('/').isNotBlank() &&
        uri.schemeSpecificPart.orEmpty().none { it.isISOControl() } &&
        uri.fragment.orEmpty().none { it.isISOControl() }
}

internal class SafFolderQueue(rootId: String) {
    data class FolderFrame(val docId: String, val depth: Int, val topSubfolder: String?)

    private val visitedDirIds = HashSet<String>()
    private val queue = ArrayDeque<FolderFrame>()

    init {
        visitedDirIds.add(rootId)
        queue.addLast(FolderFrame(rootId, 0, null))
    }

    fun next(): FolderFrame? = queue.pollFirst()

    fun enqueue(parent: FolderFrame, childDocId: String, rawName: String?) {
        if (parent.depth < SafFolderFilter.MAX_SCAN_DEPTH &&
            !SafFolderFilter.isIgnoredDirName(rawName) && visitedDirIds.add(childDocId)) {
            val top = parent.topSubfolder ?: SafFolderFilter.sanitizeSubfolderName(rawName)
            queue.addLast(FolderFrame(childDocId, parent.depth + 1, top))
        }
    }
}

@InvokeArg
class BackupArgs {
    lateinit var path: String
}

@TauriPlugin
class SystemChromePlugin(host: Activity) : Plugin(host) {
    private val appContext = host.applicationContext
    private val store by lazy { LegacySecureStorageBridge(appContext) }
    private var hostRef = WeakReference(host)
    private var webRef = WeakReference<WebView>(null)
    private var webViewType: Class<out WebView>? = null
    private var lastChrome: ChromeArgs? = null
    private var rotation: Int? = null
    private var selectionSequence = -1L
    @Volatile private var desiredSelection: SelectionMenuArgs? = null
    private var volumeEnabled = false
    private var volumeBlocked: Boolean? = null
    private var picker: PickArgs? = null
    private var scan: CancellationSignal? = null
    private fun activeHost() = hostRef.get()?.takeUnless { it.isDestroyed || it.isFinishing }
    private val view: WebView?
        get() = webRef.get()?.takeIf {
            it.isAttachedToWindow && it.rootView === activeHost()?.window?.decorView
        }
    private val backCallback = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            view?.evaluateJavascript("window.dispatchEvent(new CustomEvent('ps-native-back'))", null)
        }
    }

    companion object {
        private val mainHandler = Handler(Looper.getMainLooper())
        private val pickerExecutor = Executors.newSingleThreadExecutor()
        // Slow SAF providers must not occupy the UI, scan or delete threads.
        private val descriptorExecutor = ThreadPoolExecutor(
            2, 2, 30L, TimeUnit.SECONDS, ArrayBlockingQueue<Runnable>(64),
        ).apply { allowCoreThreadTimeOut(true) }
        private val descriptors = SafDescriptorQueue(
            descriptorExecutor,
            ScheduledThreadPoolExecutor(1).apply { removeOnCancelPolicy = true },
        )
        private const val DELETE_TIMEOUT_MS = 30_000L
        // A blocked provider can occupy at most one delete worker and cannot stall folder scans.
        private val deleteExecutor = ThreadPoolExecutor(
            1, 1, DELETE_TIMEOUT_MS, TimeUnit.MILLISECONDS, ArrayBlockingQueue<Runnable>(64),
        ).apply { allowCoreThreadTimeOut(true) }
        private val pngExecutor = Executors.newSingleThreadExecutor()
        private val pendingPngs = mutableSetOf<File>()
        private var shareGeneration = 0L
        // Legacy files have only the numeric createTempFile suffix. A scoped purge skips them.
        private const val TAG = "([A-Za-z0-9_-]{43}|~)"
        private val cachedPngName = Regex("""powlshaw-(?:$TAG\.$TAG\.)?-?\d+\.png""")

        // MainActivity, WebView binding and command consumption all use the main thread.
        private const val OAUTH_LIMIT = 8
        private const val OAUTH_TTL_MS = 5 * 60_000L
        private val oauthNonce = Regex("[A-Za-z0-9_-]{16,128}")
        private class PendingOAuth(val url: String, val expiresAt: Long)
        private val pendingOAuth = linkedMapOf<String, PendingOAuth>()
        private val expireOAuth = Runnable { prunePendingOAuth() }

        // Keep one timer for the oldest entry. Recheck elapsed time on access after device sleep.
        private fun prunePendingOAuth() {
            val now = SystemClock.elapsedRealtime()
            pendingOAuth.values.removeAll { it.expiresAt <= now }
            mainHandler.removeCallbacks(expireOAuth)
            val next = pendingOAuth.values.firstOrNull() ?: return
            mainHandler.postDelayed(expireOAuth, next.expiresAt - now)
        }

        @MainThread
        fun captureOAuth(intent: Intent?) {
            val uri = intent?.data ?: return
            if (intent.action != Intent.ACTION_VIEW || uri.scheme != "com.powlshaw.app" ||
                uri.host != "oauth" || uri.encodedAuthority != "oauth" ||
                (uri.encodedPath != "/gdrive" && uri.encodedPath != "/onedrive") || uri.fragment != null) return

            // Match Rust's form decoding. Split before decoding so escaped separators stay in the value.
            val rawQuery = uri.encodedQuery?.takeIf { it.isNotEmpty() } ?: return
            val fields = rawQuery.split('&')
            if (fields.size < 2 || fields.size > 16) return
            val params = mutableMapOf<String, String>()
            try {
                for (field in fields) {
                    if (field.isEmpty()) continue
                    val key = URLDecoder.decode(field.substringBefore('='), "UTF-8")
                    val value = URLDecoder.decode(field.substringAfter('=', ""), "UTF-8")
                    if (params.put(key, value) != null) return
                }
            } catch (_: IllegalArgumentException) {
                return
            }
            val direct = "state" in params
            if (direct && uri.encodedPath != "/onedrive") return
            val key = if (direct) "state" else "nonce"
            val allowed = if (direct) setOf(key, "code", "error", "session_state", "error_description")
                          else setOf(key, "code", "error")
            if (params.keys.any { it !in allowed } || ("code" in params) == ("error" in params)) return
            val state = params[key] ?: return
            if (!oauthNonce.matches(state)) return
            val nonce = if (direct) "direct_pkce:mobile:$state" else state
            for (result in listOfNotNull(params["code"], params["error"], params["session_state"])) {
                if (result.isEmpty() || result.toByteArray().size > 2048 ||
                    result.any { it.isWhitespace() || it.isISOControl() || it == '\uFFFD' }) return
            }
            params["error_description"]?.let {
                if ("error" !in params || it.toByteArray().size !in 1..4096) return
            }

            // Reinsert retries at the newest position without displacing a different attempt.
            pendingOAuth.remove(nonce)
            // Rust requires an absent fragment. Preserve the encoded query verbatim.
            val url = uri.toString()
            pendingOAuth[nonce] = PendingOAuth(url, SystemClock.elapsedRealtime() + OAUTH_TTL_MS)
            if (pendingOAuth.size > OAUTH_LIMIT) pendingOAuth.remove(pendingOAuth.keys.first())
            prunePendingOAuth()
        }

        @Suppress("DEPRECATION")
        fun prepare(window: Window) {
            WindowCompat.setDecorFitsSystemWindows(window, false)
            window.statusBarColor = Color.TRANSPARENT
            window.navigationBarColor = Color.TRANSPARENT
            if (Build.VERSION.SDK_INT >= 29) {
                window.isNavigationBarContrastEnforced = false
                window.isStatusBarContrastEnforced = false
            }
        }
    }

    // Tauri may keep an already-loaded plugin across a singleTask host recreation.
    // The application observer must not keep the plugin or the old window alive.
    private class HostLifecycle(plugin: SystemChromePlugin) : Application.ActivityLifecycleCallbacks {
        private val owner = WeakReference(plugin)

        override fun onActivityResumed(activity: Activity) {
            if (activity !is MainActivity) return
            val plugin = owner.get()
                ?: return activity.application.unregisterActivityLifecycleCallbacks(this)
            plugin.trackHost(activity)
            val decor = activity.window.decorView
            decor.post {
                if (plugin.activeHost() === activity && plugin.view != null) {
                    plugin.restoreReader(activity)
                }
                if (plugin.activeHost() !== activity || plugin.view != null || plugin.webViewType == null) {
                    return@post
                }
                // Wry may insert the replacement WebView after the first resume.
                val observer = decor.viewTreeObserver
                observer.removeOnGlobalLayoutListener(plugin.awaitWebView)
                observer.addOnGlobalLayoutListener(plugin.awaitWebView)
                plugin.awaitWebView.onGlobalLayout()
            }
        }

        override fun onActivityDestroyed(activity: Activity) {
            val plugin = owner.get()
            if (plugin == null) {
                activity.application.unregisterActivityLifecycleCallbacks(this)
            } else if (plugin.hostRef.get() === activity) {
                plugin.detachView()
                plugin.hostRef.clear()
                plugin.cancelScan()
                if (activity.isFinishing) {
                    plugin.unregisterNetworkCallback()
                    activity.application.unregisterActivityLifecycleCallbacks(this)
                }
            }
        }

        override fun onActivityCreated(activity: Activity, state: Bundle?) {
            if (activity is MainActivity) owner.get()?.trackHost(activity)
        }
        override fun onActivityStarted(activity: Activity) {}
        override fun onActivityPaused(activity: Activity) {
            owner.get()?.takeIf { it.hostRef.get() === activity }?.resetSelection()
        }
        override fun onActivityStopped(activity: Activity) {}
        override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
    }

    private var networkCallbackRegistered = false
    private val publishNetworkRunnable = Runnable { emitNetworkSnapshot() }
    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = scheduleNetworkEmit()
        override fun onLost(network: Network) = scheduleNetworkEmit()
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) = scheduleNetworkEmit()
        override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) = scheduleNetworkEmit()
    }

    init {
        host.application.registerActivityLifecycleCallbacks(HostLifecycle(this))
        registerNetworkCallback()
    }

    private fun connectivityManager(): ConnectivityManager? =
        appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

    private fun registerNetworkCallback() {
        if (networkCallbackRegistered) return
        val cm = connectivityManager() ?: return
        runCatching {
            cm.registerDefaultNetworkCallback(networkCallback)
            networkCallbackRegistered = true
        }
    }

    private fun unregisterNetworkCallback() {
        mainHandler.removeCallbacks(publishNetworkRunnable)
        if (!networkCallbackRegistered) return
        val cm = connectivityManager() ?: return
        runCatching { cm.unregisterNetworkCallback(networkCallback) }
        networkCallbackRegistered = false
    }

    private fun scheduleNetworkEmit() {
        mainHandler.removeCallbacks(publishNetworkRunnable)
        mainHandler.postDelayed(publishNetworkRunnable, 300L)
    }

    private fun formatProxyUrl(scheme: String, host: String?, port: Int): String? {
        val h = host?.trim()?.takeIf { it.isNotEmpty() && !it.any { c -> c.isWhitespace() } } ?: return null
        if (port !in 1..65535) return null
        val bracketed = if (h.contains(':') && !h.startsWith("[")) "[$h]" else h
        return "$scheme://$bracketed:$port"
    }

    private fun readNetworkSnapshot(): JSObject {
        val cm = connectivityManager()
        val activeNetwork = runCatching { cm?.activeNetwork }.getOrNull()
        val caps = runCatching { activeNetwork?.let { cm?.getNetworkCapabilities(it) } }.getOrNull()
        val linkProps = runCatching { activeNetwork?.let { cm?.getLinkProperties(it) } }.getOrNull()

        val vpnActive = caps?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true
        val networkType = when {
            activeNetwork == null || caps == null -> "offline"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            vpnActive -> if (runCatching { cm?.isActiveNetworkMetered }.getOrNull() == false) "wifi" else "cellular"
            else -> "unknown"
        }
        val metered = when {
            activeNetwork == null -> true
            caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) -> false
            else -> runCatching { cm?.isActiveNetworkMetered }.getOrNull() ?: (networkType == "cellular")
        }

        val proxyInfo: ProxyInfo? = linkProps?.httpProxy ?: runCatching { cm?.defaultProxy }.getOrNull()
        var httpProxy: String? = null
        var httpsProxy: String? = null
        var pacUrl: String? = null
        val bypass = JSONArray()

        if (proxyInfo != null) {
            val pac = proxyInfo.pacFileUrl?.toString()?.takeIf { it.isNotEmpty() && it != "null" }
            if (pac != null) {
                pacUrl = pac
            } else {
                val url = formatProxyUrl("http", proxyInfo.host, proxyInfo.port)
                if (url != null) {
                    httpProxy = url
                    httpsProxy = url
                }
            }
            for (entry in proxyInfo.exclusionList) {
                val trimmed = entry?.trim()
                if (!trimmed.isNullOrEmpty()) bypass.put(trimmed)
            }
        }
        if (httpProxy == null) {
            val sysHost = System.getProperty("http.proxyHost")
            val sysPort = System.getProperty("http.proxyPort")?.toIntOrNull() ?: -1
            httpProxy = formatProxyUrl("http", sysHost, sysPort)
        }
        if (httpsProxy == null) {
            val sysHost = System.getProperty("https.proxyHost")
            val sysPort = System.getProperty("https.proxyPort")?.toIntOrNull() ?: -1
            httpsProxy = formatProxyUrl("http", sysHost, sysPort) ?: httpProxy
        }
        val socksHost = System.getProperty("socksProxyHost")
        val socksPort = System.getProperty("socksProxyPort")?.toIntOrNull() ?: -1
        val socksProxy = formatProxyUrl("socks5h", socksHost, socksPort)

        return JSObject().apply {
            put("networkType", networkType)
            put("metered", metered)
            put("vpnActive", vpnActive)
            put("httpProxy", httpProxy ?: JSONObject.NULL)
            put("httpsProxy", httpsProxy ?: JSONObject.NULL)
            put("socksProxy", socksProxy ?: JSONObject.NULL)
            put("pacUrl", pacUrl ?: JSONObject.NULL)
            put("bypassList", bypass)
            put("source", "android-connectivity")
        }
    }

    private fun emitNetworkSnapshot() {
        val web = view ?: return
        val snapshot = readNetworkSnapshot()
        web.evaluateJavascript(
            "window.dispatchEvent(new CustomEvent('ps-native-network-changed', { detail: ${snapshot} }));",
            null
        )
    }

    @Command
    fun getNetworkSnapshot(invoke: Invoke) {
        try {
            invoke.resolve(readNetworkSnapshot())
        } catch (_: Exception) {
            invoke.resolve(JSObject().apply {
                put("networkType", "unknown")
                put("metered", false)
                put("vpnActive", false)
                put("httpProxy", JSONObject.NULL)
                put("httpsProxy", JSONObject.NULL)
                put("socksProxy", JSONObject.NULL)
                put("pacUrl", JSONObject.NULL)
                put("bypassList", JSONArray())
                put("source", "android-fallback")
            })
        }
    }

    private val awaitWebView = object : ViewTreeObserver.OnGlobalLayoutListener {
        override fun onGlobalLayout() {
            val decor = activeHost()?.window?.decorView ?: return
            val webView = findReaderView(decor) ?: return
            if (!webView.isAttachedToWindow) return
            decor.viewTreeObserver.removeOnGlobalLayoutListener(this)
            bindView(webView)
        }
    }

    // Only recover the same kind of WebView previously supplied by Tauri.
    private fun findReaderView(root: View): WebView? {
        if (root is WebView) return root.takeIf { it.javaClass == webViewType }
        if (root is ViewGroup) {
            for (index in 0 until root.childCount) {
                findReaderView(root.getChildAt(index))?.let { return it }
            }
        }
        return null
    }

    @Synchronized
    private fun resetSelection() {
        desiredSelection = null
        (hostRef.get() as? MainActivity)?.setSelectionMenuSuppressed(null)
    }

    private fun restoreReader(activity: Activity) {
        val web = view ?: return
        if (!web.isAttachedToWindow || web.rootView !== activity.window.decorView) return
        lastChrome?.let { applyChrome(activity, it, rebind = true) }
        publishRootInsets(web, replay = true)
        // Pause/detach clears ActionMode ownership. Ask the active document
        // to re-evaluate focus instead of reinstating a stale editor flag.
        web.evaluateJavascript("window.dispatchEvent(new Event('ps-reader-rebind'))", null)
    }

    private val selectionLifecycle = object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) {
            v.post { if (view === v) activeHost()?.let(::restoreReader) }
        }
        override fun onViewDetachedFromWindow(v: View) {
            if (webRef.get() === v) {
                insetFrames.invalidate()
                resetSelection()
            }
        }
    }

    private val webLocation = IntArray(2)
    private val insetFrames = InsetFrames(
        post = { view?.postOnAnimation(it) },
        cancel = { webRef.get()?.removeCallbacks(it) },
        refresh = ::refreshInsets,
        deliver = ::deliverInsets,
    )

    @Suppress("DEPRECATION")
    private fun scaleChanged(web: WebView) =
        insetFrames.scaleChanged(web.resources.displayMetrics.density, web.scale)

    private val insetLayoutListener =
        View.OnLayoutChangeListener { v, _, top, _, bottom, _, oldTop, _, oldBottom ->
            val web = view ?: return@OnLayoutChangeListener
            if (web !== v) return@OnLayoutChangeListener
            val rotated = v.display?.rotation != rotation
            if (rotated) {
                rotation = v.display?.rotation
                activeHost()?.let { host ->
                    lastChrome?.let { applyChrome(host, it, rebind = true) }
                }
            }
            if (rotated || scaleChanged(web)) {
                publishRootInsets(web, replay = true)
            } else if (top != oldTop || bottom != oldBottom) {
                publishRootInsets(web)
            }
        }

    private fun detachView() {
        insetFrames.invalidate()
        resetSelection()
        hostRef.get()?.window?.peekDecorView()?.viewTreeObserver
            ?.takeIf { it.isAlive }?.removeOnGlobalLayoutListener(awaitWebView)
        backCallback.remove()
        webRef.get()?.let {
            it.removeOnAttachStateChangeListener(selectionLifecycle)
            it.removeOnLayoutChangeListener(insetLayoutListener)
            ViewCompat.setOnApplyWindowInsetsListener(it, null)
            ViewCompat.setWindowInsetsAnimationCallback(it, null)
        }
        webRef.clear()
    }

    private fun trackHost(activity: Activity) {
        if (hostRef.get() === activity) return
        detachView()
        hostRef = WeakReference(activity)
    }

    override fun load(webView: WebView) {
        webView.post {
            if (!webView.isAttachedToWindow) return@post
            if (activeHost() == null) {
                val activity = generateSequence(webView.context) { (it as? ContextWrapper)?.baseContext }
                    .filterIsInstance<MainActivity>().firstOrNull() ?: return@post
                if (activity.isDestroyed || activity.isFinishing ||
                    activity.window.decorView !== webView.rootView) return@post
                trackHost(activity)
            }
            bindView(webView)
        }
    }

    private fun bindView(webView: WebView) {
        val activity = activeHost() ?: return
        if (!webView.isAttachedToWindow || webView.rootView !== activity.window.decorView) return
        if (view !== webView) {
            detachView()
            webViewType = webView.javaClass
            webRef = WeakReference(webView)
            webView.addOnAttachStateChangeListener(selectionLifecycle)
            (activity as? ComponentActivity)?.let {
                it.onBackPressedDispatcher.addCallback(it, backCallback)
            }
            prepare(activity.window)
            val state = lastChrome
            if (state == null) {
                val dark = (activity.resources.configuration.uiMode and 0x30) == 0x20
                webView.setBackgroundColor(Color.parseColor(if (dark) "#121315" else "#f7f6f3"))
            } else {
                applyChrome(activity, state, rebind = true)
            }
            (activity as? MainActivity)?.setVolumeTurn(webView, volumeEnabled, volumeBlocked)
            rotation = webView.display?.rotation
            webView.addOnLayoutChangeListener(insetLayoutListener)
            ViewCompat.setOnApplyWindowInsetsListener(webView) { _, insets ->
                if (view === webView) insetFrames.submit(insetSnapshot(webView, insets))
                insets
            }
            ViewCompat.setWindowInsetsAnimationCallback(webView, object :
                WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
                override fun onProgress(insets: WindowInsetsCompat,
                    runningAnimations: MutableList<WindowInsetsAnimationCompat>): WindowInsetsCompat {
                    if (view === webView) insetFrames.submit(insetSnapshot(webView, insets))
                    return insets
                }

                override fun onEnd(animation: WindowInsetsAnimationCompat) {
                    // The last progress callback can be intermediate on cancellation.
                    if (view === webView) publishRootInsets(webView)
                }
            })
        }
        publishRootInsets(webView, replay = true)
        dispatchPendingOAuth()
    }

    override fun onWebViewHistoryChanged(webView: WebView) {
        // Retire the old document's frame before the posted bind can run.
        if (webRef.get() === webView) insetFrames.invalidate()
        webView.post {
            // The host may already have attached a replacement while this was queued.
            if (view == null || view === webView) bindView(webView)
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        val web = view ?: return insetFrames.invalidate()
        publishRootInsets(web, replay = true)
    }

    override fun onNewIntent(intent: Intent) {
        // MainActivity has already staged the URL. A later bind handles an absent WebView.
        val url = intent.dataString?.removeSuffix("#") ?: return
        if (pendingOAuth.values.any { it.url == url }) dispatchPendingOAuth()
    }

    private fun dispatchPendingOAuth() {
        if (pendingOAuth.isEmpty()) return
        prunePendingOAuth()
        // Posting JS is not acknowledgement. Navigation can discard it before the listener
        // runs, so retry on the next shell bind until takePendingOAuth consumes the nonce.
        if (pendingOAuth.isEmpty()) return
        val web = view ?: return
        val page = web.url ?: return
        // Only deliver the code to the app shell. Check again when the script runs.
        val origin = when {
            page.startsWith("http://tauri.localhost/") -> "http://tauri.localhost"
            page.startsWith("https://tauri.localhost/") -> "https://tauri.localhost"
            page.startsWith("http://127.0.0.1:1420/") &&
                (appContext.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0 -> "http://127.0.0.1:1420"
            else -> return
        }
        for (callback in pendingOAuth.values) {
            web.evaluateJavascript(
                "if (location.origin === '$origin') {" +
                    "window.dispatchEvent(new CustomEvent('ps-oauth-callback', { detail: { url: ${JSONObject.quote(callback.url)} } }));" +
                    "}", null
            )
        }
    }

    @Command
    fun takePendingOAuth(invoke: Invoke) {
        val nonce = invoke.parseArgs(TakePendingOAuthArgs::class.java).nonce
        mainHandler.post {
            prunePendingOAuth()
            val key = nonce ?: pendingOAuth.keys.lastOrNull()
            val url = key?.let { pendingOAuth.remove(it)?.url }
            invoke.resolve(JSObject().apply { put("url", url ?: JSONObject.NULL) })
        }
    }

    private fun publishRootInsets(web: WebView, replay: Boolean = false) {
        if (replay) insetFrames.invalidate()
        // Never flush intermediate animation geometry while awaiting a missing root.
        val snapshot = rootSnapshot(web, replay) ?: return insetFrames.invalidate()
        insetFrames.submit(snapshot)
    }

    private fun rootSnapshot(web: WebView, replay: Boolean): InsetSnapshot? {
        val root = ViewCompat.getRootWindowInsets(web)
        if (replay || root == null) ViewCompat.requestApplyInsets(web)
        return root?.let { insetSnapshot(web, it) }
    }

    private fun refreshInsets(latest: InsetSnapshot): InsetSnapshot? {
        val web = view ?: return null
        return if (scaleChanged(web)) rootSnapshot(web, replay = true) else latest
    }

    @Suppress("DEPRECATION")
    private fun insetSnapshot(web: WebView, i: WindowInsetsCompat): InsetSnapshot {
        val bars = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        val stable = i.getInsetsIgnoringVisibility(bars)
        val live = i.getInsets(bars)
        val gestures = i.getInsets(WindowInsetsCompat.Type.systemGestures())
        val ime = i.getInsets(WindowInsetsCompat.Type.ime())
        // adjustResize may already have lifted the WebView. Compare both edges in window coordinates.
        val imeBottom = if (ime.bottom > 0 && web.height > 0) {
            val decorView = web.rootView
            web.getLocationInWindow(webLocation)
            val webBottom = webLocation[1] + web.height
            val unobscuredBottom = decorView.height - ime.bottom
            (webBottom - unobscuredBottom).coerceIn(0, ime.bottom)
        } else 0
        // A requested hide may be pending, denied or transiently reversed by a swipe.
        val statusBars = WindowInsetsCompat.Type.statusBars()
        val top = safeTop(i.isVisible(statusBars), i.getInsets(statusBars).top,
            i.getInsets(WindowInsetsCompat.Type.displayCutout()).top,
            i.getInsets(WindowInsetsCompat.Type.captionBar()).top)
        val values = listOf(top,stable.right,stable.bottom,stable.left,
            live.top,live.right,live.bottom,live.left,imeBottom,gestures.left,gestures.right)
        return InsetSnapshot(values, web.resources.displayMetrics.density, web.scale)
    }

    private fun deliverInsets(snapshot: InsetSnapshot, acknowledge: (Boolean) -> Unit) {
        val web = view ?: return insetFrames.invalidate()
        val values = snapshot.values
        val names = "native-safe-top native-safe-right native-safe-bottom native-safe-left " +
            "live-top live-right live-bottom live-left ime-bottom gesture-left gesture-right"
        web.evaluateJavascript("(()=>{const s=document.documentElement?.style;if(!s)return 'defer';" +
            "'$names'.split(' ').forEach((n,i)=>s.setProperty('--ps-'+n," +
            "$values[i]/window.devicePixelRatio+'px'));return 'ok'})()") { result ->
            if (view !== web) return@evaluateJavascript
            when (result) {
                "\"ok\"" -> acknowledge(true)
                "\"defer\"" -> acknowledge(false)
            }
        }
    }

    @Command
    @Synchronized
    fun selectionMenu(invoke: Invoke) {
        val args = invoke.parseArgs(SelectionMenuArgs::class.java)
        args.sequence?.let {
            if (it <= selectionSequence) return invoke.resolve()
            selectionSequence = it
        }
        // Identity also orders legacy callers that only send enabled.
        desiredSelection = args
        mainHandler.post {
            if (desiredSelection !== args) return@post invoke.resolve()
            val activity = activeHost() as? MainActivity ?: return@post invoke.reject("Activity unavailable")
            val reader = view
            if (args.enabled && (reader == null || !activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED))) {
                return@post invoke.reject("Reader unavailable")
            }
            activity.setSelectionMenuSuppressed(if (args.enabled) reader else null)
            invoke.resolve()
        }
    }

    @Command
    fun volumeTurn(invoke: Invoke) {
        val args = invoke.parseArgs(VolumeTurnArgs::class.java)
        mainHandler.post {
            val activity = activeHost() as? MainActivity ?: return@post invoke.reject("Activity unavailable")
            volumeEnabled = args.enabled
            args.blocked?.let { volumeBlocked = it }
            activity.setVolumeTurn(view, args.enabled, args.blocked)
            invoke.resolve()
        }
    }

    private var pendingPng: ByteArray? = null

    private data class PngData(val filename: String, val bytes: ByteArray, val prefix: String, val generation: Long)

    private fun shareTag(key: String?): String? = key?.let {
        require(it.isNotBlank())
        val digest = MessageDigest.getInstance("SHA-256").digest(it.toByteArray(Charsets.UTF_8))
        Base64.encodeToString(digest, Base64.NO_WRAP or Base64.NO_PADDING or Base64.URL_SAFE)
    }

    private fun readPng(invoke: Invoke): PngData? = try {
        val args = invoke.parseArgs(SavePngArgs::class.java)
        require(args.filename.matches(Regex("""[\p{L}\p{N} _().-]{1,72}\.png""")) &&
            !args.filename.startsWith("."))
        require(args.base64Png.length <= 22369624)
        val bytes = Base64.decode(args.base64Png, Base64.NO_WRAP)
        require(bytes.size in 8..16777216 && bytes.copyOfRange(0, 8).contentEquals(
            byteArrayOf(0x89.toByte(), 80, 78, 71, 13, 10, 26, 10)))
        val book = shareTag(args.bookKey) ?: "~"
        val scope = shareTag(args.scopeKey) ?: "~"
        PngData(args.filename, bytes, "powlshaw-$book.$scope.", args.generation)
    } catch (_: Exception) {
        invoke.reject("Invalid PNG")
        null
    }

    private val shareDirectory: File
        get() {
            val directory = File(appContext.cacheDir.canonicalFile, "share")
            check(directory.canonicalFile == directory)
            return directory
        }
    private val shareAuthority get() = "${appContext.packageName}.fileprovider"

    // Run on pngExecutor, including expiry. Never traverse subdirectories or MediaStore.
    private fun pruneSharePngs(book: String?, scope: String?, before: Long? = null): Boolean {
        val directory = shareDirectory
        if (!directory.exists()) return true
        var success = true
        for (file in checkNotNull(directory.listFiles())) {
            val pngTags = cachedPngName.matchEntire(file.name)?.groupValues
            val bookTags = if (pngTags == null && file.name.startsWith("psbook-")) {
                val parts = file.name.removePrefix("psbook-").split('.', limit = 4)
                if (parts.size >= 3) listOf(file.name, parts[0], parts[1]) else null
            } else {
                null
            }
            val tags = pngTags ?: bookTags ?: continue
            if (book != null && tags[1] != book || scope != null && tags[2] != scope) continue
            if (before != null && file.lastModified() >= before) continue
            // FileProvider canonicalizes paths. Never revoke a different book via a link.
            if (!file.isFile || file.canonicalFile != file) continue
            // Cancel a queued delivery, or wait until the grant has actually been made.
            synchronized(pendingPngs) { pendingPngs.remove(file) }
            try {
                // Revocation matches the provider path, including display-name query variants.
                val uri = FileProvider.getUriForFile(appContext, shareAuthority, file)
                appContext.revokeUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            } catch (_: Exception) {
                success = false
            }
            if (!file.delete() && file.exists()) success = false
        }
        return success
    }

    @Command
    fun clearShareCache(invoke: Invoke) {
        val args = invoke.parseArgs(ClearShareCacheArgs::class.java)
        synchronized(pendingPngs) {
            shareGeneration = maxOf(shareGeneration, args.generation)
        }
        pngExecutor.execute {
            val cleared = try {
                pruneSharePngs(shareTag(args.bookKey), shareTag(args.scopeKey))
            } catch (_: Exception) {
                false
            }
            if (cleared) invoke.resolve(JSObject().apply { put("cleared", true) })
            else invoke.reject("Share cache cleanup failed")
        }
    }

    private fun cachePng(png: PngData): Pair<File, Uri> {
        val directory = shareDirectory
        check(directory.isDirectory || directory.mkdirs())
        if (!pruneSharePngs(null, null, System.currentTimeMillis() - 3_600_000L)) {
            Log.w("SystemChrome", "Could not clear expired shared PNGs")
        }
        // Never reuse a granted path, even after expiry. Keep the requested display name.
        val file = File.createTempFile(png.prefix, ".png", directory)
        try {
            file.writeBytes(png.bytes)
            return file to FileProvider.getUriForFile(appContext, shareAuthority, file, png.filename)
        } catch (error: Exception) {
            if (!file.delete()) Log.w("SystemChrome", "Could not remove an incomplete shared PNG")
            throw error
        }
    }

    private external fun beginPng(generation: Long): Boolean
    private external fun endPng()

    private inline fun grant(generation: Long, action: () -> Unit) {
        check(beginPng(generation)) { "PNG expired" }
        try {
            action()
        } finally {
            endPng()
        }
    }

    private fun withCachedPng(invoke: Invoke, deliver: (Activity, Uri, Long) -> Unit) {
        pngExecutor.execute {
            val png = readPng(invoke) ?: return@execute
            synchronized(pendingPngs) {
                if (png.generation < shareGeneration) return@execute invoke.reject("PNG expired")
            }
            val (file, uri) = try {
                cachePng(png)
            } catch (_: Exception) {
                return@execute invoke.reject("PNG export failed")
            }
            synchronized(pendingPngs) { pendingPngs.add(file) }
            mainHandler.post {
                synchronized(pendingPngs) {
                    if (!pendingPngs.remove(file) || png.generation < shareGeneration) {
                        pngExecutor.execute { file.delete() }
                        return@post invoke.reject("PNG expired")
                    }
                    val activity = activeHost() ?: return@post invoke.reject("Activity unavailable")
                    try {
                        deliver(activity, uri, png.generation)
                    } catch (_: Exception) {
                        pngExecutor.execute { file.delete() }
                        invoke.reject("PNG delivery failed")
                    }
                }
            }
        }
    }

    @Command
    fun sharePng(invoke: Invoke) {
        withCachedPng(invoke) { activity, uri, generation ->
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "image/png"
                putExtra(Intent.EXTRA_STREAM, uri)
                clipData = ClipData.newRawUri("PowlShaw", uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val chooser = Intent.createChooser(send, "分享书摘图")
            grant(generation) { activity.startActivity(chooser) }
            // ACTION_SEND does not report whether the recipient completed the share.
            invoke.resolve(JSObject().apply {
                put("status", "opened")
                put("opened", true)
                put("shared", false)
            })
        }
    }

    @Command
    fun copyPng(invoke: Invoke) {
        withCachedPng(invoke) { _, uri, generation ->
            val clipboard = checkNotNull(appContext.getSystemService(ClipboardManager::class.java))
            val clip = ClipData.newUri(appContext.contentResolver, "PowlShaw", uri)
            grant(generation) { clipboard.setPrimaryClip(clip) }
            invoke.resolve(JSObject().apply { put("copied", true) })
        }
    }

    @Command
    fun savePng(invoke: Invoke) {
        val (filename, bytes) = readPng(invoke) ?: return
        if (Build.VERSION.SDK_INT >= 29) {
            Thread {
                val resolver = appContext.contentResolver
                var pending: Uri? = null
                try {
                    val values = ContentValues().apply {
                        put(MediaStore.Images.Media.DISPLAY_NAME, filename)
                        put(MediaStore.Images.Media.MIME_TYPE, "image/png")
                        put(MediaStore.Images.Media.RELATIVE_PATH, "Pictures/PowlShaw")
                        put(MediaStore.Images.Media.IS_PENDING, 1)
                    }
                    val uri = checkNotNull(resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values))
                    pending = uri
                    checkNotNull(resolver.openOutputStream(uri, "w")).use { it.write(bytes) }
                    values.clear()
                    values.put(MediaStore.Images.Media.IS_PENDING, 0)
                    check(resolver.update(uri, values, null, null) == 1)
                    savedPng(invoke, uri)
                } catch (_: Exception) {
                    pending?.let { runCatching { resolver.delete(it, null, null) } }
                    invoke.reject("PNG export failed")
                }
            }.start()
        } else {
            if (pendingPng != null) return invoke.reject("Export in progress")
            pendingPng = bytes
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "image/png"
                putExtra(Intent.EXTRA_TITLE, filename)
            }
            try {
                startActivityForResult(invoke, intent, "pngDocument")
            } catch (_: Exception) {
                pendingPng = null
                invoke.reject("Document picker unavailable")
            }
        }
    }

    private fun savedPng(invoke: Invoke, uri: Uri) {
        invoke.resolve(JSObject().apply {
            put("saved", true)
            put("path", uri.toString())
        })
    }

    @ActivityCallback
    fun pngDocument(invoke: Invoke, result: ActivityResult) {
        val bytes = pendingPng
        pendingPng = null
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            invoke.resolve(JSObject().apply { put("saved", false) })
            return
        }
        if (uri.scheme != "content" || bytes == null) return invoke.reject("Invalid document")
        Thread {
            try {
                checkNotNull(appContext.contentResolver.openOutputStream(uri, "wt")).use { it.write(bytes) }
                savedPng(invoke, uri)
            } catch (_: Exception) {
                invoke.reject("PNG export failed")
            }
        }.start()
    }

    @Command
    fun backIntercept(invoke: Invoke) {
        val args = invoke.parseArgs(BackInterceptArgs::class.java)
        mainHandler.post {
            if (activeHost() == null) return@post invoke.reject("Activity unavailable")
            backCallback.isEnabled = args.enabled
            invoke.resolve()
        }
    }

    private fun statusHidden(activity: Activity): Boolean? =
        ViewCompat.getRootWindowInsets(activity.window.decorView)?.let {
            !it.isVisible(WindowInsetsCompat.Type.statusBars())
        }

    @Command
    fun chromeStatus(invoke: Invoke) {
        mainHandler.post {
            val hidden = activeHost()?.let(::statusHidden)
            invoke.resolve(JSObject().apply { put("hidden", hidden ?: JSONObject.NULL) })
        }
    }

    private fun applyChrome(activity: Activity, args: ChromeArgs, rebind: Boolean = false) {
        val color = Color.parseColor(args.surfaceHex)
        val window = activity.window
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        window.setBackgroundDrawable(ColorDrawable(color))
        view?.setBackgroundColor(color)
        controller.isAppearanceLightStatusBars = args.isDarkIcons
        controller.isAppearanceLightNavigationBars = args.isDarkIcons
        // Never fight a transient swipe in the insets/animation callback.
        val changed = lastChrome?.hideStatusBar != args.hideStatusBar
        if (changed || ((rebind || args.reconcile) && statusHidden(activity) != args.hideStatusBar)) {
            controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            if (args.hideStatusBar) controller.hide(WindowInsetsCompat.Type.statusBars())
            else controller.show(WindowInsetsCompat.Type.statusBars())
        }
    }

    @Command
    fun chrome(invoke: Invoke) {
        val args = invoke.parseArgs(ChromeArgs::class.java)
        mainHandler.post {
            val activity = activeHost() ?: return@post invoke.reject("Activity unavailable")
            try {
                if (args.revision >= (lastChrome?.revision ?: -1L)) {
                    applyChrome(activity, args)
                    lastChrome = args
                    // chrome_apply already forwards state. Reader overlays can
                    // suspend interception independently of the user's setting.
                    args.volumeTurnBlocked?.let {
                        volumeBlocked = it
                        (activity as? MainActivity)?.setVolumeTurn(view, blocked = it)
                    }
                    view?.let { publishRootInsets(it) }
                }
                invoke.resolve()
            } catch (_: Exception) { invoke.reject("Chrome unavailable") }
        }
    }

    @Command
    fun root(invoke: Invoke) {
        invoke.resolve(JSObject().apply { put("path", appContext.noBackupFilesDir.canonicalPath) })
    }

    @Command
    fun vault(invoke: Invoke) {
        try {
            val value = store.access(invoke.parseArgs(VaultArgs::class.java))
            invoke.resolve(JSObject().apply { put("value", value) })
        } catch (_: Exception) {
            invoke.reject("Vault unavailable. Please retry.")
        }
    }

    @Command
    fun installApk(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(BackupArgs::class.java)
            val apk = File(args.path).canonicalFile
            val updatesDir = File(appContext.cacheDir, "updates").canonicalFile
            require(updatesDir == File(appContext.cacheDir.canonicalFile, "updates"))
            require(apk.parentFile == updatesDir && apk.isFile &&
                apk.extension.equals("apk", ignoreCase = true) && apk.length() >= 1024L)

            val needsPermission = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                !appContext.packageManager.canRequestPackageInstalls()
            val intent = if (needsPermission) {
                Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${appContext.packageName}"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            } else {
                val uri = FileProvider.getUriForFile(appContext, "${appContext.packageName}.fileprovider", apk)
                Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(uri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                }
            }
            mainHandler.post {
                try {
                    appContext.startActivity(intent)
                } catch (_: Exception) {
                    // Some devices have no per-app settings screen. Permission is still required.
                    if (!needsPermission) {
                        invoke.reject("无法打开安装程序")
                        return@post
                    }
                }
                invoke.resolve(JSObject().apply {
                    put("launched", !needsPermission)
                    put("needsPermission", needsPermission)
                })
            }
        } catch (_: Exception) {
            invoke.reject("无法安装此更新")
        }
    }

    @Command
    fun exportBackup(invoke: Invoke) {
        try {
            val stage = File(invoke.parseArgs(BackupArgs::class.java).path).canonicalFile
            val dir = requireNotNull(stage.parentFile)
            require(dir.parentFile == appContext.noBackupFilesDir.canonicalFile && dir.name.startsWith(".backup-"))
            require(stage.isFile && stage.extension in setOf("psv3", "md", "txt", "json"))
            require(stage.length() >= (if (stage.extension == "psv3") 16L else 1L))
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = when (stage.extension) {
                    "md" -> "text/markdown"
                    "txt" -> "text/plain"
                    "json" -> "application/json"
                    else -> "application/octet-stream"
                }
                putExtra(Intent.EXTRA_TITLE, stage.name)
            }
            startActivityForResult(invoke, intent, "backupDocument")
        } catch (_: Exception) {
            invoke.reject("Backup export unavailable")
        }
    }

    @ActivityCallback
    fun backupDocument(invoke: Invoke, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null || uri.scheme != "content") {
            return invoke.reject("Backup export cancelled")
        }
        val stage = File(invoke.parseArgs(BackupArgs::class.java).path)
        Thread {
            val resolver = appContext.contentResolver
            var created = false
            try {
                // Only the create-document result is eligible. Never request a
                // truncating descriptor, even if a provider returns an old URI.
                checkNotNull(resolver.openFileDescriptor(uri, "rw")).use { fd ->
                    check(fd.statSize == 0L)
                    created = true
                    ParcelFileDescriptor.AutoCloseOutputStream(fd).use { out ->
                        val size = stage.length()
                        check(size >= (if (stage.extension == "psv3") 16L else 1L) && stage.inputStream().use { it.copyTo(out) } == size)
                        out.flush()
                        out.fd.sync()
                        check(fd.statSize == size)
                    }
                }
            } catch (_: Exception) {
                if (created) runCatching { DocumentsContract.deleteDocument(resolver, uri) }
                return@Thread invoke.reject("Backup export failed")
            }
            invoke.resolve()
        }.start()
    }

    private fun resolveStagedShareFile(rawPath: String): File? {
        val file = File(rawPath).canonicalFile
        val shareRoot = File(appContext.cacheDir, "share").canonicalFile
        if (!file.isFile) return null
        val rootPrefix = shareRoot.path + File.separator
        if (!file.path.startsWith(rootPrefix)) return null
        return file
    }

    @Command
    fun shareFile(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(ShareFileArgs::class.java)
            val staged = resolveStagedShareFile(args.path)
                ?: return invoke.reject("Share file unavailable")
            val displayName = args.filename?.takeIf { it.isNotBlank() } ?: staged.name
            val mime = args.mimeType?.takeIf { it.isNotBlank() } ?: when (staged.extension.lowercase()) {
                "epub" -> "application/epub+zip"
                "txt" -> "text/plain"
                "md" -> "text/markdown"
                "cbz", "zip" -> "application/zip"
                "mobi" -> "application/x-mobipocket-ebook"
                "azw3" -> "application/vnd.amazon.ebook"
                else -> "application/octet-stream"
            }
            val uri = FileProvider.getUriForFile(appContext, shareAuthority, staged, displayName)
            mainHandler.post {
                val activity = activeHost() ?: return@post invoke.reject("Activity unavailable")
                val send = Intent(Intent.ACTION_SEND).apply {
                    type = mime
                    putExtra(Intent.EXTRA_STREAM, uri)
                    putExtra(Intent.EXTRA_TITLE, displayName)
                    clipData = ClipData.newRawUri(displayName, uri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                try {
                    activity.startActivity(Intent.createChooser(send, "分享电子书"))
                    invoke.resolve(JSObject().apply {
                        put("opened", true)
                        put("shared", true)
                    })
                } catch (_: Exception) {
                    runCatching { staged.delete() }
                    invoke.reject("Share sheet unavailable")
                }
            }
        } catch (_: Exception) {
            invoke.reject("Share file failed")
        }
    }

    @Command
    fun saveExportFile(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(ShareFileArgs::class.java)
            val staged = resolveStagedShareFile(args.path)
                ?: return invoke.reject("Export file unavailable")
            val displayName = args.filename?.takeIf { it.isNotBlank() } ?: staged.name
            val mime = args.mimeType?.takeIf { it.isNotBlank() } ?: "application/octet-stream"
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = mime
                putExtra(Intent.EXTRA_TITLE, displayName)
            }
            startActivityForResult(invoke, intent, "exportDocumentDone")
        } catch (_: Exception) {
            invoke.reject("Export unavailable")
        }
    }

    @ActivityCallback
    fun exportDocumentDone(invoke: Invoke, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null || uri.scheme != "content") {
            return invoke.resolve(JSObject().apply {
                put("exported", false)
                put("cancelled", true)
            })
        }
        val args = invoke.parseArgs(ShareFileArgs::class.java)
        val staged = resolveStagedShareFile(args.path)
            ?: return invoke.reject("Export file unavailable")
        Thread {
            val resolver = appContext.contentResolver
            var created = false
            try {
                // Only write into a freshly created empty document; never truncate or unlink existing files.
                checkNotNull(resolver.openFileDescriptor(uri, "rw")).use { fd ->
                    check(fd.statSize == 0L)
                    created = true
                    ParcelFileDescriptor.AutoCloseOutputStream(fd).use { out ->
                        val size = staged.length()
                        check(size > 0L && staged.inputStream().use { it.copyTo(out) } == size)
                        out.flush()
                        out.fd.sync()
                        check(fd.statSize == size)
                    }
                }
                invoke.resolve(JSObject().apply {
                    put("exported", true)
                    put("cancelled", false)
                    put("filename", args.filename ?: staged.name)
                })
            } catch (_: Exception) {
                if (created) runCatching { DocumentsContract.deleteDocument(resolver, uri) }
                invoke.reject("Export write failed")
            }
        }.start()
    }

    @Command
    fun pickStorageTree(invoke: Invoke) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION or
                    Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                    Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
                    Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
            )
        }
        mainHandler.post {
            if (activeHost() == null) return@post invoke.reject("Activity unavailable")
            try {
                startActivityForResult(invoke, intent, "storageTreePicked")
            } catch (_: Exception) {
                invoke.reject("Folder picker unavailable")
            }
        }
    }

    @ActivityCallback
    fun storageTreePicked(invoke: Invoke, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            return invoke.resolve(JSObject().apply { put("cancelled", true) })
        }
        val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        val persisted = try {
            appContext.contentResolver.takePersistableUriPermission(uri, flags)
            true
        } catch (_: RuntimeException) {
            false
        }
        invoke.resolve(JSObject().apply {
            put("cancelled", false)
            put("uri", uri.toString())
            put("persisted", persisted)
            put("displayName", uri.lastPathSegment ?: uri.toString())
        })
    }

    @Command
    fun checkStorageGrant(invoke: Invoke) {
        val uriStr = invoke.parseArgs(StorageGrantArgs::class.java).uri
        val granted = appContext.contentResolver.persistedUriPermissions.any {
            it.uri.toString() == uriStr && it.isReadPermission && it.isWritePermission
        }
        invoke.resolve(JSObject().apply { put("granted", granted) })
    }

    @Command
    fun releaseStorageGrant(invoke: Invoke) {
        val uriStr = invoke.parseArgs(StorageGrantArgs::class.java).uri
        runCatching {
            val uri = Uri.parse(uriStr)
            appContext.contentResolver.releasePersistableUriPermission(
                uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
            )
        }
        invoke.resolve(JSObject().apply { put("released", true) })
    }

    @Command
    fun pick(invoke: Invoke) {
        val args = invoke.parseArgs(PickArgs::class.java)
        val intent = if (args.folder) Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
            else Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, args.multiple)
            }
        mainHandler.post {
            if (activeHost() == null) return@post invoke.reject("Activity unavailable")
            if (picker != null || scan != null) return@post invoke.reject("Picker in progress")
            picker = args
            try {
                startActivityForResult(invoke, intent, "picked")
            } catch (_: Exception) {
                picker = null
                invoke.reject("Document picker unavailable")
            }
        }
    }

    @MainThread
    private fun cancelScan(): Boolean {
        val signal = scan ?: return false
        // Invalidate the worker result before the cancellation listener rejects the pick.
        scan = null
        signal.cancel()
        return true
    }

    @Command
    fun cancelPick(invoke: Invoke) {
        mainHandler.post {
            val cancelled = cancelScan()
            invoke.resolve(JSObject().apply { put("cancelled", cancelled) })
        }
    }

    private fun deleteResult(status: String, reason: String? = null) = JSObject().apply {
        put("deleted", status == "deleted")
        put("status", status)
        if (reason != null) put("reason", reason)
    }

    @Command
    fun deleteDocument(invoke: Invoke) {
        val settled = AtomicBoolean()
        val deadline = SystemClock.uptimeMillis() + DELETE_TIMEOUT_MS
        fun finish(result: JSObject) {
            if (settled.compareAndSet(false, true)) {
                mainHandler.removeCallbacksAndMessages(settled)
                invoke.resolve(result)
            }
        }

        val task = Runnable {
            val result = try {
                val key = invoke.parseArgs(VaultArgs::class.java).key
                require(isValidDeleteUri(key))
                val uri = Uri.parse(key)
                require(uri.scheme == "content" && !uri.authority.isNullOrBlank())
                if (settled.get()) return@Runnable
                if (SystemClock.uptimeMillis() >= deadline) {
                    finish(deleteResult("unsupported", "delete_failed"))
                    return@Runnable
                }
                if (DocumentsContract.deleteDocument(appContext.contentResolver, uri)) {
                    deleteResult("deleted")
                } else {
                    deleteResult("unsupported", "document_provider_refused")
                }
            } catch (_: SecurityException) {
                deleteResult("permission_denied", "permission_denied")
            } catch (_: FileNotFoundException) {
                deleteResult("not_found", "not_found")
            } catch (_: Exception) {
                deleteResult("unsupported", "delete_failed")
            }
            finish(result)
        }

        // SAF cannot cancel an in-flight delete. Drop queued work and ignore any late result.
        val timeout = Runnable {
            deleteExecutor.remove(task)
            finish(deleteResult("unsupported", "delete_failed"))
        }
        if (!mainHandler.postAtTime(timeout, settled, deadline)) {
            finish(deleteResult("unsupported", "delete_failed"))
            return
        }
        try {
            deleteExecutor.execute(task)
        } catch (_: RejectedExecutionException) {
            finish(deleteResult("unsupported", "delete_failed"))
        }
    }

    @Command
    fun descriptor(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(VaultArgs::class.java)
            val uri = android.net.Uri.parse(args.key)
            require(uri.scheme == "content" && args.op == "r")
            val resolver = appContext.contentResolver
            val signal = CancellationSignal()
            descriptors.submit(
                open = { requireNotNull(resolver.openFileDescriptor(uri, "r", signal)) },
                cancel = signal::cancel,
                detach = ParcelFileDescriptor::detachFd,
                closeFd = { ParcelFileDescriptor.adoptFd(it).close() },
                resolve = { invoke.resolve(JSObject().put("fd", it)) },
                reject = { invoke.reject("File access failed") },
            )
        } catch (_: Exception) { invoke.reject("File access failed") }
    }

    @Command
    fun lookup(invoke: Invoke) {
        val term = invoke.parseArgs(VaultArgs::class.java).key
        val intent = Intent(Intent.ACTION_PROCESS_TEXT).setType("text/plain")
            .putExtra(Intent.EXTRA_PROCESS_TEXT, term)
            .putExtra(Intent.EXTRA_PROCESS_TEXT_READONLY, true)
        mainHandler.post {
            val ok = runCatching { checkNotNull(activeHost()).startActivity(intent) }.isSuccess
            invoke.resolve(JSObject().apply { put("opened", ok) })
        }
    }

    @Command
    fun openUrl(invoke: Invoke) {
        try {
            val url = invoke.parseArgs(VaultArgs::class.java).key
            require(url.none { it.isWhitespace() || it.isISOControl() || it in "\"'<>" })
            require(url.startsWith("https://powlshaw.com/") ||
                url.startsWith("https://github.com/Tzimtzum414/PowlShaw/") ||
                url.startsWith("https://accounts.google.com/o/oauth2/") ||
                url.startsWith("https://login.microsoftonline.com/common/oauth2/v2.0/authorize?"))
            val uri = Uri.parse(url)
            // Keep browser path normalization inside the allowed prefix, including encoded dots.
            val path = requireNotNull(uri.path)
            require('\\' !in path && path.split('/').none { it == ".." })
            mainHandler.post {
                try {
                    checkNotNull(activeHost()).startActivity(Intent(Intent.ACTION_VIEW, uri))
                    invoke.resolve()
                } catch (_: Exception) {
                    invoke.reject("链接地址不受支持")
                }
            }
        } catch (_: Exception) {
            invoke.reject("链接地址不受支持")
        }
    }

    private fun extensionForMime(mime: String?): String? = when (mime?.substringBefore(';')?.trim()?.lowercase()) {
        "font/ttf", "font/sfnt", "application/x-font-ttf" -> ".ttf"
        "font/otf", "application/vnd.ms-opentype" -> ".otf"
        "font/woff", "application/font-woff" -> ".woff"
        "font/woff2" -> ".woff2"
        "font/collection" -> ".ttc"
        // Explicit picks can be disguised EPUB or CBZ archives. Leave classification to the importer.
        "application/zip", "application/x-zip-compressed" -> null
        else -> SafFolderFilter.ebookExtension(mime)
    }

    private data class Selection(val response: JSObject, val truncated: Boolean = false)

    @ActivityCallback
    fun picked(invoke: Invoke, result: ActivityResult) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            beginSelection(invoke, result)
        } else {
            mainHandler.post { beginSelection(invoke, result) }
        }
    }

    @MainThread
    private fun beginSelection(invoke: Invoke, result: ActivityResult) {
        val args = picker ?: return invoke.reject("Missing request")
        picker = null
        if (result.resultCode != Activity.RESULT_OK) {
            return invoke.resolve(JSObject().apply { put("files", JSONArray()) })
        }
        val intent = result.data ?: return invoke.reject("Missing file selection")
        val signal = CancellationSignal()
        scan = signal
        // Destruction and completion both settle the invocation on the main thread.
        signal.setOnCancelListener { invoke.reject("File selection cancelled") }
        pickerExecutor.execute {
            val selection = try {
                readSelection(intent, args, signal)
            } catch (_: Exception) {
                null
            }
            mainHandler.post {
                if (scan !== signal) return@post
                scan = null
                if (selection == null) return@post invoke.reject("File access failed")
                invoke.resolve(selection.response)
                if (selection.truncated && activeHost() != null) {
                    val notice = "仅显示前 ${SafFolderFilter.FILE_LIMIT} 个文件。"
                    Toast.makeText(appContext, notice, Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun persistReadPermission(uri: Uri, requested: Boolean): Boolean {
        if (!requested) return false
        return try {
            appContext.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            true
        } catch (_: RuntimeException) {
            false
        }
    }

    private fun displayName(uri: Uri, signal: CancellationSignal): String? {
        val columns = arrayOf(OpenableColumns.DISPLAY_NAME)
        return appContext.contentResolver.query(uri, columns, null, null, null, signal)?.use { rows ->
            val index = rows.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (index >= 0 && rows.moveToFirst()) rows.getString(index) else null
        }
    }

    private fun selectedFile(uri: Uri, name: String, persisted: Boolean) = JSObject().apply {
        put("uri", uri.toString())
        put("name", name)
        put("persisted", persisted)
    }

    private fun readSelection(intent: Intent, args: PickArgs, signal: CancellationSignal): Selection {
        val items = intent.clipData?.let { clip ->
            (0 until clip.itemCount).asSequence().map { clip.getItemAt(it).uri }
        }.orEmpty().ifEmpty { sequenceOf(intent.data) }
        if (args.folder) {
            // ACTION_OPEN_DOCUMENT_TREE returns one tree grant, shared by all descendants.
            return readFolder(intent.data ?: items.firstOrNull(), args.persist, args.allFiles, signal)
        }

        // Explicit selections are unfiltered and uncapped. Rust reports failures per item.
        val files = JSONArray()
        for ((index, uri) in items.withIndex()) {
            signal.throwIfCanceled()
            try {
                require(uri != null && uri.scheme == "content")
                val persisted = persistReadPermission(uri, args.persist)
                val display = try {
                    displayName(uri, signal)
                } catch (denied: SecurityException) {
                    throw denied
                } catch (_: RuntimeException) {
                    // Some providers offer a readable URI without a metadata cursor.
                    signal.throwIfCanceled()
                    null
                }
                signal.throwIfCanceled()
                val rawName = display?.takeIf { it.isNotBlank() } ?: uri.lastPathSegment
                val name = SafFolderFilter.sanitizeFileName(rawName)
                val withExtension = if (args.allFiles || '.' in name) name else {
                    val mime = runCatching { appContext.contentResolver.getType(uri) }.getOrNull()
                    name + (extensionForMime(mime) ?: ".bin")
                }
                files.put(selectedFile(uri, withExtension, persisted))
            } catch (_: Exception) {
                signal.throwIfCanceled()
                files.put(JSObject().apply {
                    put("name", uri?.lastPathSegment?.substringAfterLast('/')
                        ?.takeIf { it.isNotBlank() } ?: "文件 " + (index + 1))
                })
            }
        }
        signal.throwIfCanceled()
        return Selection(JSObject().apply { put("files", files) })
    }

    private fun Cursor.nonNegativeLong(index: Int): Long? =
        if (index < 0 || isNull(index)) null else getLong(index).takeIf { it >= 0L }

    private fun readFolder(tree: Uri?, persist: Boolean, allFiles: Boolean, signal: CancellationSignal): Selection {
        val files = JSONArray()
        var skipped = 0
        var truncated = false

        fun result(rootName: String): Selection {
            signal.throwIfCanceled()
            return Selection(JSObject().apply {
                put("files", files)
                put("root", tree?.toString().orEmpty())
                put("rootName", rootName)
                put("skipped", skipped)
                put("truncated", truncated)
            }, truncated)
        }

        signal.throwIfCanceled()
        val rootId = try {
            tree?.takeIf { it.scheme == "content" }?.let { DocumentsContract.getTreeDocumentId(it) }
        } catch (_: RuntimeException) {
            null
        }
        if (tree == null || rootId.isNullOrBlank()) {
            skipped++
            return result(SafFolderFilter.extractTreeRootName(tree?.lastPathSegment))
        }
        val persisted = persistReadPermission(tree, persist)
        val rootDisplayName = runCatching {
            displayName(DocumentsContract.buildDocumentUriUsingTree(tree, rootId), signal)
        }.getOrNull()
        signal.throwIfCanceled()
        val rootName = SafFolderFilter.extractTreeRootName(rootId, rootDisplayName)

        val resolver = appContext.contentResolver
        val columns = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            OpenableColumns.DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
            OpenableColumns.SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        )
        val queue = SafFolderQueue(rootId)

        fun readChildren(frame: SafFolderQueue.FolderFrame, rows: Cursor) {
            val idIndex = rows.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
            val nameIndex = rows.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            val mimeIndex = rows.getColumnIndex(DocumentsContract.Document.COLUMN_MIME_TYPE)
            val sizeIndex = rows.getColumnIndex(OpenableColumns.SIZE)
            val modifiedIndex = rows.getColumnIndex(DocumentsContract.Document.COLUMN_LAST_MODIFIED)
            fun documentId() = requireNotNull(rows.getString(idIndex)).also { require(it.isNotBlank()) }

            while (rows.moveToNext()) {
                signal.throwIfCanceled()
                try {
                    val rawName = if (nameIndex >= 0) rows.getString(nameIndex) else null
                    val mime = if (mimeIndex >= 0) rows.getString(mimeIndex) else null
                    if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                        if (allFiles && (frame.depth >= 4 || rawName == "__MACOSX")) continue
                        queue.enqueue(frame, documentId(), rawName)
                        continue
                    }
                    if (allFiles && rawName?.startsWith('.') == true) continue
                    if (!allFiles && !SafFolderFilter.isSupportedEbook(rawName, mime)) continue
                    if (SafFolderFilter.atFileLimit(files.length())) {
                        truncated = true
                        break
                    }
                    val size = rows.nonNegativeLong(sizeIndex)
                    if (size == 0L) {
                        skipped++
                        continue
                    }
                    val doc = DocumentsContract.buildDocumentUriUsingTree(tree, documentId())
                    val name = if (allFiles) SafFolderFilter.sanitizeFileName(rawName) else SafFolderFilter.sanitizeFileName(rawName, mime)
                    files.put(selectedFile(doc, name, persisted).apply {
                        if (allFiles) put("dictionaryFolder", frame.docId)
                        frame.topSubfolder?.let { put("subfolder", it) }
                        size?.let { put("size", it) }
                        rows.nonNegativeLong(modifiedIndex)?.let { put("modifiedMs", it) }
                    })
                } catch (_: RuntimeException) {
                    signal.throwIfCanceled()
                    skipped++
                }
            }
        }

        while (!truncated) {
            signal.throwIfCanceled()
            val frame = queue.next() ?: break
            try {
                val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, frame.docId)
                checkNotNull(resolver.query(children, columns, null, null, null, signal)).use { rows ->
                    readChildren(frame, rows)
                }
            } catch (_: RuntimeException) {
                // Includes SecurityException. A denied subtree must not hide its siblings.
                signal.throwIfCanceled()
                skipped++
            }
        }
        return result(rootName)
    }
}
