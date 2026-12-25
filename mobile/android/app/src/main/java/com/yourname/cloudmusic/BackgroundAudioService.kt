package com.yourname.cloudmusic

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.MediaMetadata
import android.media.MediaPlayer
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * 后台播放服务：
 * - MediaPlayer 负责真正发声，App 退到后台 / 锁屏后继续播放
 * - 前台服务 + 通知栏媒体控制，避免系统回收进程
 * - MediaSession 让锁屏、蓝牙耳机、车机的上一首/下一首/进度条可用
 */
class BackgroundAudioService : Service() {

    companion object {
        const val CHANNEL_ID = "cloudmusic_playback"
        const val NOTIFICATION_ID = 1001

        const val ACTION_SET_QUEUE = "cloudmusic.action.SET_QUEUE"
        const val ACTION_PLAY_INDEX = "cloudmusic.action.PLAY_INDEX"
        const val ACTION_PLAY = "cloudmusic.action.PLAY"
        const val ACTION_PAUSE = "cloudmusic.action.PAUSE"
        const val ACTION_TOGGLE = "cloudmusic.action.TOGGLE"
        const val ACTION_SEEK = "cloudmusic.action.SEEK"
        const val ACTION_NEXT = "cloudmusic.action.NEXT"
        const val ACTION_PREV = "cloudmusic.action.PREV"
        const val ACTION_REPEAT = "cloudmusic.action.REPEAT"
        const val ACTION_SHUFFLE = "cloudmusic.action.SHUFFLE"
        const val ACTION_STOP = "cloudmusic.action.STOP"

        @Volatile
        var instance: BackgroundAudioService? = null

        /** 由 Plugin 注册，服务把播放状态回传给 JS */
        @Volatile
        var listener: ((String, JSONObject) -> Unit)? = null

        @Volatile
        var lastState: JSONObject = JSONObject()
            .put("isPlaying", false)
            .put("position", 0.0)
            .put("duration", 0.0)
            .put("index", 0)

        fun emit(event: String, data: JSONObject) {
            if (event == "stateChange") lastState = data
            val cb = listener ?: return
            Handler(Looper.getMainLooper()).post { cb(event, data) }
        }
    }

    private var player: MediaPlayer? = null
    private var session: MediaSession? = null
    private var queue: JSONArray = JSONArray()
    private var index = 0
    private var repeatMode = "list"
    private var shuffle = false
    private var foreground = false
    private val artCache = HashMap<String, Bitmap>()

    private val handler = Handler(Looper.getMainLooper())
    private val ticker = object : Runnable {
        override fun run() {
            emitState()
            if (player?.isPlaying == true) handler.postDelayed(this, 500)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        createChannel()
        initSession()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent != null) handle(intent)
        return START_STICKY
    }

    override fun onDestroy() {
        handler.removeCallbacks(ticker)
        releasePlayer()
        session?.let { it.isActive = false; it.release() }
        session = null
        instance = null
        foreground = false
        super.onDestroy()
    }

    /* ---------------- 指令分发 ---------------- */

    private fun handle(intent: Intent) {
        when (intent.action) {
            ACTION_SET_QUEUE -> {
                val raw = intent.getStringExtra("queue") ?: "{}"
                val obj = try { JSONObject(raw) } catch (e: Exception) { JSONObject() }
                queue = obj.optJSONArray("songs") ?: JSONArray()
                repeatMode = obj.optString("repeatMode", "list")
                shuffle = obj.optBoolean("shuffle", false)
                prepare(obj.optInt("index", 0), obj.optBoolean("autoplay", true))
            }
            ACTION_PLAY_INDEX -> prepare(intent.getIntExtra("index", 0), true)
            ACTION_PLAY -> play()
            ACTION_PAUSE -> pause()
            ACTION_TOGGLE -> if (player?.isPlaying == true) pause() else play()
            ACTION_SEEK -> seekTo(intent.getLongExtra("position", 0L))
            ACTION_NEXT -> skip(1)
            ACTION_PREV -> skip(-1)
            ACTION_REPEAT -> { repeatMode = intent.getStringExtra("mode") ?: "list" }
            ACTION_SHUFFLE -> { shuffle = intent.getBooleanExtra("enabled", false) }
            ACTION_STOP -> shutdown()
        }
    }

    /* ---------------- 播放控制 ---------------- */

    private fun currentItem(): JSONObject? = queue.optJSONObject(index)

    private fun prepare(newIndex: Int, autoplay: Boolean) {
        if (queue.length() == 0) {
            emit("playbackError", JSONObject().put("message", "播放列表为空"))
            return
        }
        index = ((newIndex % queue.length()) + queue.length()) % queue.length()
        val item = queue.optJSONObject(index) ?: return
        val url = item.optString("url")
        if (url.isEmpty()) {
            emit("playbackError", JSONObject().put("message", "音频地址为空"))
            return
        }

        releasePlayer()
        val mp = MediaPlayer()
        // 先挂上指针：切歌/释放时旧播放器回调的 error 才能被识别为过期事件
        player = mp
        mp.setAudioAttributes(
            AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                .build()
        )
        try {
            if (url.startsWith("file://")) {
                mp.setDataSource(applicationContext, Uri.parse(url))
            } else if (url.startsWith("content://")) {
                mp.setDataSource(applicationContext, Uri.parse(url))
            } else {
                mp.setDataSource(url)
            }
            mp.setOnPreparedListener { p ->
                if (autoplay) {
                    p.start()
                    startForegroundSafely()
                    handler.removeCallbacks(ticker)
                    handler.post(ticker)
                }
                updateNotification()
                emitState()
            }
            mp.setOnCompletionListener { onComplete() }
            mp.setOnErrorListener { _, what, extra ->
                // 已经被替换/释放的旧播放器，或 -38（无效状态，多在切歌、stop、seek 过程中出现）一律静默
                if (player !== mp || what == -38) {
                    android.util.Log.w("CloudMusic", "忽略过期播放错误 what=$what extra=$extra")
                    true
                } else {
                    emit("playbackError", JSONObject().put("message", "播放失败 code=$what/$extra"))
                    updateNotification()
                    emitState()
                    true
                }
            }
            mp.prepareAsync()
        } catch (e: Exception) {
            if (player === mp) {
                emit("playbackError", JSONObject().put("message", e.message ?: "无法播放该音频"))
            }
            return
        }

        updateMetadata(item)
        updateNotification()
        emit("trackChange", JSONObject().put("index", index).put("auto", autoplay))
        emitState()
    }

    private fun play() {
        val p = player
        if (p == null) {
            prepare(index, true)
            return
        }
        try {
            p.start()
            startForegroundSafely()
            handler.removeCallbacks(ticker)
            handler.post(ticker)
        } catch (e: Exception) {
            prepare(index, true)
        }
        updateNotification()
        emitState()
    }

    private fun pause() {
        try { player?.pause() } catch (e: Exception) { /* ignore */ }
        handler.removeCallbacks(ticker)
        updateNotification()
        emitState()
    }

    private fun seekTo(ms: Long) {
        try { player?.seekTo(ms.toInt()) } catch (e: Exception) { /* ignore */ }
        emitState()
    }

    private fun skip(direction: Int) {
        if (queue.length() == 0) return
        val next = if (direction > 0) nextIndex(true) else prevIndex()
        if (next < 0) {
            pause()
            return
        }
        prepare(next, true)
    }

    private fun nextIndex(auto: Boolean): Int {
        if (queue.length() == 0) return -1
        if (repeatMode == "one" && auto) return index
        if (shuffle && queue.length() > 1) {
            var n = index
            while (n == index) n = (Math.random() * queue.length()).toInt()
            return n
        }
        if (index >= queue.length() - 1) return if (repeatMode == "off") -1 else 0
        return index + 1
    }

    private fun prevIndex(): Int = if (index <= 0) queue.length() - 1 else index - 1

    private fun onComplete() {
        val next = nextIndex(true)
        if (next < 0) {
            pause()
            return
        }
        prepare(next, true)
    }

    private fun shutdown() {
        handler.removeCallbacks(ticker)
        releasePlayer()
        session?.let { it.isActive = false }
        if (foreground) {
            stopForeground(true)
            foreground = false
        }
        emitState()
        stopSelf()
    }

    private fun releasePlayer() {
        val p = player
        player = null
        if (p != null) {
            try { p.stop() } catch (e: Exception) { /* ignore */ }
            try { p.reset() } catch (e: Exception) { /* ignore */ }
            try { p.release() } catch (e: Exception) { /* ignore */ }
        }
    }

    /* ---------------- 状态回传 ---------------- */

    private fun emitState() {
        val p = player
        var duration = 0.0
        var position = 0.0
        try {
            if (p != null) {
                duration = (p.duration.coerceAtLeast(0)) / 1000.0
                position = (p.currentPosition.coerceAtLeast(0)) / 1000.0
            }
        } catch (e: Exception) { /* 未准备好 */ }
        val data = JSONObject()
            .put("isPlaying", p?.isPlaying == true)
            .put("position", position)
            .put("duration", duration)
            .put("index", index)
        updatePlaybackState(posMs = (position * 1000).toLong())
        emit("stateChange", data)
    }

    /* ---------------- MediaSession / 通知 ---------------- */

    private fun initSession() {
        session = MediaSession(this, "CloudMusic").apply {
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() = this@BackgroundAudioService.play()
                override fun onPause() = this@BackgroundAudioService.pause()
                override fun onSkipToNext() = skip(1)
                override fun onSkipToPrevious() = skip(-1)
                override fun onSeekTo(pos: Long) = seekTo(pos)
                override fun onStop() = shutdown()
            })
            isActive = true
        }
    }

    private fun updatePlaybackState(posMs: Long) {
        val s = session ?: return
        val playing = player?.isPlaying == true
        val state = if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED
        val builder = PlaybackState.Builder()
            .setActions(
                PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
                    PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_SEEK_TO or
                    PlaybackState.ACTION_SKIP_TO_NEXT or PlaybackState.ACTION_SKIP_TO_PREVIOUS
            )
            .setState(state, posMs, if (playing) 1f else 0f)
        s.setPlaybackState(builder.build())
    }

    private fun updateMetadata(item: JSONObject) {
        val s = session ?: return
        val title = item.optString("title")
        val artist = item.optString("artist")
        val durationSec = item.optDouble("duration", 0.0)
        val builder = MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
            .putString(MediaMetadata.METADATA_KEY_ALBUM, item.optString("album"))
        if (durationSec > 0) builder.putLong(MediaMetadata.METADATA_KEY_DURATION, (durationSec * 1000).toLong())
        val cover = item.optString("cover")
        val cached = artCache[cover]
        if (cached != null) builder.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, cached)
        s.setMetadata(builder.build())
        if (cached == null && cover.startsWith("http")) loadArtwork(cover)
    }

    private fun loadArtwork(url: String) {
        Thread {
            try {
                val conn = URL(url).openConnection() as HttpURLConnection
                conn.connectTimeout = 8000
                conn.readTimeout = 8000
                conn.doInput = true
                val bmp = conn.inputStream.use { BitmapFactory.decodeStream(it) }
                if (bmp != null) {
                    artCache[url] = bmp
                    handler.post {
                        val item = currentItem()
                        if (item != null && item.optString("cover") == url) {
                            updateMetadata(item)
                            updateNotification()
                        }
                    }
                }
            } catch (e: Exception) { /* 封面加载失败不影响播放 */ }
        }.start()
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val mgr = getSystemService(NotificationManager::class.java)
        if (mgr.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(CHANNEL_ID, "音乐播放", NotificationManager.IMPORTANCE_LOW).apply {
            description = "后台播放时的播放控制"
            setShowBadge(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        mgr.createNotificationChannel(channel)
    }

    private fun contentIntent(): PendingIntent? {
        val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return null
        launch.flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0)
        return PendingIntent.getActivity(this, 0, launch, flags)
    }

    private fun actionIntent(action: String): PendingIntent {
        val intent = Intent(this, BackgroundAudioService::class.java).setAction(action)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0)
        return PendingIntent.getService(this, action.hashCode(), intent, flags)
    }

    private fun updateNotification() {
        if (!foreground) return
        val mgr = getSystemService(NotificationManager::class.java)
        try { mgr.notify(NOTIFICATION_ID, buildNotification()) } catch (e: Exception) { /* ignore */ }
    }

    private fun buildNotification(): Notification {
        val item = currentItem()
        val title = item?.optString("title") ?: "云端音乐"
        val artist = item?.optString("artist") ?: ""
        val playing = player?.isPlaying == true

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            Notification.Builder(this)
        }
        builder
            .setSmallIcon(applicationInfo.icon)
            .setContentTitle(title)
            .setContentText(artist)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setOngoing(playing)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setContentIntent(contentIntent())
            .addAction(Notification.Action.Builder(android.R.drawable.ic_media_previous, "上一首", actionIntent(ACTION_PREV)).build())
            .addAction(
                Notification.Action.Builder(
                    if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
                    if (playing) "暂停" else "播放",
                    actionIntent(ACTION_TOGGLE)
                ).build()
            )
            .addAction(Notification.Action.Builder(android.R.drawable.ic_media_next, "下一首", actionIntent(ACTION_NEXT)).build())

        val cover = item?.optString("cover") ?: ""
        artCache[cover]?.let { builder.setLargeIcon(it) }

        val style = Notification.MediaStyle()
            .setShowActionsInCompactView(0, 1, 2)
        session?.sessionToken?.let { style.setMediaSession(it) }
        builder.setStyle(style)
        return builder.build()
    }

    private fun startForegroundSafely() {
        if (foreground) return
        val notif = buildNotification()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
            } else {
                startForeground(NOTIFICATION_ID, notif)
            }
            foreground = true
        } catch (e: Exception) {
            emit("playbackError", JSONObject().put("message", "无法进入前台播放：" + (e.message ?: "")))
        }
    }
}
